import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as C } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { addSchedule, MAX_SCHEDULES, parseDuration, removeSchedule, restoreDue, Schedules, takeDue, Timer } from "./schedule.ts";

test("durations accept one minute to a year and reject the rest", () => {
  assert.equal(parseDuration("30m"), 1_800_000);
  assert.equal(parseDuration("1d"), 86_400_000);
  assert.equal(parseDuration("60s"), 60_000);
  assert.equal(parseDuration("366d"), 366 * 86_400_000);
  assert.equal(parseDuration("1.5h"), 5_400_000);
  for (const bad of ["59s", "367d", "30s", "400d", "5", "m", "-1h"]) assert.equal(parseDuration(bad), undefined, bad);
});

test("timers survive a restart, a missed slot fires once, and a cancelled timer never fires", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-"));
  let now = 1_000_000;
  const open = async () => {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
    const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "s.sqlite")), { models: createModels(), registry, now: () => now }, C);
    harness.resume();
    return harness;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  try {
    let harness = await open();
    const once = await addSchedule(harness, "standup", now + 60_000);
    const hourly = await addSchedule(harness, "check CI", now + 3_600_000, 3_600_000);
    const cancelled = await addSchedule(harness, "never", now + 60_000);
    await removeSchedule(harness, cancelled);
    await settle();
    assert.equal(await takeDue(harness), undefined);
    await harness.close(C);

    now += 3 * 3_600_000 + 5;
    harness = await open();
    await settle();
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
    const hourly = await addSchedule(harness, "hourly", Date.now() + 3_600_000, 3_600_000);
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
    const model = await addSchedule(harness, "its own", Date.now() + 3_600_000, undefined, "model");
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
  const ctx = { sessionManager: { getSessionDir: () => dir, getSessionId: () => "session-1" }, ui: { setStatus: () => {}, notify: (text: string) => notes.push(text) }, isIdle: () => false };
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
    await second.emit("session_shutdown", { reason: "quit" });
    assert.equal((await readdir(dir)).find((name) => name.endsWith(".lock")), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a reload that loads index.ts again finds the store and lock the old copy opened, and quitting releases the lock", async () => {
  const { loadTwice } = await import("@minhtri2710/pi-durable-shared/testing");
  const [older, newer] = await loadTwice<typeof import("./index.ts")>(new URL("./index.ts", import.meta.url).href);
  const dir = await mkdtemp(join(tmpdir(), "schedule-twice-"));
  const notes: string[] = [];
  const ctx = { sessionManager: { getSessionDir: () => dir, getSessionId: () => "session-twice" }, ui: { setStatus: () => {}, notify: (text: string) => notes.push(text) }, isIdle: () => false };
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
    await second.emit("session_shutdown", { reason: "quit" });
    assert.equal((await readdir(dir)).find((name) => name.endsWith(".lock")), undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** The extension on a session in `dir` (memory when empty), with the store it shares across instances. */
function harnessFor(dir: string, session = crypto.randomUUID()) {
  const handlers = new Map<string, (event: any, ctx: any) => unknown>(), commands = new Map<string, any>(), tools = new Map<string, any>(), sent: string[] = [], statuses: (string | undefined)[] = [], custom: { customType: string; content: string; options: any }[] = [];
  const notes: string[] = [];
  const env = { idle: true, send: (text: string) => { sent.push(text); }, sendMessage: (message: { customType: string; content: string }, options: any) => { custom.push({ ...message, options }); } };
  const ctx = { sessionManager: { getSessionDir: () => dir, getSessionId: () => session }, ui: { setStatus: (_key: string, text?: string) => statuses.push(text), notify: (text: string) => notes.push(text) }, isIdle: () => env.idle };
  const contextFor = (other: string) => ({ ...ctx, sessionManager: { getSessionDir: () => dir, getSessionId: () => other } });
  return { env, sent, custom, statuses, notes, ctx, contextFor, load: async () => {
    const { default: extension } = await import("./index.ts");
    extension({ on: (name: string, handler: any) => handlers.set(name, handler), registerCommand: (name: string, command: any) => commands.set(name, command), registerTool: (tool: any) => tools.set(tool.name, tool), sendUserMessage: (text: string) => env.send(text), sendMessage: (message: any, options: any) => env.sendMessage(message, options) } as any);
    return { emit: (name: string, event: any = {}, at: any = ctx) => handlers.get(name)!(event, at), run: (args: string) => commands.get("schedule").handler(args, ctx), tool: (params: object, at: any = ctx) => tools.get("schedule").execute("id", params, undefined, undefined, at) };
  } };
}
const shared = async () => { const all = (globalThis as any)[Symbol.for("pi-schedule.open")] as Map<string, Promise<any>>; return await [...all.values()].at(-1)!; };
const markDue = (harness: Harness) => harness.commit(async (tx) => { for (const item of (await tx.doc(Schedules)).schedules) item.due = true; }, C);
const until = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10)); };

test("the schedule tool creates, lists and cancels schedules, refuses bad input, and a created one is delivered as the model's own message", async () => {
  const { env, sent, custom, load } = harnessFor("");
  const ext = await load();
  try {
    const created = await ext.tool({ action: "create", in: "30m", prompt: "check CI" });
    const id = created.details.id as string;
    assert.match(created.content[0].text, new RegExp(`Scheduled ${id} in 30m`));
    await ext.tool({ action: "create", every: "2h", prompt: "poll" });
    const listed = (await ext.tool({ action: "list" })).content[0].text;
    assert.match(listed, /once/);
    assert.match(listed, /every 120m/);
    // Exactly one of in and every, a duration inside one minute to a year, and a prompt: the command's limits.
    await assert.rejects(ext.tool({ action: "create", prompt: "x" }), /exactly one of in or every/);
    await assert.rejects(ext.tool({ action: "create", in: "1m", every: "1m", prompt: "x" }), /exactly one of in or every/);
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
  void env;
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

test("two Pis reclaiming the same dead lock admit one owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-race-"));
  const { spawnSync } = await import("node:child_process");
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const fs = createRequire(import.meta.url)("node:fs"), fsp = createRequire(import.meta.url)("node:fs/promises");
  const { readFileSync, writeFileSync } = fs, readFile = fsp.readFile;
  const { ctx, load } = harnessFor(dir);
  try {
    const first = await load();
    await first.run("list");
    await first.emit("session_shutdown", { reason: "quit" });
    const sqlite = (await readdir(dir)).find((name) => name.endsWith(".sqlite"))!, lockPath = join(dir, `${sqlite}.lock`);
    writeFileSync(lockPath, String(spawnSync(process.execPath, ["-e", ""]).pid));
    // Right after this Pi reads the dead pid, another Pi (alive: our parent) reclaims the lock first.
    let raced = false;
    const race = (text: string, path: unknown) => { if (!raced && path === lockPath) { raced = true; writeFileSync(lockPath, String(process.ppid)); } return text; };
    fs.readFileSync = (path: any, ...rest: any[]) => race(readFileSync(path, ...rest), path);
    fsp.readFile = async (path: any, ...rest: any[]) => race(await readFile(path, ...rest), path);
    syncBuiltinESMExports();
    const again = harnessFor(dir, ctx.sessionManager.getSessionId());
    await assert.rejects((await again.load()).run("list"));
    assert.equal(readFileSync(lockPath, "utf8"), String(process.ppid));
  } finally {
    fs.readFileSync = readFileSync; fsp.readFile = readFile; syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a store whose permissions cannot be set fails the open and releases its lock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-chmod-"));
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const fsp = createRequire(import.meta.url)("node:fs/promises"), chmod = fsp.chmod;
  try {
    fsp.chmod = async () => { throw new Error("chmod failed"); };
    syncBuiltinESMExports();
    await assert.rejects((await harnessFor(dir).load()).run("list"), /chmod failed/);
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".lock")), []);
  } finally {
    fsp.chmod = chmod; syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed open closes its storage and releases the lock; a quit whose close fails still releases it; a dead process's lock is reclaimed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-lock-"));
  const { spawnSync } = await import("node:child_process");
  const { writeFile } = await import("node:fs/promises");
  const locks = async () => (await readdir(dir)).filter((name) => name.endsWith(".lock"));
  const real = Harness.open;
  try {
    const { ctx, load } = harnessFor(dir);
    let storage: any;
    (Harness as any).open = async (opened: any) => { storage = opened; throw new Error("open failed"); };
    await assert.rejects((await load()).run("list"), /open failed/);
    (Harness as any).open = real;
    assert.equal(storage.closed, true);
    assert.deepEqual(await locks(), []);
    const ext = await load();
    await ext.run("list");
    const open = await shared();
    const close = open.harness.close.bind(open.harness);
    open.harness.close = async () => { throw new Error("close failed"); };
    await assert.rejects(Promise.resolve(ext.emit("session_shutdown", { reason: "quit" })), /close failed/);
    assert.deepEqual(await locks(), []);
    await close(C);
    // A lock whose process has exited.
    const sqlite = (await readdir(dir)).find((name) => name.endsWith(".sqlite"))!;
    await writeFile(join(dir, `${sqlite}.lock`), String(spawnSync(process.execPath, ["-e", ""]).pid));
    const again = harnessFor(dir, ctx.sessionManager.getSessionId());
    const next = await again.load();
    await next.run("list");
    await next.emit("session_shutdown", { reason: "quit" });
    assert.deepEqual(await locks(), []);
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
    sessionManager: { getSessionDir: () => dir, getSessionId: () => id },
    ui: { setStatus: (_key: string, text?: string) => statuses.push(text), notify: () => {} },
    isIdle: () => idle,
  });
  const locks = async () => (await readdir(dir)).filter((name) => name.endsWith(".lock"));
  try {
    const ctxA = ctxFor("session-a"), ctxB = ctxFor("session-b");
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
    for (let i = 0; i < 100 && (await locks()).length !== 1; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await locks()).length, 1);
    const openB = await shared();
    idle = true;
    await markDue(openB.harness);
    await until(() => sent.some((text) => text.includes("task-b")));
    assert.ok(sent.some((text) => text.includes("task-b")));
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctxB);
    assert.deepEqual(await locks(), []);
  } finally {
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
    const daily = await addSchedule(harness, "daily", now + 60_000, 86_400_000);
    const minutely = await addSchedule(harness, "minutely", now + 120_000, 60_000);
    now += 3 * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 100));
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
  const { RELOAD_GRACE_MS } = await import("./index.ts");
  const dir = await mkdtemp(join(tmpdir(), "schedule-grace-"));
  const locks = async () => (await readdir(dir)).filter((name) => name.endsWith(".lock"));
  const settle = async (check: () => Promise<boolean>) => { for (let i = 0; i < 500 && !(await check()); i++) await new Promise((resolve) => setImmediate(resolve)); };
  try {
    const session = harnessFor(dir);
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
    assert.equal((await locks()).length, 1, "an earlier reload's timer leaves a store a later reload keeps");
    t.mock.timers.tick(RELOAD_GRACE_MS - 1);
    await settle(async () => (await locks()).length === 0);
    assert.deepEqual(await locks(), [], "no instance followed the reload: the store and its lock are closed");
  } finally {
    t.mock.timers.reset();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a store a reload left open is closed when the next instance opens another session or quits", async () => {
  const dirA = await mkdtemp(join(tmpdir(), "schedule-stray-a-")), dirB = await mkdtemp(join(tmpdir(), "schedule-stray-b-"));
  const locks = async (dir: string) => (await readdir(dir)).filter((name) => name.endsWith(".lock"));
  try {
    const first = await harnessFor(dirA).load();
    await first.run("in 30m standup");
    await first.emit("session_shutdown", { reason: "reload" });
    assert.equal((await locks(dirA)).length, 1, "the reload keeps the lock for the next instance");
    const second = harnessFor(dirB), next = await second.load();
    await next.run("in 30m other");
    assert.deepEqual(await locks(dirA), [], "opening another session closed the stray store");
    await next.emit("session_shutdown", { reason: "reload" });
    const third = await harnessFor(dirB).load();
    await third.emit("session_shutdown", { reason: "quit" });
    assert.deepEqual(await locks(dirB), [], "quitting without reopening released the stray lock");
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
  const locks = async (path: string) => (await readdir(path)).filter((name) => name.endsWith(".lock"));
  t.after(async () => { (Harness as any).open = original; await rm(dir, { recursive: true, force: true }); await rm(other, { recursive: true, force: true }); });
  // Another session's store, opened before the failure and still in use.
  failed = true;
  const neighbour = await harnessFor(other).load();
  await neighbour.run("in 30m kept");
  failed = false;
  const ext = await harnessFor(dir).load();
  await assert.rejects(ext.run("list"), /watch broke/);
  assert.deepEqual(await locks(dir), [], "the failed open released its lock at once");
  assert.equal((await locks(other)).length, 1, "the other session's store stayed open");
  await ext.run("in 30m again");
  assert.equal((await locks(dir)).length, 1, "a retry opened the store afresh");
  await ext.emit("session_shutdown", { reason: "quit" });
  await neighbour.emit("session_shutdown", { reason: "quit" });
  assert.deepEqual([...await locks(dir), ...await locks(other)], []);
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

