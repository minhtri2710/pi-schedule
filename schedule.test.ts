import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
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
  for (const bad of ["30s", "400d", "5", "m", "-1h"]) assert.equal(parseDuration(bad), undefined, bad);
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

/** The extension on a session in `dir` (memory when empty), with the store it shares across instances. */
function harnessFor(dir: string, session = crypto.randomUUID()) {
  const handlers = new Map<string, (event: any, ctx: any) => unknown>(), commands = new Map<string, any>(), tools = new Map<string, any>(), sent: string[] = [], statuses: (string | undefined)[] = [], custom: { customType: string; content: string; options: any }[] = [];
  const env = { idle: true, send: (text: string) => { sent.push(text); }, sendMessage: (message: { customType: string; content: string }, options: any) => { custom.push({ ...message, options }); } };
  const ctx = { sessionManager: { getSessionDir: () => dir, getSessionId: () => session }, ui: { setStatus: (_key: string, text?: string) => statuses.push(text), notify: () => {} }, isIdle: () => env.idle };
  return { env, sent, custom, statuses, ctx, load: async () => {
    const { default: extension } = await import("./index.ts");
    extension({ on: (name: string, handler: any) => handlers.set(name, handler), registerCommand: (name: string, command: any) => commands.set(name, command), registerTool: (tool: any) => tools.set(tool.name, tool), sendUserMessage: (text: string) => env.send(text), sendMessage: (message: any, options: any) => env.sendMessage(message, options) } as any);
    return { emit: (name: string, event: any = {}) => handlers.get(name)!(event, ctx), run: (args: string) => commands.get("schedule").handler(args, ctx), tool: (params: object) => tools.get("schedule").execute("id", params, undefined, undefined, ctx) };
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
    env.sendMessage = (message) => { custom.push({ ...message, options: {} }); void ext.emit("message_start", { message: { role: "custom", content: message.content } }); };
    env.idle = true;
    await ext.emit("agent_settled");
    await until(() => custom.length > 1);
    await ext.emit("agent_settled");
    assert.deepEqual(await left(), [], "a started message confirms the delivery");
  } finally {
    await ext.emit("session_shutdown", { reason: "quit" });
  }
});

test("a schedule that falls due while a delivery runs is delivered, not dropped", async () => {
  const { env, sent, load } = harnessFor("");
  const ext = await load();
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
  await ext.emit("session_shutdown", { reason: "quit" });
});

test("a prompt whose send fails stays due and goes out on the next settled turn; shutdown waits for a delivery", async () => {
  const { env, sent, statuses, load } = harnessFor("");
  const ext = await load();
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

test("a prompt Pi rejects after the send returns is put back; one that starts is not", async () => {
  const { env, sent, load } = harnessFor("");
  const ext = await load();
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
  await ext.emit("session_shutdown", { reason: "quit" });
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
  const { SqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite");
  const closeStorage = SqliteStorage.prototype.close;
  const events: string[] = [];
  try {
    const { ctx, load } = harnessFor(dir);
    let storage: any;
    // A failed open closes its storage before it releases the lock.
    SqliteStorage.prototype.close = function (this: any, context) { events.push(`close:${readdirSync(dir).some((name) => name.endsWith(".lock"))}`); return closeStorage.call(this, context); };
    (Harness as any).open = async (opened: any) => { storage = opened; throw new Error("open failed"); };
    await assert.rejects((await load()).run("list"), /open failed/);
    (Harness as any).open = real;
    assert.equal(storage.closed, true);
    assert.deepEqual(events, ["close:true"]);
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
    SqliteStorage.prototype.close = closeStorage;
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

test("a session that ends while its due schedule is being taken gets the schedule back instead of sending it", async () => {
  const { env, sent, load } = harnessFor("");
  const ext = await load();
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
