import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as C } from "@earendil-works/chord/context";
import { processLockState } from "@earendil-works/chord/workers/child";
import { databasePath } from "@minhtri2710/pi-durable-shared/session-store";
import { RELOAD_GRACE_MS } from "@minhtri2710/pi-durable-shared/reload-grace";
import { sessionLockName } from "@minhtri2710/pi-durable-shared/session-lock";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, Harness, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { addSchedule, isScheduledText, MAX_SCHEDULES, parseDuration, planSchedule, removeSchedule, restoreDue, Schedules, scheduledPrefix, takeDue, Timer, type Schedule } from "./schedule.ts";

test("durations accept one minute to a year and reject the rest", () => {
  assert.equal(parseDuration("30m"), 1_800_000);
  assert.equal(parseDuration("1d"), 86_400_000);
  assert.equal(parseDuration("60s"), 60_000);
  assert.equal(parseDuration("366d"), 366 * 86_400_000);
  assert.equal(parseDuration("1.5h"), 5_400_000);
  for (const bad of ["59s", "367d", "30s", "400d", "5", "m", "-1h"]) assert.equal(parseDuration(bad), undefined, bad);
});

test("a repeating schedule rejects an imprecise delivery cap", () => {
  assert.throws(() => planSchedule({ every: "1m", maxIterations: 2 ** 53 }, 1_000_000), /safe integer/);
});

test("timers survive a restart, a missed slot fires once, and a cancelled timer never fires", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-"));
  let now = 1_000_000;
  const open = async () => {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
    const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "s.sqlite")), { models: createModels(), registry, now: () => now }, C);
    harness.resume();
    return harness;
  };
  try {
    let harness = await open();
    t.after(() => harness.close(C));
    const once = await addSchedule(harness, "standup", now + 60_000);
    const hourly = await addSchedule(harness, "check CI", now + 3_600_000, { every: 3_600_000 });
    const cancelled = await addSchedule(harness, "never", now + 60_000);
    const removed = (await removeSchedule(harness, cancelled))!;
    await harness.waitForTask(removed.taskId as TaskId, C);
    assert.equal(await takeDue(harness), undefined);
    await harness.close(C);

    now += 3 * 3_600_000 + 5;
    harness = await open();
    await waitForSchedules(harness, (items) => items.some((item) => item.id === hourly && item.due) && items.some((item) => item.id === once && item.due));
    const first = await takeDue(harness);
    const second = await takeDue(harness);
    assert.deepEqual([first?.id, second?.id], [once, hourly]);
    assert.equal(await takeDue(harness), undefined);
    const left = (await harness.snapshot(Schedules, C))!.schedules;
    assert.deepEqual(left.map((item) => item.id), [hourly]);
    assert.equal(left[0].nextAt, 1_000_000 + 4 * 3_600_000);
    await harness.close(C);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("putting back a taken schedule restores a one-shot but not a cancelled repeating one", async () => {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
  const { MemoryStorage } = await import("@earendil-works/pi-durable");
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, C);
  try {
    const once = await addSchedule(harness, "once", Date.now() + 3_600_000);
    const hourly = await addSchedule(harness, "hourly", Date.now() + 3_600_000, { every: 3_600_000 });
    await harness.commit(async (tx) => { for (const item of (await tx.doc(Schedules)).schedules) item.due = true; }, C);
    const first = (await takeDue(harness))!, second = (await takeDue(harness))!;
    await removeSchedule(harness, hourly);
    await restoreDue(harness, first);
    await restoreDue(harness, second);
    assert.deepEqual((await harness.snapshot(Schedules, C))!.schedules.map((item) => [item.id, item.due]), [[once, true]]);
  } finally {
    await harness.close(C);
  }
});

test("a model may cancel only a schedule it created", async () => {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
  const { MemoryStorage } = await import("@earendil-works/pi-durable");
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, C);
  try {
    const user = await addSchedule(harness, "mine", Date.now() + 3_600_000);
    const model = await addSchedule(harness, "its own", Date.now() + 3_600_000, { by: "model" });
    await assert.rejects(removeSchedule(harness, user, "model"), /set by the user/);
    assert.equal((await removeSchedule(harness, model, "model"))?.id, model);
    assert.deepEqual((await harness.snapshot(Schedules, C))!.schedules.map((item) => item.id), [user]);
    assert.equal((await removeSchedule(harness, user))?.id, user);
  } finally {
    await harness.close(C);
  }
});

test("a reload reuses the open store and lock; quitting releases the lock", async () => {
  const { default: extension } = await import("./index.ts");
  const dir = await mkdtemp(join(tmpdir(), "schedule-ext-"));
  const notes: string[] = [];
  const ctx = { sessionManager: { getSessionDir: () => dir, getSessionId: () => "session-1", getLeafId: () => null }, ui: { setStatus: () => {}, notify: (text: string) => notes.push(text) }, isIdle: () => false };
  const load = () => {
    const handlers = new Map<string, (event: any, ctx: any) => unknown>(), commands = new Map<string, any>();
    extension({ on: (name: string, handler: any) => handlers.set(name, handler), registerCommand: (name: string, command: any) => commands.set(name, command), registerTool: () => {}, sendUserMessage: () => {} } as any);
    return { emit: (name: string, event: any = {}) => handlers.get(name)!(event, ctx), run: (args: string) => commands.get("schedule").handler(args, ctx) };
  };
  try {
    const first = load();
    await first.run("in 30m standup");
    await first.emit("session_shutdown", { reason: "reload" });
    const second = load();
    await second.emit("session_start");
    await second.run("list");
    assert.match(notes.at(-1)!, /standup/);
    assert.equal(await lockState(ctx), "held", "the reload kept the lock");
    await second.emit("session_shutdown", { reason: "quit" });
    assert.equal(await lockState(ctx), "free");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a reload that loads index.ts again finds the store and lock the old copy opened, and quitting releases the lock", async () => {
  const { loadTwice } = await import("@minhtri2710/pi-durable-shared/testing");
  const [older, newer] = await loadTwice<typeof import("./index.ts")>(new URL("./index.ts", import.meta.url).href);
  const dir = await mkdtemp(join(tmpdir(), "schedule-twice-"));
  const notes: string[] = [];
  const ctx = { sessionManager: { getSessionDir: () => dir, getSessionId: () => "session-twice", getLeafId: () => null }, ui: { setStatus: () => {}, notify: (text: string) => notes.push(text) }, isIdle: () => false };
  const load = (module: typeof import("./index.ts")) => {
    const handlers = new Map<string, (event: any, ctx: any) => unknown>(), commands = new Map<string, any>();
    module.default({ on: (name: string, handler: any) => handlers.set(name, handler), registerCommand: (name: string, command: any) => commands.set(name, command), registerTool: () => {}, sendUserMessage: () => {} } as any);
    return { emit: (name: string, event: any = {}) => handlers.get(name)!(event, ctx), run: (args: string) => commands.get("schedule").handler(args, ctx) };
  };
  try {
    const first = load(older);
    await first.run("in 30m standup");
    await first.emit("session_shutdown", { reason: "reload" });
    const second = load(newer);
    await second.emit("session_start");
    await second.run("list");
    assert.match(notes.at(-1)!, /standup/, "the new copy reads what the old one stored");
    assert.equal(await lockState(ctx), "held", "the reload kept the lock");
    await second.emit("session_shutdown", { reason: "quit" });
    assert.equal(await lockState(ctx), "free");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** The extension on a session in `dir` (memory when empty), with the store it shares across instances. */
function harnessFor(dir: string, session = crypto.randomUUID()) {
  const handlers = new Map<string, (event: any, ctx: any) => unknown>(), commands = new Map<string, any>(), tools = new Map<string, any>(), sent: string[] = [], statuses: (string | undefined)[] = [], custom: { customType: string; content: string; options: any }[] = [];
  const notes: string[] = [];
  const env = { idle: true, pending: false, send: (text: string) => { sent.push(text); }, sendMessage: (message: { customType: string; content: string }, options: any) => { custom.push({ ...message, options }); } };
  const entries: any[] = [];
  // The session tree: the ids from the root to the current leaf, and every id the session has.
  const tree = { branch: [] as string[], known: new Set<string>() };
  const at = (...ids: string[]) => { tree.branch = ids; for (const id of ids) tree.known.add(id); };
  const treeMethods = { getLeafId: () => tree.branch.at(-1) ?? null, getEntry: (id: string) => tree.known.has(id) ? { id } : undefined, getBranch: () => tree.branch.map((id) => ({ id })) };
  const ctx = { sessionManager: { getSessionDir: () => dir, getSessionId: () => session, getEntries: () => entries, ...treeMethods }, ui: { setStatus: (_key: string, text?: string) => statuses.push(text), notify: (text: string) => notes.push(text) }, isIdle: () => env.idle, hasPendingMessages: () => env.pending };
  const contextFor = (other: string) => ({ ...ctx, sessionManager: { getSessionDir: () => dir, getSessionId: () => other, getEntries: () => [], ...treeMethods } });
  return { env, sent, custom, statuses, notes, tools, ctx, entries, contextFor, at, load: async () => {
    const { default: extension } = await import("./index.ts");
    extension({ on: (name: string, handler: any) => handlers.set(name, handler), registerCommand: (name: string, command: any) => commands.set(name, command), registerTool: (tool: any) => tools.set(tool.name, tool), sendUserMessage: (text: string) => env.send(text), sendMessage: (message: any, options: any) => env.sendMessage(message, options) } as any);
    return { emit: (name: string, event: any = {}, at: any = ctx) => handlers.get(name)!(event, at), run: (args: string) => commands.get("schedule").handler(args, ctx), tool: (params: object, at: any = ctx) => tools.get("schedule").execute("id", params, undefined, undefined, at) };
  } };
}
/** Whether the kernel lock on a session's store is held, by this process or another. */
const lockState = (ctx: { sessionManager: { getSessionDir(): string; getSessionId(): string } }) => {
  const { path } = databasePath(ctx as any, "pi-schedule");
  return processLockState(sessionLockName(join(realpathSync(dirname(path)), basename(path))), C);
};
const shared = async () => { const all = (globalThis as any)[Symbol.for("pi-schedule.open")] as Map<string, Promise<any>>; return await [...all.values()].at(-1)!; };
const markDue = (harness: Harness) => harness.commit(async (tx) => { for (const item of (await tx.doc(Schedules)).schedules) item.due = true; }, C);
const until = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10)); };

async function waitForSchedules(harness: Harness, check: (items: Schedule[]) => boolean) {
  const watch = (await harness.watchDoc(Schedules, C))!;
  try {
    if (check(watch.value.schedules)) return;
    await new Promise<void>((resolve, reject) => {
      watch.start(async (call) => {
        if (call.kind === "failed") reject(call.error);
        else if (check(call.value.schedules)) resolve();
      });
      void watch.closed.then(() => reject(new Error("Schedule watch closed before the expected state")));
    });
  } finally {
    await watch.stop();
  }
}

test("the schedule tool creates, lists and cancels schedules, refuses bad input, and a created one is delivered as the model's own message", async () => {
  const { sent, custom, load } = harnessFor("");
  const ext = await load();
  try {
    const created = await ext.tool({ action: "create", in: "30m", prompt: "check CI" });
    const id = created.details.id as string;
    assert.match(created.content[0].text, new RegExp(`Scheduled ${id} in 30m`));
    await ext.tool({ action: "create", every: "2h", prompt: "poll" });
    const listed = (await ext.tool({ action: "list" })).content[0].text;
    assert.match(listed, /once/);
    assert.match(listed, /every 120m/);
    // Exactly one of in, every and cron, a duration inside one minute to a year, and a prompt: the command's limits.
    await assert.rejects(ext.tool({ action: "create", prompt: "x" }), /exactly one of in, every or cron/);
    await assert.rejects(ext.tool({ action: "create", in: "1m", every: "1m", prompt: "x" }), /exactly one of in, every or cron/);
    await assert.rejects(ext.tool({ action: "create", in: "30s", prompt: "x" }), /not a duration/);
    await assert.rejects(ext.tool({ action: "create", in: "30m", prompt: "  " }), /requires prompt/);
    await assert.rejects(ext.tool({ action: "cancel" }), /requires id/);
    await assert.rejects(ext.tool({ action: "cancel", id: "nope" }), /No schedule nope/);
    // Delivered as a custom message, not as the user's: pi-guards reads only user messages as what the user asked for.
    await markDue(await (await shared()).harness);
    ext.emit("agent_settled");
    await until(() => custom.length > 0);
    assert.deepEqual(sent, []);
    assert.match(custom[0].content, new RegExp(`^\\[scheduled \\w+\\] (check CI|poll)$`));
    assert.deepEqual([custom[0].customType, custom[0].options], ["pi-schedule", { deliverAs: "followUp", triggerTurn: true }]);
    // Whichever was delivered, the other is still scheduled; a repeating one stays listed until cancelled.
    const left = (await ext.tool({ action: "list" })).content[0].text;
    const remaining = /^(\w+) ·/.exec(left)?.[1];
    assert.ok(remaining);
    assert.match((await ext.tool({ action: "cancel", id: remaining })).content[0].text, /^Cancelled/);
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("at most MAX_SCHEDULES schedules exist at once, from the tool or the command", async () => {
  const { load } = harnessFor("");
  const ext = await load();
  try {
    for (let i = 0; i < MAX_SCHEDULES; i++) await ext.tool({ action: "create", every: "1d", prompt: `p${i}` });
    await assert.rejects(ext.tool({ action: "create", every: "1m", prompt: "one more" }), /At most 20 schedules/);
    await assert.rejects(ext.run("every 1m one more"), /At most 20 schedules/);
    const open = await shared();
    assert.equal((await open.harness.snapshot(Schedules, C))!.schedules.length, MAX_SCHEDULES, "the refused create stored no timer");
    const first = /^(\w+) ·/.exec((await ext.tool({ action: "list" })).content[0].text)![1];
    await ext.tool({ action: "cancel", id: first });
    await ext.tool({ action: "create", in: "1h", prompt: "fits again" });
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("a model-created prompt that starts is confirmed by its custom message, and one Pi never starts is put back", async () => {
  const { env, custom, load } = harnessFor("");
  const ext = await load();
  try {
    env.idle = false;
    await ext.tool({ action: "create", in: "1h", prompt: "model reminder" });
    const open = await shared();
    const left = async () => (await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => [item.prompt, item.due, item.fires]);
    env.idle = true;
    await markDue(open.harness);
    ext.emit("agent_settled");
    await until(() => custom.length > 0);
    env.idle = false;
    await ext.emit("agent_settled");
    assert.deepEqual(await left(), [["model reminder", true, 0]], "no message started: put back");
    env.sendMessage = (message) => { custom.push({ ...message, options: {} }); void ext.emit("message_start", { message: { role: "custom", customType: message.customType, content: message.content } }); };
    env.idle = true;
    await ext.emit("agent_settled");
    await until(() => custom.length > 1);
    await ext.emit("agent_settled");
    assert.deepEqual(await left(), [], "a started message confirms the delivery");
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("a schedule that falls due while a delivery runs is delivered, not dropped", async (t) => {
  const { env, sent, load } = harnessFor("");
  const ext = await load();
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  env.idle = false;
  await ext.run("in 30m standup");
  const open = await shared(), commit = open.harness.commit.bind(open.harness);
  let armed = true;
  // The delivery's take finds nothing due; the schedule falls due and its triggers arrive before the take returns.
  open.harness.commit = async (...args: any[]) => {
    const result = await commit(...(args as [any, any]));
    if (armed) { armed = false; await markDue(open.harness); ext.emit("agent_settled"); }
    return result;
  };
  env.idle = true;
  ext.emit("agent_settled");
  await until(() => sent.length > 0);
  assert.deepEqual(sent.map((text) => /standup/.test(text)), [true]);
  open.harness.commit = commit;
});

test("a prompt whose send fails stays due and goes out on the next settled turn; shutdown waits for a delivery", async (t) => {
  const { env, sent, statuses, load } = harnessFor("");
  const ext = await load();
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  env.idle = false;
  await ext.run("in 30m standup");
  const open = await shared();
  env.send = () => { throw new Error("send failed"); };
  env.idle = true;
  await markDue(open.harness);
  await until(() => statuses.includes("send failed"));
  assert.ok(statuses.includes("send failed"));
  assert.deepEqual((await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => [item.prompt, item.due, item.fires]), [["standup", true, 0]]);
  env.send = (text) => { sent.push(text); };
  // A delivery held in its take: shutdown closes the store only once it is done.
  const commit = open.harness.commit.bind(open.harness);
  let pass!: () => void;
  const gate = new Promise<void>((resolve) => { pass = resolve; });
  open.harness.commit = async (...args: any[]) => { await gate; return commit(...(args as [any, any])); };
  ext.emit("agent_settled");
  // The delivery is inside its held take before the session ends.
  await new Promise((resolve) => setTimeout(resolve, 20));
  let closed = false;
  const shutdown = Promise.resolve(ext.emit("session_shutdown", { reason: "quit" })).then(() => { closed = true; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(closed, false);
  pass();
  await shutdown;
  // The delivery was taken before the session ended, so it is put back, not sent into it.
  assert.deepEqual(sent, []);
});

test("a prompt Pi rejects after the send returns is put back; one that starts is not", async (t) => {
  const { env, sent, load } = harnessFor("");
  const ext = await load();
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  env.idle = false;
  await ext.run("in 30m standup");
  const open = await shared();
  const left = async () => (await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => [item.prompt, item.due, item.fires]);
  // Pi rejects a send for missing credentials asynchronously: sendUserMessage returns and no message starts.
  env.send = (text) => { sent.push(text); };
  env.idle = true;
  await markDue(open.harness);
  await until(() => sent.length > 0);
  assert.deepEqual(await left(), []);
  env.idle = false;
  await ext.emit("agent_settled");
  assert.deepEqual(await left(), [["standup", true, 0]]);
  // Sent again, and this time it starts a turn.
  env.send = (text) => { sent.push(text); void ext.emit("message_start", { message: { role: "user", content: [{ type: "text", text }] } }); };
  env.idle = true;
  await ext.emit("agent_settled");
  await until(() => sent.length > 1);
  await ext.emit("agent_settled");
  assert.deepEqual(await left(), []);
  assert.equal(sent.length, 2);
});

test("a store whose permissions cannot be set fails the open and releases its lock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-chmod-"));
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const fsp = createRequire(import.meta.url)("node:fs/promises"), chmod = fsp.chmod;
  try {
    fsp.chmod = async () => { throw new Error("chmod failed"); };
    syncBuiltinESMExports();
    const session = harnessFor(dir);
    await assert.rejects((await session.load()).run("list"), /chmod failed/);
    assert.equal(await lockState(session.ctx), "free");
  } finally {
    fsp.chmod = chmod; syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed open closes its storage and releases the lock; a quit whose close fails still releases it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-lock-"));
  const real = Harness.open;
  try {
    const { ctx, load } = harnessFor(dir);
    let storage: any;
    (Harness as any).open = async (opened: any) => { storage = opened; throw new Error("open failed"); };
    await assert.rejects((await load()).run("list"), /open failed/);
    (Harness as any).open = real;
    assert.equal(storage.closed, true);
    assert.equal(await lockState(ctx), "free");
    const ext = await load();
    await ext.run("list");
    const open = await shared();
    const close = open.harness.close.bind(open.harness);
    open.harness.close = async () => { throw new Error("close failed"); };
    await assert.rejects(Promise.resolve(ext.emit("session_shutdown", { reason: "quit" })), /close failed/);
    assert.equal(await lockState(ctx), "free");
    await close(C);
  } finally {
    (Harness as any).open = real;
    await rm(dir, { recursive: true, force: true });
  }
});

test("switching sessions closes the prior store and lock, clears paused state, and delivers the new session's schedules", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-switch-"));
  const { default: extension } = await import("./index.ts");
  const handlers = new Map<string, (event: any, ctx: any) => unknown>(), commands = new Map<string, any>();
  const sent: string[] = [], statuses: (string | undefined)[] = [];
  let idle = true, failSend = false;
  extension({
    on: (name: string, handler: any) => handlers.set(name, handler),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    registerTool: () => {},
    sendUserMessage: (text: string) => { if (failSend) throw new Error("send failed"); sent.push(text); },
  } as any);
  const ctxFor = (id: string) => ({
    sessionManager: { getSessionDir: () => dir, getSessionId: () => id, getEntries: () => [], getLeafId: () => null },
    ui: { setStatus: (_key: string, text?: string) => statuses.push(text), notify: () => {} },
    isIdle: () => idle,
    hasPendingMessages: () => false,
  });
  const ctxA = ctxFor("session-a"), ctxB = ctxFor("session-b");
  try {
    idle = false;
    await commands.get("schedule").handler("in 30m task-a", ctxA);
    const openA = await shared();
    // Pause session A via a failed send.
    failSend = true;
    idle = true;
    await markDue(openA.harness);
    await until(() => statuses.includes("send failed"));
    // Switch to session B without session_shutdown.
    failSend = false;
    idle = false;
    await handlers.get("session_start")!({}, ctxB);
    await commands.get("schedule").handler("in 30m task-b", ctxB);
    // Session A's lock must be released once its close settles; only session B's lock remains.
    for (let i = 0; i < 100 && (await lockState(ctxA)) !== "free"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual([await lockState(ctxA), await lockState(ctxB)], ["free", "held"]);
    const openB = await shared();
    idle = true;
    await markDue(openB.harness);
    await until(() => sent.some((text) => text.includes("task-b")));
    assert.ok(sent.some((text) => text.includes("task-b")));
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctxB);
    assert.deepEqual([await lockState(ctxA), await lockState(ctxB)], ["free", "free"]);
  } finally {
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctxB);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a session that ends while its due schedule is being taken gets the schedule back instead of sending it", async (t) => {
  const { env, sent, load } = harnessFor("");
  const ext = await load();
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  env.idle = false;
  await ext.run("in 30m standup");
  const open = await shared();
  await markDue(open.harness);
  const commit = open.harness.commit.bind(open.harness);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let taking = false;
  open.harness.commit = async (...args: any[]) => { if (taking) await gate; return (commit as any)(...args); };
  taking = true;
  env.idle = true;
  const settled = ext.emit("agent_settled");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const shutdown = ext.emit("session_shutdown", { reason: "reload" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  taking = false;
  release();
  await Promise.all([settled, shutdown]);
  assert.deepEqual(sent, [], "nothing is sent into a session that ended");
  assert.deepEqual((await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => [item.prompt, item.due]), [["standup", true]]);
  // The reload left the store open for the next instance, which quits and closes it.
  const next = await load();
  env.idle = false;
  await next.emit("session_start");
  await next.emit("session_shutdown", { reason: "quit" });
});

test("a schedule's prompt is listed without its control characters", async () => {
  const { load } = harnessFor("");
  const ext = await load();
  try {
    await ext.tool({ action: "create", in: "30m", prompt: "wake\u001b]0;x\u0007 up\nnext" });
    const listed = (await ext.tool({ action: "list" })).content[0].text as string;
    assert.match(listed, /wake\]0;x up\n\s*next|wake\]0;x up/);
    assert.doesNotMatch(listed, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  } finally { await ext.emit("session_shutdown", { reason: "quit" }); }
});

test("a schedule that falls due while Pi is still settling a run is sent once, after the run settled", async () => {
  const { custom, load } = harnessFor("");
  const ext = await load();
  try {
    await ext.emit("session_start", { reason: "startup" });
    await ext.tool({ action: "create", in: "30m", prompt: "once only" });
    // Pi reports idle while earlier agent_settled handlers still await, and the prompt sent then is deferred: no message starts.
    await ext.emit("agent_start");
    await markDue(await (await shared()).harness);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(custom, []);
    await ext.emit("agent_settled");
    await until(() => custom.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(custom.length, 1);
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("a one-shot taken and not yet confirmed can be cancelled, and is not put back afterwards", async () => {
  const { env, custom, notes, load } = harnessFor("");
  const ext = await load();
  try {
    env.idle = false;
    await ext.tool({ action: "create", in: "1h", prompt: "model one-shot" });
    const open = await shared();
    const left = async () => (await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => [item.prompt, item.due]);
    const id = (await open.harness.snapshot(Schedules, C))!.schedules[0].id as string;
    env.idle = true;
    await markDue(open.harness);
    ext.emit("agent_settled");
    await until(() => custom.length > 0);
    assert.deepEqual(await left(), [], "taken: out of the list, awaiting confirmation");
    // The command and the tool both reach it; the user's /schedule cancel is the one that may drop a model-made schedule.
    await ext.run(`cancel ${id}`);
    assert.deepEqual(notes.at(-1), `Cancelled ${id}.`);
    // No message started and the agent settles: the unconfirmed prompt would be put back, were it still held.
    env.idle = false;
    await ext.emit("agent_settled");
    assert.deepEqual(await left(), [], "cancelled: not restored");
    await ext.run(`cancel ${id}`);
    assert.match(String(notes.at(-1)), /No schedule/);
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("the model cannot cancel a user's one-shot that is awaiting confirmation", async () => {
  const { env, sent, load } = harnessFor("");
  const ext = await load();
  try {
    env.idle = false;
    await ext.run("in 1h user reminder");
    const open = await shared();
    const id = (await open.harness.snapshot(Schedules, C))!.schedules[0].id as string;
    env.idle = true;
    await markDue(open.harness);
    ext.emit("agent_settled");
    await until(() => sent.length > 0);
    assert.equal(sent.length, 1);
    await assert.rejects(ext.tool({ action: "cancel", id }), /set by the user/);
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("a prompt Pi never starts is put back after the wait and pauses sending, instead of freezing every schedule", async (t) => {
  const { env, custom, statuses, load } = harnessFor("");
  const ext = await load();
  try {
    env.idle = false;
    await ext.tool({ action: "create", in: "1h", prompt: "lost" });
    const open = await shared();
    env.idle = true;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await markDue(open.harness);
    ext.emit("agent_settled");
    for (let i = 0; i < 200 && !custom.length; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(custom.length, 1);
    t.mock.timers.tick(15_000);
    for (let i = 0; i < 200 && !statuses.some((text) => /not seen starting/.test(text ?? "")); i++) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(statuses.some((text) => /not seen starting/.test(text ?? "")));
    t.mock.timers.reset();
    for (let i = 0; i < 200; i++) { await new Promise((resolve) => setImmediate(resolve)); if ((await open.harness.snapshot(Schedules, C))!.schedules[0]?.due) break; }
    assert.deepEqual((await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => [item.prompt, item.due, item.fires]), [["lost", true, 0]]);
  } finally {
    t.mock.timers.reset();
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("the order of delivery is the order in which schedules fell due, not their next slots", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-order-"));
  let now = 1_000_000;
  const registry = createRegistry();
  registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
  const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "s.sqlite")), { models: createModels(), registry, now: () => now }, C);
  harness.resume();
  try {
    const daily = await addSchedule(harness, "daily", now + 60_000, { every: 86_400_000 });
    const minutely = await addSchedule(harness, "minutely", now + 120_000, { every: 60_000 });
    now += 3 * 60_000;
    harness.resume();
    await waitForSchedules(harness, (items) => items.length === 2 && items.every((item) => item.due));
    assert.deepEqual([(await takeDue(harness))?.id, (await takeDue(harness))?.id], [daily, minutely]);
  } finally {
    await harness.close(C);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a listed interval is rounded to hundredths of a minute", async () => {
  const { load } = harnessFor("");
  const ext = await load();
  try {
    await ext.run("every 70s tick");
    assert.match((await ext.tool({ action: "list" })).content[0].text, /every 1\.17m/);
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});


test("switching sessions puts the old session's unconfirmed prompt back and delivers the new session's due one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-switch-"));
  const { env, custom, ctx, contextFor, load } = harnessFor(dir);
  const ctxB = contextFor(crypto.randomUUID());
  const ext = await load();
  try {
    await ext.tool({ action: "create", in: "1h", prompt: "for B" }, ctxB);
    await markDue(await (await shared()).harness);
    await ext.tool({ action: "create", in: "1h", prompt: "for A" }, ctx);
    await markDue(await (await shared()).harness);
    env.idle = true;
    ext.emit("agent_settled");
    await until(() => custom.length > 0);
    assert.match(custom[0].content, /for A/);
    // No run settles in between: B's own start must deliver, though A's prompt is still unconfirmed.
    ext.emit("session_start", {}, ctxB);
    await until(() => custom.length > 1);
    assert.match(custom[1]?.content ?? "", /for B/, "the new session delivers without waiting for another run");
    ext.emit("session_start", {}, ctx);
    await until(() => (custom[2]?.content ?? "").length > 0);
    assert.match(custom[2]?.content ?? "", /for A/, "the old session's prompt was put back, not dropped");
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
    await rm(dir, { recursive: true, force: true });
  }
});


test("a store a reload left open is closed after the grace when no instance takes it over, and kept when one does", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-grace-"));
  const settle = async (check: () => Promise<boolean>) => { for (let i = 0; i < 500 && !(await check()); i++) await new Promise((resolve) => setImmediate(resolve)); };
  const session = harnessFor(dir);
  try {
    const first = await session.load();
    await first.run("in 30m standup");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await first.emit("session_shutdown", { reason: "reload" });
    const next = await session.load();
    await next.emit("session_start");
    await next.run("list");
    assert.match(session.notes.at(-1)!, /standup/);
    t.mock.timers.tick(RELOAD_GRACE_MS - 1);
    // The next instance reloads too, before the first reload's grace ends: that timer must not close what this reload keeps.
    await next.emit("session_shutdown", { reason: "reload" });
    t.mock.timers.tick(1);
    await settle(async () => false);
    assert.equal(await lockState(session.ctx), "held", "an earlier reload's timer leaves a store a later reload keeps");
    t.mock.timers.tick(RELOAD_GRACE_MS - 1);
    await settle(async () => (await lockState(session.ctx)) === "free");
    assert.equal(await lockState(session.ctx), "free", "no instance followed the reload: the store and its lock are closed");
  } finally {
    t.mock.timers.reset();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a store a reload left open is closed when the next instance opens another session or quits", async () => {
  const dirA = await mkdtemp(join(tmpdir(), "schedule-stray-a-")), dirB = await mkdtemp(join(tmpdir(), "schedule-stray-b-"));
  const sessionA = harnessFor(dirA), sessionB = harnessFor(dirB);
  try {
    const first = await sessionA.load();
    await first.run("in 30m standup");
    await first.emit("session_shutdown", { reason: "reload" });
    assert.equal(await lockState(sessionA.ctx), "held", "the reload keeps the lock for the next instance");
    const next = await sessionB.load();
    await next.run("in 30m other");
    assert.equal(await lockState(sessionA.ctx), "free", "opening another session closed the stray store");
    await next.emit("session_shutdown", { reason: "reload" });
    const third = await harnessFor(dirB).load();
    await third.emit("session_shutdown", { reason: "quit" });
    assert.equal(await lockState(sessionB.ctx), "free", "quitting without reopening released the stray lock");
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});


test("/schedule keeps the prompt's own lines, and bad arguments open no store", async () => {
  const { notes, load } = harnessFor("");
  const ext = await load();
  try {
    await ext.run("cancel");
    await ext.run("in 30m");
    assert.equal(notes.length, 2);
    assert.ok(notes.every((note) => note.startsWith("Usage:")));
    assert.equal((globalThis as any)[Symbol.for("pi-schedule.open")]?.size ?? 0, 0, "no store was opened for them");
    await ext.run("in 30m first line\n  second   line");
    assert.match((await ext.tool({ action: "list" })).content[0].text, /first line\n {2}second {3}line/);
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});


test("a run that settles on the new session cannot close the old store before the old prompt is put back", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-race-switch-"));
  const { env, custom, ctx, contextFor, load } = harnessFor(dir);
  const ctxB = contextFor(crypto.randomUUID());
  const ext = await load();
  t.after(async () => { await ext.emit("session_shutdown", { reason: "quit" }); await rm(dir, { recursive: true, force: true }); });
  await ext.tool({ action: "create", in: "1h", prompt: "for A" }, ctx);
  const open = await shared(), commit = open.harness.commit.bind(open.harness), close = open.harness.close.bind(open.harness);
  await markDue(open.harness);
  env.idle = true;
  ext.emit("agent_settled");
  await until(() => custom.length > 0);
  // The prompt of A is unconfirmed. Every write to A's store now waits for the gate, and its close is recorded.
  let held = 0, closed = false, release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  open.harness.commit = async (...args: any[]) => { held++; await gate; return commit(...(args as [any, any])); };
  open.harness.close = async (...args: any[]) => { closed = true; return close(...(args as [any, any])); };
  ext.emit("session_start", {}, ctxB);
  // A run settles on B before A's close has looked at its own unconfirmed prompt.
  ext.emit("agent_settled");
  await until(() => held > 0);
  assert.ok(held > 0, "the put-back of A's prompt is waiting on its write");
  for (let i = 0; i < 20 && !closed; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(closed, false, "A's store stays open until its prompt is put back");
  release();
  await until(() => closed);
  assert.equal(closed, true);
  open.harness.commit = commit;
});


test("a store whose watcher fails to start is closed at once, another session's store is left alone, and a retry opens afresh", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-watch-")), other = await mkdtemp(join(tmpdir(), "schedule-watch-other-"));
  const original = Harness.open;
  let failed = false;
  // The first harness opened refuses to watch, as a store that breaks right after it opens would.
  (Harness as any).open = async (...args: any[]) => {
    const harness = await (original as any).apply(Harness, args);
    if (!failed) { failed = true; harness.watchDoc = async () => { throw new Error("watch broke"); }; }
    return harness;
  };
  t.after(async () => { (Harness as any).open = original; await rm(dir, { recursive: true, force: true }); await rm(other, { recursive: true, force: true }); });
  // Another session's store, opened before the failure and still in use.
  failed = true;
  const neighbourSession = harnessFor(other), neighbour = await neighbourSession.load();
  await neighbour.run("in 30m kept");
  failed = false;
  const session = harnessFor(dir), ext = await session.load();
  await assert.rejects(ext.run("list"), /watch broke/);
  assert.equal(await lockState(session.ctx), "free", "the failed open released its lock at once");
  assert.equal(await lockState(neighbourSession.ctx), "held", "the other session's store stayed open");
  await ext.run("in 30m again");
  assert.equal(await lockState(session.ctx), "held", "a retry opened the store afresh");
  await ext.emit("session_shutdown", { reason: "quit" });
  await neighbour.emit("session_shutdown", { reason: "quit" });
  assert.deepEqual([await lockState(session.ctx), await lockState(neighbourSession.ctx)], ["free", "free"]);
});

test("review fixes: duration rounding, prompt char limit, extra args check, and lazy session_start", async (t) => {
  assert.equal(parseDuration("1.1m"), 66_000);
  const dir = await mkdtemp(join(tmpdir(), "schedule-lazy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { notes, load } = harnessFor(dir);
  const ext = await load();
  try {
    await ext.emit("session_start", { reason: "startup" });
    assert.deepEqual(await readdir(dir), [], "session_start creates no sqlite file when no schedule exists");
    await ext.run("list extra");
    await ext.run("cancel abc extra");
    await ext.run(`in 30m ${"x".repeat(8001)}`);
    assert.equal(notes.length, 3);
    assert.match(notes[0]!, /^Usage:/);
    assert.match(notes[1]!, /^Usage:/);
    assert.match(notes[2]!, /8000/);
    assert.deepEqual(await readdir(dir), [], "invalid commands open no store");
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

/** A model-created one-shot taken and sent, its prompt unconfirmed; `hold` makes every later write to its store wait for `release`. */
async function unconfirmedOneShot(dir: string) {
  const h = harnessFor(dir);
  const ext = await h.load();
  h.env.idle = false;
  await ext.tool({ action: "create", in: "1h", prompt: "one-shot" });
  const open = await shared();
  const id = (await open.harness.snapshot(Schedules, C))!.schedules[0].id as string;
  h.env.idle = true;
  await markDue(open.harness);
  ext.emit("agent_settled");
  await until(() => h.custom.length > 0);
  const commit = open.harness.commit.bind(open.harness);
  let held = 0, release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const hold = () => { open.harness.commit = async (...args: any[]) => { held++; await gate; return commit(...(args as [any, any])); }; };
  const left = async () => (await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => item.id as string);
  return { ...h, ext, open, id, hold, release: () => { open.harness.commit = commit; release(); }, held: () => held, left };
}

test("a quit waits for a put-back already writing before it closes the store, so the one-shot survives", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-putback-close-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { ext, open, id, hold, release, held, env, ctx, notes } = await unconfirmedOneShot(dir);
  const order: string[] = [];
  const close = open.harness.close.bind(open.harness);
  open.harness.close = async (...args: any[]) => { order.push("close"); return close(...(args as [any, any])); };
  hold();
  // No message started: the settle puts the prompt back, and that write is held.
  env.idle = false;
  const settling = ext.emit("agent_settled") as Promise<void>;
  await until(() => held() > 0);
  const quitting = ext.emit("session_shutdown", { reason: "quit" }) as Promise<void>;
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(order, [], "the store stays open while the put-back writes");
  release();
  await Promise.all([settling, quitting]);
  assert.deepEqual(order, ["close"]);
  // The session opened again finds the one-shot due.
  ext.emit("session_start", {}, ctx);
  await ext.run("list");
  assert.match(notes.at(-1)!, new RegExp(`^${id} · once .* · due`));
  await ext.emit("session_shutdown", { reason: "quit" });
});

test("a cancel that started before a put-back of the same one-shot is not undone by it", async (t) => {
  const { ext, id, hold, release, held, env, notes, left } = await unconfirmedOneShot("");
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  hold();
  // The cancel's write is held; a run settles meanwhile with the prompt still unconfirmed, which puts it back.
  const cancelling = ext.run(`cancel ${id}`);
  await until(() => held() > 0);
  env.idle = false;
  const settling = ext.emit("agent_settled") as Promise<void>;
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  release();
  await Promise.all([cancelling, settling]);
  assert.equal(notes.at(-1), `Cancelled ${id}.`);
  assert.deepEqual(await left(), [], "the cancelled one-shot was not put back");
});

test("a model-created prompt is confirmed only by pi-schedule's own custom message", async (t) => {
  const { ext, id, env, left } = await unconfirmedOneShot("");
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  const content = `[scheduled ${id}] one-shot`;
  // Same text, wrong sender: another extension's custom message, or a user message.
  await ext.emit("message_start", { message: { role: "custom", customType: "other", content } });
  await ext.emit("message_start", { message: { role: "user", content } });
  env.idle = false;
  await ext.emit("agent_settled");
  assert.deepEqual(await left(), [id], "not confirmed: put back");
});


/**
 * A file store whose clock the test sets. A sleeping timer waits on a real timer, so `later` moves the clock while the
 * store is closed and opens it again, as a restart does; the timer then wakes at once.
 */
async function clocked(dir: string, start: number) {
  const clock = { now: start };
  const open = async () => {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
    const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "s.sqlite")), { models: createModels(), registry, now: () => clock.now }, C);
    harness.resume();
    return harness;
  };
  const store = { clock, harness: await open(), later: async (ms: number) => {
    await store.harness.close(C);
    clock.now += ms;
    store.harness = await open();
  } };
  return store;
}

test("a cron schedule fires at its next matching time and skips the slots missed while closed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-cron-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await clocked(dir, Date.parse("2026-12-11T08:30:00Z"));
  t.after(() => store.harness.close(C));
  const { firstAt, ...timing } = planSchedule({ cron: "CRON_TZ=Asia/Tokyo 0 18 * * *" }, store.clock.now);
  assert.equal(new Date(firstAt).toISOString(), "2026-12-11T09:00:00.000Z");
  const id = await addSchedule(store.harness, "evening", firstAt, timing);
  // Three days of slots pass while closed: one delivery, and the next slot is the one after now.
  await store.later(Date.parse("2026-12-14T09:30:00Z") - store.clock.now);
  await waitForSchedules(store.harness, (items) => items.some((item) => item.id === id && item.due));
  const harness = store.harness;
  const taken = await takeDue(harness);
  assert.deepEqual([taken?.id, taken?.fires, taken?.cron, taken?.tz], [id, 1, "0 18 * * *", "Asia/Tokyo"]);
  assert.equal(await takeDue(harness), undefined);
  assert.equal(new Date((await harness.snapshot(Schedules, C))!.schedules[0].nextAt).toISOString(), "2026-12-15T09:00:00.000Z");
});

test("a schedule whose zone Intl refuses delivers what fell due, then stops with the reason and leaves the others running", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-zone-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await clocked(dir, Date.parse("2026-12-11T08:30:00Z"));
  t.after(() => store.harness.close(C));
  const firstAt = store.clock.now + 60_000;
  const bad = await addSchedule(store.harness, "bad", firstAt, { cron: "* * * * *", tz: "+01:00", maxIterations: 2 });
  const good = await addSchedule(store.harness, "good", firstAt + 1, { cron: "* * * * *", tz: "UTC" });
  await store.later(120_000);
  await waitForSchedules(store.harness, (items) => items.filter((item) => item.due).length === 2);
  const taken = (await takeDue(store.harness))!;
  assert.equal(taken.id, bad);
  await restoreDue(store.harness, taken);
  assert.equal((await takeDue(store.harness))?.id, bad, "a put-back does not start it again");
  const items = (await store.harness.snapshot(Schedules, C))!.schedules, item = (id: string) => items.find((each) => each.id === id)!;
  assert.match(item(bad).error ?? "", /\+01:00 is not an IANA time zone/);
  assert.equal(item(bad).due, false);
  assert.equal(item(good).error, undefined);
  assert.equal(new Date(item(good).nextAt).toISOString(), "2026-12-11T08:33:00.000Z");
});

test("a capped schedule delivers maxIterations times, numbered N/M, and then ends with its timer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-cap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await clocked(dir, 1_000_000);
  t.after(() => store.harness.close(C));
  const { firstAt, ...timing } = planSchedule({ every: "1m", maxIterations: 2 }, store.clock.now);
  const id = await addSchedule(store.harness, "twice", firstAt, timing);
  const taskId = (await store.harness.snapshot(Schedules, C))!.schedules[0].taskId;
  const prefixes: string[] = [];
  for (let i = 0; i < 4; i++) {
    await store.later(60_000);
    const harness = store.harness;
    if (i < 2) await waitForSchedules(harness, (items) => items.some((item) => item.id === id && item.due));
    const taken = await takeDue(harness);
    if (!taken) continue;
    prefixes.push(scheduledPrefix(taken));
    // A put-back of the first delivery does not use up an iteration.
    if (i === 0) { await restoreDue(harness, taken); prefixes.pop(); assert.equal((await takeDue(harness))?.fires, 1); prefixes.push(scheduledPrefix(taken)); }
  }
  assert.deepEqual(prefixes, [`[scheduled ${id} 1/2] `, `[scheduled ${id} 2/2] `]);
  assert.ok(prefixes.every(isScheduledText));
  assert.deepEqual((await store.harness.snapshot(Schedules, C))!.schedules, [], "the last delivery took it off the list");
  assert.equal((await store.harness.getTask(taskId as TaskId, C))?.state.status, "terminal", "its timer stopped instead of sleeping on");
});

test("the last capped delivery, put back, comes back once and the schedule still ends", async () => {
  const { MemoryStorage } = await import("@earendil-works/pi-durable");
  const registry = createRegistry();
  registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, C);
  try {
    const id = await addSchedule(harness, "once more", Date.now() + 3_600_000, { cron: "0 9 * * *", tz: "UTC", maxIterations: 1 });
    await markDue(harness);
    const last = (await takeDue(harness))!;
    assert.deepEqual((await harness.snapshot(Schedules, C))!.schedules, []);
    await restoreDue(harness, last);
    assert.deepEqual((await harness.snapshot(Schedules, C))!.schedules.map((item) => [item.id, item.due, item.fires]), [[id, true, 0]]);
    assert.equal((await takeDue(harness))?.fires, 1);
    assert.deepEqual((await harness.snapshot(Schedules, C))!.schedules, []);
  } finally {
    await harness.close(C);
  }
});

test("create requests are checked: one timing, tz only with cron, a cap only on a repeat, cancelOn only on a one-shot", () => {
  const now = Date.parse("2026-12-11T00:00:00Z");
  assert.throws(() => planSchedule({ in: "1h", cron: "0 9 * * *" }, now), /exactly one of in, every or cron/);
  assert.throws(() => planSchedule({ every: "1h", tz: "UTC" }, now), /tz applies only to cron/);
  assert.throws(() => planSchedule({ in: "1h", maxIterations: 3 }, now), /maxIterations applies only to every or cron/);
  for (const bad of [0, 1.5, -1]) assert.throws(() => planSchedule({ every: "1h", maxIterations: bad }, now), /at least 1/, String(bad));
  assert.throws(() => planSchedule({ every: "1h", cancelOn: "any" }, now), /cancelOn applies only to in/);
  assert.throws(() => planSchedule({ cron: "0 0 30 2 *" }, now), /matches no date/);
  assert.throws(() => planSchedule({ cron: "0 9 * * *", tz: "Atlantis/Deep" }, now), /not an IANA time zone/);
  assert.deepEqual(planSchedule({ cron: "0 9 * * *", tz: "UTC", maxIterations: 3 }, now), { firstAt: Date.parse("2026-12-11T09:00:00Z"), cron: "0 9 * * *", tz: "UTC", maxIterations: 3 });
  assert.deepEqual(planSchedule({ in: "30m", cancelOn: "any" }, now), { firstAt: now + 1_800_000, cancelOn: "any" });
});

test("/schedule and the tool create cron and capped schedules, and list how each repeats and ends", async () => {
  const { notes, load } = harnessFor("");
  const ext = await load();
  try {
    await ext.run("cron CRON_TZ=Europe/Berlin 0 9 * * 1-5 --max 3 standup\nnotes");
    assert.match(notes.at(-1)!, /^Scheduled \w+ cron 0 9 \* \* 1-5 \(Europe\/Berlin\) for 3 deliveries; first at /);
    await ext.run("every 2h --max 4 poll");
    await ext.run("in 30m --cancel-on any nudge");
    await ext.tool({ action: "create", cron: "*/30 * * * *", tz: "UTC", maxIterations: 2, prompt: "tick" });
    const listed = (await ext.tool({ action: "list" })).content[0].text;
    assert.match(listed, /cron 0 9 \* \* 1-5 \(Europe\/Berlin\) · next .* · fired 0\/3\n {2}standup\n?notes/);
    assert.match(listed, /every 120m · next .* · fired 0\/4\n {2}poll/);
    assert.match(listed, /once · next .* · fired 0 · cancelled by any message\n {2}nudge/);
    assert.match(listed, /cron \*\/30 \* \* \* \* \(UTC\) · next .* · fired 0\/2\n {2}tick/);
    const before = notes.length;
    for (const bad of ["cron 0 9 * * standup", "cron 0 9 * * * --tz Nowhere/Here x", "every 1h --max 0x x", "in 30m --cancel-on some x", "every 1h --cancel-on any x", "in 1h --max 2 x"]) await ext.run(bad);
    assert.equal(notes.length - before, 6);
    assert.match(notes[before]!, /^Usage:/);
    assert.match(notes[before + 1]!, /not an IANA time zone.*Usage:/);
    assert.match(notes[before + 2]!, /^Usage:/);
    assert.match(notes[before + 3]!, /^Usage:/);
    assert.match(notes[before + 4]!, /cancelOn applies only to in/);
    assert.match(notes[before + 5]!, /maxIterations applies only to every or cron/);
    assert.equal((await (await shared()).harness.snapshot(Schedules, C))!.schedules.length, 4, "refused commands stored nothing");
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("a message the user writes cancels pending cancelOn any reminders; scheduled prompts and other schedules do not", async () => {
  const { env, sent, notes, load } = harnessFor("");
  const ext = await load();
  try {
    env.idle = false;
    await ext.run("in 30m --cancel-on any are you there?");
    await ext.run("in 30m plain reminder");
    const open = await shared();
    const left = async () => (await open.harness.snapshot(Schedules, C))!.schedules.map((item: Schedule) => item.prompt);
    const nudge = (await open.harness.snapshot(Schedules, C))!.schedules[0].id;
    // A delivered prompt and a custom message are not the user writing.
    await ext.emit("message_start", { message: { role: "user", content: "[scheduled 0123abcd] other reminder" } });
    await ext.emit("message_start", { message: { role: "custom", customType: "other", content: "hello" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(await left(), ["are you there?", "plain reminder"]);
    await ext.emit("message_start", { message: { role: "user", content: [{ type: "text", text: "back now" }] } });
    for (let i = 0; i < 50 && (await left()).length > 1; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(await left(), ["plain reminder"]);
    await ext.run("list");
    assert.doesNotMatch(notes.at(-1)!, new RegExp(nudge));
    assert.deepEqual(sent, []);
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});


test("a message the user writes also cancels a cancelOn any one-shot already sent and not yet seen starting", async () => {
  const { env, sent, load } = harnessFor("");
  const ext = await load();
  try {
    env.idle = false;
    await ext.run("in 30m --cancel-on any are you there?");
    const open = await shared();
    const left = async () => (await open.harness.snapshot(Schedules, C))!.schedules.map((item: Schedule) => item.prompt);
    env.idle = true;
    await markDue(open.harness);
    ext.emit("agent_settled");
    await until(() => sent.length > 0);
    assert.deepEqual(await left(), [], "taken: awaiting confirmation");
    await ext.emit("message_start", { message: { role: "user", content: "back now" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // No message confirmed it and the agent settles: a prompt still held would be put back.
    env.idle = false;
    await ext.emit("agent_settled");
    assert.deepEqual(await left(), [], "cancelled in flight: not put back");
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("a reload's grace starts after its put-back finishes, so the stray close cannot overlap it", async (t) => {
  const { ext, hold, release, held, env, load } = await unconfirmedOneShot("");
  const graces: number[] = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: any, ms?: number, ...args: any[]) => { if (ms === RELOAD_GRACE_MS) graces.push(held()); return real(fn, ms, ...args); }) as typeof setTimeout;
  t.after(() => { globalThis.setTimeout = real; });
  hold();
  env.idle = false;
  const reloading = ext.emit("session_shutdown", { reason: "reload" }) as Promise<void>;
  await until(() => held() > 0);
  for (let i = 0; i < 10; i++) await new Promise((resolve) => real(resolve, 5));
  assert.deepEqual(graces, [], "no grace runs while the put-back is held");
  release();
  await reloading;
  assert.equal(graces.length, 1, "the grace starts once the reload is done with the store");
  globalThis.setTimeout = real;
  // The next instance takes the store over and quits, closing it.
  const next = await load();
  await next.emit("session_start");
  await next.emit("session_shutdown", { reason: "quit" });
});

test("a stale openFor racing reload shutdown leaves retained() intact and does not leak the store or overwrite reportTo", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-open-race-"));
  const original = Harness.open;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let openEntered = false;
  let capturedOnReport: ((report: any) => void) | undefined;
  (Harness as any).open = async (...args: any[]) => {
    openEntered = true;
    capturedOnReport = args[1]?.onReport;
    await gate;
    return (original as any).apply(Harness, args);
  };
  t.after(async () => { (Harness as any).open = original; t.mock.timers.reset(); await rm(dir, { recursive: true, force: true }); });
  const staleStatuses: (string | undefined)[] = [];
  const nextStatuses: (string | undefined)[] = [];
  const session = harnessFor(dir);
  const key = databasePath(session.ctx as any, "pi-schedule").path;
  const retainedMap = () => (globalThis as any)[Symbol.for("pi-schedule.retained")] as Map<string, object>;
  const { default: extension } = await import("./index.ts");
  const makeInstance = (statuses: (string | undefined)[]) => {
    const handlers = new Map<string, (event: any, ctx: any) => unknown>(), commands = new Map<string, any>();
    const ctx = { ...session.ctx, ui: { setStatus: (_k: string, text?: string) => statuses.push(text), notify: () => {} } };
    extension({ on: (name: string, handler: any) => handlers.set(name, handler), registerCommand: (name: string, command: any) => commands.set(name, command), registerTool: () => {}, sendUserMessage: () => {} } as any);
    return { emit: (name: string, event: any = {}) => handlers.get(name)!(event, ctx), run: (args: string) => commands.get("schedule").handler(args, ctx) };
  };
  const first = makeInstance(staleStatuses);
  const opening = first.run("list");
  await until(() => openEntered);
  // Reload shutdown runs while first's openStore is still pending.
  const reloading = first.emit("session_shutdown", { reason: "reload" }) as Promise<void>;
  assert.equal(retainedMap().has(key), true);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  release();
  await Promise.all([opening, reloading]);
  assert.equal(retainedMap().has(key), true, "stale openFor must not delete retained entry");
  assert.equal(await lockState(session.ctx), "held");
  // Wait for reload grace: because retained() stayed intact, closeStray closes the store and frees the lock.
  t.mock.timers.tick(RELOAD_GRACE_MS);
  t.mock.timers.reset();
  for (let i = 0; i < 200 && (await lockState(session.ctx)) !== "free"; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await lockState(session.ctx), "free", "retained store closed after reload grace");

  // Also verify stale openFor does not overwrite reportTo after a newer instance already took ownership.
  openEntered = false;
  let release2!: () => void;
  const gate2 = new Promise<void>((resolve) => { release2 = resolve; });
  (Harness as any).open = async (...args: any[]) => {
    openEntered = true;
    capturedOnReport = args[1]?.onReport;
    await gate2;
    return (original as any).apply(Harness, args);
  };
  const third = makeInstance(staleStatuses);
  const fourth = makeInstance(nextStatuses);
  const opening3 = third.run("list");
  await until(() => openEntered);
  const reloading3 = third.emit("session_shutdown", { reason: "reload" }) as Promise<void>;
  const starting4 = fourth.emit("session_start") as Promise<void>;
  release2();
  await Promise.all([opening3, reloading3, starting4]);
  await fourth.run("list");
  staleStatuses.length = 0;
  nextStatuses.length = 0;
  capturedOnReport?.({ kind: "error", error: new Error("boom") });
  assert.deepEqual(staleStatuses, [], "stale instance did not clobber reportTo");
  assert.deepEqual(nextStatuses, ["boom"], "active instance receives report");
  await fourth.emit("session_shutdown", { reason: "quit" });
});

test("describe strips Cf bidi chars and report flattens control and Cf chars before setStatus", async () => {
  const { env, statuses, load } = harnessFor("");
  const ext = await load();
  try {
    const created = await ext.tool({ action: "create", in: "30m", prompt: "hi\u202e\u200b\u2066there" });
    const listed = (await ext.tool({ action: "list" })).content[0].text as string;
    assert.match(listed, /hithere/);
    assert.doesNotMatch(listed, /\p{Cf}/u);
    await ext.tool({ action: "cancel", id: created.details.id });
    env.idle = false;
    env.send = () => { throw new Error("bad\u001b]0;pwn\u0007\n\u202estatus\u001b[31m!"); };
    await ext.run("in 30m trigger");
    env.idle = true;
    await markDue(await (await shared()).harness);
    ext.emit("agent_settled");
    await until(() => statuses.some((text) => text?.includes("bad status!")));
    assert.ok(statuses.includes("bad status!"));
    assert.ok(statuses.every((text) => text === undefined || !/[\u0000-\u001f\u007f-\u009f\p{Cf}]/u.test(text)));
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("malformed terminal sequences in a delivery error do not consume its diagnostic", async (t) => {
  const { env, statuses, load } = harnessFor("");
  const ext = await load();
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  env.idle = false;
  env.send = () => { throw new Error("\x1b[".repeat(4096) + "\nmissing"); };
  await ext.run("in 30m trigger");
  await markDue((await shared()).harness);
  env.idle = true;
  await ext.emit("agent_settled");
  await until(() => statuses.some((text) => text?.endsWith("missing")));
  assert.ok(statuses.some((text) => text?.endsWith("missing") && !text.includes("\x1b")));
});

test("in-flight cancel in one session does not collide with or suppress restore of the same 8-char id in another session", async (t) => {
  const dirA = await mkdtemp(join(tmpdir(), "schedule-collide-a-"));
  const dirB = await mkdtemp(join(tmpdir(), "schedule-collide-b-"));
  const hA = harnessFor(dirA);
  const ctxB = hA.contextFor(crypto.randomUUID());
  const ctxBDir = { ...ctxB, sessionManager: { ...ctxB.sessionManager, getSessionDir: () => dirB } };
  const ext = await hA.load();
  t.after(async () => {
    await ext.emit("session_shutdown", { reason: "quit" }, ctxBDir);
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  });
  const sharedId = "deadbeef";
  // Session A: create one-shot, rename to sharedId, take it unconfirmed, hold cancel in flight.
  hA.env.idle = false;
  await ext.tool({ action: "create", in: "1h", prompt: "from A" }, hA.ctx);
  const openA = await shared();
  await openA.harness.commit(async (tx: any) => {
    const doc = await tx.doc(Schedules);
    doc.schedules[0].id = sharedId;
    doc.schedules[0].due = true;
  }, C);
  hA.env.idle = true;
  ext.emit("agent_settled", {}, hA.ctx);
  await until(() => hA.custom.length === 1);

  const commitA = openA.harness.commit.bind(openA.harness);
  let cancelHeld = 0, releaseA!: () => void;
  const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
  openA.harness.commit = async (...args: any[]) => { cancelHeld++; await gateA; return commitA(...(args as [any, any])); };
  const cancelA = ext.run(`cancel ${sharedId}`);
  await until(() => cancelHeld > 0);

  // Switch to session B while A's cancel of `deadbeef` is still in flight.
  hA.env.idle = false;
  ext.emit("session_start", {}, ctxBDir);
  await ext.tool({ action: "create", in: "1h", prompt: "from B" }, ctxBDir);
  const openB = await shared();
  assert.notEqual(openB.harness, openA.harness);
  await openB.harness.commit(async (tx: any) => {
    const doc = await tx.doc(Schedules);
    doc.schedules[0].id = sharedId;
    doc.schedules[0].due = true;
  }, C);
  hA.env.idle = true;
  ext.emit("agent_settled", {}, ctxBDir);
  await until(() => hA.custom.length === 2);
  assert.deepEqual((await openB.harness.snapshot(Schedules, C))!.schedules, [], "B's one-shot taken unconfirmed");

  // Put back B's unconfirmed one-shot while A's cancel for the same id is STILL held in flight.
  hA.env.idle = false;
  const restoreB = ext.emit("agent_settled", {}, ctxBDir) as Promise<void>;
  await restoreB;
  assert.deepEqual((await openB.harness.snapshot(Schedules, C))!.schedules.map((s: any) => [s.id, s.prompt, s.due]), [[sharedId, "from B", true]]);

  // Now release A's cancel and confirm B's restored schedule stays intact.
  releaseA();
  await cancelA;
  assert.equal(hA.notes.at(-1), `Cancelled ${sharedId}.`);
  assert.deepEqual((await openB.harness.snapshot(Schedules, C))!.schedules.map((s: any) => [s.id, s.prompt, s.due]), [[sharedId, "from B", true]]);
});

test("schedule tool is sequential, declares outputSchema with structuredContent, and truncates oversized lists", async () => {
  const h = harnessFor("");
  const ext = await h.load();
  try {
    const def = h.tools.get("schedule");
    assert.equal(def.executionMode, "sequential");
    assert.ok(def.outputSchema);
    assert.deepEqual(def.parameters.properties.action.enum, ["create", "list", "cancel"]);
    const longPrompt = Array.from({ length: 120 }, (_, i) => `line ${i} ${"x".repeat(50)}`).join("\n");
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const created = await ext.tool({ action: "create", in: "1h", prompt: longPrompt });
      assert.equal(created.structuredContent.action, "create");
      assert.equal(created.structuredContent.id, created.details.id);
      ids.push(created.details.id);
    }
    const listed = await ext.tool({ action: "list" });
    assert.match(listed.content[0].text, /\[Output truncated: showing \d+ of \d+ lines/);
    assert.ok(Buffer.byteLength(listed.content[0].text, "utf8") < 60 * 1024);
    assert.equal(listed.structuredContent.action, "list");
    assert.equal(listed.structuredContent.truncated, true);
    assert.equal(listed.structuredContent.schedules.length, 10);
    const cancelled = await ext.tool({ action: "cancel", id: ids[0] });
    assert.deepEqual(cancelled.structuredContent, { action: "cancel", id: ids[0] });
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("a put-back across the final slot leaves the remaining capped delivery armed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-rearm-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await clocked(dir, 1_000_000);
  t.after(() => store.harness.close(C));
  const id = await addSchedule(store.harness, "twice", store.clock.now + 60_000, { every: 60_000, maxIterations: 2 });
  const waitDue = () => waitForSchedules(store.harness, (items) => items.some((item) => item.id === id && item.due));
  await store.later(110_000);
  await waitDue();
  const first = (await takeDue(store.harness))!;
  await store.later(10_000);
  await waitDue();
  await restoreDue(store.harness, first);
  assert.equal((await takeDue(store.harness))?.fires, 1);
  await store.later(60_000);
  await waitDue();
  assert.equal((await takeDue(store.harness))?.fires, 2);
  assert.deepEqual((await store.harness.snapshot(Schedules, C))!.schedules, []);
});

test("a reminder due during manual compaction starts when Pi returns to idle", async (t) => {
  const { env, sent, load } = harnessFor("");
  const ext = await load();
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  env.idle = false;
  await ext.run("in 30m check");
  await markDue((await shared()).harness);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, []);
  // Pi clears the manual compaction flag without an agent_settled event.
  env.idle = true;
  await until(() => sent.length === 1);
  assert.equal(sent.length, 1);
});

test("crash recovery retries missing prompts but not deliveries already in the session", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-crash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const session = harnessFor(dir);
  session.env.idle = false;
  const registry = createRegistry();
  registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
  const path = databasePath(session.ctx as any, "pi-schedule").path;
  const crash = async (by?: "model", every?: number) => {
    const harness = await Harness.open(await openNodeSqliteStorage(path), { models: createModels(), registry }, C);
    try {
      await addSchedule(harness, "reminder", Date.now() + 60_000, { by, every });
      await markDue(harness);
      const due = (await takeDue(harness))!;
      return scheduledPrefix(due) + due.prompt;
    } finally { await harness.close(C); }
  };
  const reopen = async () => {
    const ext = await session.load();
    try {
      await ext.emit("session_start");
      const list = (await ext.tool({ action: "list" })).structuredContent.schedules;
      for (const item of list) await ext.run("cancel " + item.id);
      return list;
    } finally { await ext.emit("session_shutdown", { reason: "quit" }); }
  };
  await crash();
  assert.deepEqual((await reopen()).map((item: Schedule) => [item.prompt, item.fires, item.due]), [["reminder", 0, true]]);
  const text = await crash();
  session.entries.push({ type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text }] } });
  assert.deepEqual(await reopen(), []);
  session.entries.push({ type: "custom_message", customType: "pi-schedule", content: await crash("model"), timestamp: new Date().toISOString() });
  assert.deepEqual(await reopen(), []);
  // A repeating prompt has the same text each time: an earlier delivery does not stand for this one.
  session.entries.push({ type: "message", timestamp: new Date(Date.now() - 60_000).toISOString(), message: { role: "user", content: await crash(undefined, 60_000) } });
  assert.deepEqual((await reopen()).map((item: Schedule) => [item.prompt, item.fires, item.due]), [["reminder", 0, true]]);
});

test("malformed content blocks in session history do not confirm a pending delivery", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-crash-content-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const session = harnessFor(dir);
  session.env.idle = false;
  const first = await session.load();
  await first.run("in 30m reminder");
  const { harness } = await shared();
  await markDue(harness);
  const due = (await takeDue(harness))!;
  await first.emit("session_shutdown", { reason: "quit" });
  session.entries.push({ type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: [null, { type: "text", text: scheduledPrefix(due) + due.prompt }] } });
  const reopened = await session.load();
  t.after(() => reopened.emit("session_shutdown", { reason: "quit" }));
  const { schedules } = (await reopened.tool({ action: "list" })).structuredContent;
  assert.deepEqual(schedules.map((item: Schedule) => [item.id, item.due, item.fires]), [[due.id, true, 0]]);
});

test("takeDue passes over a schedule that is not ready, without holding back a later one", async () => {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
  const { MemoryStorage } = await import("@earendil-works/pi-durable");
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, C);
  try {
    const held = await addSchedule(harness, "held", Date.now() + 3_600_000, { anchor: "a" });
    const free = await addSchedule(harness, "free", Date.now() + 7_200_000);
    await markDue(harness);
    const ready = (item: Schedule) => item.anchor !== "a";
    assert.equal((await takeDue(harness, ready))?.id, free);
    assert.equal(await takeDue(harness, ready), undefined);
    assert.deepEqual((await harness.snapshot(Schedules, C))!.schedules.map((item) => [item.id, item.due, item.fires]), [[held, true, 0]]);
  } finally {
    await harness.close(C);
  }
});

test("a schedule that stopped is announced once, listed with its reason, and is no next time in the status bar", async (t) => {
  const { env, notes, statuses, at, load } = harnessFor("");
  const ext = await load();
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  env.idle = false;
  at("root", "launch");
  await ext.run("every 1h poll the build");
  const { harness } = await shared();
  for (const fires of [1, 2]) await (harness as Harness).commit(async (tx) => { Object.assign((await tx.doc(Schedules)).schedules[0], { error: "+01:00 is not a zone", fires }); }, C);
  await until(() => statuses.at(-1) === "schedule 1 · next -");
  await ext.run("list");
  assert.match(notes.at(-1)!, /stopped: \+01:00 is not a zone · fired 2/);
  const announced = notes.filter((text) => /fires no more/.test(text));
  assert.equal(announced.length, 1);
  assert.match(announced[0], /poll the build.*\+01:00 is not a zone.*\/schedule cancel/);
});

test("a prompt due on another branch waits, is announced once, and goes out once when its branch is back", async (t) => {
  const { env, sent, notes, statuses, at, load } = harnessFor("");
  const ext = await load();
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  env.send = (text) => { sent.push(text); void ext.emit("message_start", { message: { role: "user", content: text } }); };
  env.idle = false;
  at("root", "launch");
  await ext.run("every 1h poll the build");
  const open = await shared();
  at("root", "other");
  env.idle = true;
  await markDue(open.harness);
  await ext.emit("session_tree");
  await markDue(open.harness);
  await ext.emit("agent_settled");
  await until(() => statuses.some((text) => /waiting/.test(text ?? "")));
  assert.deepEqual(sent, []);
  const announced = () => notes.filter((text) => /is due and waiting/.test(text));
  assert.equal(announced().length, 1);
  assert.match(announced()[0], /poll the build.*\/tree.*\/schedule cancel/);
  assert.match(statuses.at(-1)!, /1 waiting on another branch/);
  const listed = await ext.tool({ action: "list" });
  assert.match(listed.content[0].text, /due, waiting on another branch/);
  assert.equal(listed.structuredContent.schedules[0].waiting, true);
  assert.equal("anchor" in listed.structuredContent.schedules[0], false);
  // Another branch that grew from the launch counts too.
  at("root", "launch", "later");
  await ext.emit("session_tree");
  await until(() => sent.length > 0);
  await ext.emit("agent_settled");
  await ext.emit("session_tree");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sent.length, 1);
  assert.doesNotMatch((await ext.tool({ action: "list" })).content[0].text, /due/);
});

test("a /tree away while the due schedule is being taken puts it back instead of sending it", async (t) => {
  const { env, custom, at, load } = harnessFor("");
  const ext = await load();
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  env.idle = false;
  at("root", "launch");
  await ext.tool({ action: "create", in: "30m", prompt: "model reminder" });
  const open = await shared();
  await markDue(open.harness);
  const commit = open.harness.commit.bind(open.harness);
  let taken = false;
  open.harness.commit = async (...args: any[]) => {
    const result = await (commit as any)(...args);
    if (!taken && result?.prompt) { taken = true; at("root"); }
    return result;
  };
  env.idle = true;
  await ext.emit("agent_settled");
  await until(() => taken);
  await new Promise((resolve) => setTimeout(resolve, 50));
  open.harness.commit = commit;
  assert.deepEqual(custom, []);
  assert.deepEqual((await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => [item.due, item.fires]), [[true, 0]]);
});

test("a message on another branch does not cancel a cancelOn any reminder that is already waiting", async (t) => {
  const { env, at, load } = harnessFor("");
  const ext = await load();
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  env.idle = false;
  at("root", "launch");
  await ext.run("in 30m --cancel-on any waiting one");
  const open = await shared();
  await markDue(open.harness);
  at("root", "other");
  await ext.run("in 30m --cancel-on any not yet due");
  await ext.emit("message_start", { message: { role: "user", content: "hello" } });
  const left = async () => (await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => item.prompt);
  for (let i = 0; i < 100 && (await left()).length > 1; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await left(), ["waiting one"]);
});

/** A due one-shot whose take has committed and not yet returned: it is in no list and not yet sent. */
async function heldTake(args: string) {
  const session = harnessFor("");
  const ext = await session.load();
  session.env.idle = false;
  session.at("root", "launch");
  await ext.run(args);
  const open = await shared();
  await markDue(open.harness);
  const commit = open.harness.commit.bind(open.harness);
  let release!: () => void, taken = false;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  open.harness.commit = async (...commitArgs: any[]) => {
    const result = await (commit as any)(...commitArgs);
    if (!taken && result?.prompt) { taken = true; await gate; }
    return result;
  };
  session.env.idle = true;
  await ext.emit("agent_settled");
  await until(() => taken);
  const left = async () => (await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => item.prompt);
  return { ...session, ext, open, left, release };
}

for (const where of ["on its branch", "after /tree left its branch"]) test("a cancel while the due one-shot is being taken removes it " + where, async (t) => {
  const { sent, notes, at, ext, open, left, release } = await heldTake("in 30m standup");
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  if (where !== "on its branch") at("root", "other");
  const id = (await open.harness.snapshot(Schedules, C) as any).sent.id;
  const cancelled = ext.run("cancel " + id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await cancelled;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(notes.includes("Cancelled " + id + "."), notes.join("\n"));
  assert.deepEqual([sent, await left()], [[], []]);
  assert.deepEqual(notes.filter((text) => /is due and waiting/.test(text)), []);
});

test("a refused cancel does not undo a cancel already made while the prompt is being taken", async (t) => {
  const { sent, notes, at, ext, open, left, release } = await heldTake("in 30m standup");
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  at("root", "other");
  const id = (await open.harness.snapshot(Schedules, C) as any).sent.id;
  const cancelled = ext.run("cancel " + id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const refused = assert.rejects(ext.tool({ action: "cancel", id }), /set by the user/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await Promise.all([cancelled, refused]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(notes.includes("Cancelled " + id + "."), notes.join("\n"));
  assert.deepEqual([sent, await left()], [[], []]);
});

test("a repeating schedule cancelled while its due prompt is being taken is not sent", async (t) => {
  const { sent, notes, ext, open, left, release } = await heldTake("every 1h standup");
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  const id = (await open.harness.snapshot(Schedules, C) as any).sent.id;
  const cancelled = ext.run("cancel " + id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await cancelled;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(notes.includes("Cancelled " + id + "."), notes.join("\n"));
  assert.deepEqual([sent, await left()], [[], []]);
});

test("a message the user writes while a cancelOn any one-shot is being taken cancels it", async (t) => {
  const { env, sent, ext, left, release } = await heldTake("in 30m --cancel-on any standup");
  t.after(() => ext.emit("session_shutdown", { reason: "quit" }));
  env.idle = false;
  await ext.emit("message_start", { message: { role: "user", content: "hello" } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([sent, await left()], [[], []]);
});

// Pi still holds the prompt past the confirmation wait: queued behind a turn (busy), or in slow input hooks or auth (idle).
for (const [name, busy] of [["queued behind a long turn", true], ["slow to start", false]] as const) test("a prompt " + name + " is delivered once", async (t) => {
  const { env, sent, statuses, load } = harnessFor("");
  const ext = await load();
  t.after(async () => { t.mock.timers.reset(); await ext.emit("session_shutdown", { reason: "quit" }); });
  env.idle = false;
  await ext.run("in 30m standup");
  const open = await shared();
  const left = async () => (await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => [item.prompt, item.due, item.fires]);
  const turns = async () => { for (let i = 0; i < 200; i++) await new Promise((resolve) => setImmediate(resolve)); };
  env.idle = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await markDue(open.harness);
  ext.emit("agent_settled");
  for (let i = 0; i < 200 && !sent.length; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1);
  env.idle = !busy;
  t.mock.timers.tick(15_000);
  await turns();
  if (busy) assert.ok(statuses.every((text) => !/not seen starting/.test(text ?? "")), "Pi is working: nothing is wrong yet");
  t.mock.timers.reset();
  env.idle = false;
  await ext.emit("agent_start");
  await ext.emit("message_start", { message: { role: "user", content: sent[0] } });
  env.idle = true;
  await ext.emit("agent_settled");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sent.length, 1);
  assert.deepEqual(await left(), []);
});

// An abort, or a compaction in the middle of a turn, settles the run and leaves a follow-up in Pi's queue.
test("a prompt an aborted run leaves in Pi's queue is delivered once", async (t) => {
  const { env, sent, load } = harnessFor("");
  const ext = await load();
  t.after(async () => { t.mock.timers.reset(); await ext.emit("session_shutdown", { reason: "quit" }); });
  env.idle = false;
  await ext.run("in 30m standup");
  const open = await shared();
  const left = async () => (await open.harness.snapshot(Schedules, C))!.schedules.map((item: any) => [item.prompt, item.due, item.fires]);
  env.idle = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await markDue(open.harness);
  ext.emit("agent_settled");
  for (let i = 0; i < 200 && !sent.length; i++) await new Promise((resolve) => setImmediate(resolve));
  env.pending = true;
  await ext.emit("agent_settled");
  t.mock.timers.tick(15_000);
  for (let i = 0; i < 200; i++) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.reset();
  assert.equal(sent.length, 1);
  assert.deepEqual(await left(), []);
  // The next run takes it off the queue.
  env.pending = false;
  await ext.emit("message_start", { message: { role: "user", content: sent[0] } });
  await ext.emit("agent_settled");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sent.length, 1);
  assert.deepEqual(await left(), []);
});
