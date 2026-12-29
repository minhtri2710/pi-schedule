import { existsSync } from "node:fs";
import { formatSize, truncateHead, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_CONTEXT as C } from "@earendil-works/chord/context";
import { createModels, StringEnum, type JsonValue } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import { createRegistry, defineExtension, Harness, type Report } from "@earendil-works/pi-durable";
import {
  addSchedule,
  DURATION_RANGE,
  isScheduledText,
  MAX_PROMPT_CHARS,
  MAX_SCHEDULES,
  MIN_INTERVAL_MS,
  planSchedule,
  removeSchedule,
  restoreDue,
  Schedules,
  scheduledPrefix,
  settleSent,
  takeDue,
  Timer,
  type Schedule,
  type ScheduleRequest
} from "./schedule.ts";
import { onBranch } from "@minhtri2710/pi-durable-shared/on-branch";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { RELOAD_GRACE_MS } from "@minhtri2710/pi-durable-shared/reload-grace";
import { databasePath, openSessionStore } from "@minhtri2710/pi-durable-shared/session-store";

// `reportTo`: where the store's reports go. A reload keeps this record for the next instance, which points it at its own `report`.
type Open = { harness: Harness; release: () => Promise<void>; reportTo: (error: unknown) => void };
/** Codemode reaches these tools as one deferred namespace: the prompt lists a line for it, and api() shows the tools with their guidelines. */
const TOOL_EXPOSURE = {
  exposure: "deferred" as const,
  namespace: {
    name: "schedule",
    description: "Durable reminder prompts for this session: once (in), every interval or cron; list or cancel them.",
    instructions: "Each repeat costs a turn, so use every and cron sparingly. api(\"schedule\") has the whole documentation."
  }
};
const STATUS = "pi-schedule";
// A reload replaces this module but keeps the process, its lock, and the open harness; the next instance reuses them.
const opened = () => processState("pi-schedule.open", () => new Map<string, Promise<Open>>());
// Stores a reload left open for the next instance, each with the token of the reload that kept it: only these are closed when no instance takes them over.
const retained = () => processState("pi-schedule.retained", () => new Map<string, object>());
const closing = () => processState("pi-schedule.closing", () => new Map<string, Promise<void>>());

const CONFIRM_MS = 15_000;
const when = (at: number) => new Date(at).toLocaleString();
const stringEnum = <T extends readonly string[]>(values: T) => Type.Unsafe<T[number]>(StringEnum(values));
const ScheduleSchema = Type.Object({
  action: stringEnum(["create", "list", "cancel"] as const),
  in: Type.Optional(Type.String({ description: "create: send the prompt once after this long, e.g. 30m, 2h, 1d (" + DURATION_RANGE + ")" })),
  every: Type.Optional(Type.String({ description: "create: send the prompt repeatedly at this interval, e.g. 30m, 2h, 1d (" + DURATION_RANGE + ")" })),
  cron: Type.Optional(
    Type.String({
      description:
        "create: send the prompt repeatedly at the times of a five-field cron expression (minute hour day-of-month month day-of-week; *, */n, a-b, lists), e.g. 0 9 * * 1-5; may start with CRON_TZ=<IANA zone>"
    })),
  tz: Type.Optional(Type.String({ description: "create with cron: the IANA time zone its fields are read in, e.g. Europe/Berlin; the host's zone when omitted" })),
  maxIterations: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "create with every or cron: stop after this many deliveries" })),
  cancelOn: Type.Optional(Type.Literal("any", { description: "create with in: cancel the reminder when any message from the user arrives before it is due" })),
  prompt: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_PROMPT_CHARS, description: "create: the message that is sent to you when it is due" })),
  id: Type.Optional(Type.String({ description: "cancel: the schedule id from create or list" })),
});
const ScheduleItemSchema = Type.Object({
  id: Type.String(),
  prompt: Type.String(),
  nextAt: Type.Number(),
  fires: Type.Integer(),
  due: Type.Boolean(),
  every: Type.Optional(Type.Number()),
  cron: Type.Optional(Type.String()),
  tz: Type.Optional(Type.String()),
  maxIterations: Type.Optional(Type.Integer()),
  cancelOn: Type.Optional(Type.Literal("any")),
  by: Type.Optional(Type.Literal("model")),
  error: Type.Optional(Type.String({ description: "why it fires no more; cancel it and create it again" })),
  waiting: Type.Optional(Type.Literal(true, { description: "due, and held until the session returns to the branch it was set on" })),
});
const ScheduleOutputSchema = Type.Object({
  action: stringEnum(["create", "list", "cancel"] as const),
  id: Type.Optional(Type.String()),
  firstAt: Type.Optional(Type.Number()),
  schedules: Type.Optional(Type.Array(ScheduleItemSchema)),
  truncated: Type.Optional(Type.Boolean()),
});
type ScheduleOutput = Static<typeof ScheduleOutputSchema>;
const scheduleItem = ({ taskId: _taskId, dueAt: _dueAt, anchor: _anchor, ...item }: Schedule): Static<typeof ScheduleItemSchema> => item;
/** Whether the session is on the branch `item` was set on: only there is its prompt sent. */
const isHere = (sessionManager: ExtensionContext["sessionManager"], item: Schedule) => onBranch(sessionManager, item.anchor ?? null);
const isWaiting = (sessionManager: ExtensionContext["sessionManager"], item: Schedule) => item.due && !isHere(sessionManager, item);
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const text: string[] = [];
  for (const part of content) {
    if (typeof part?.type !== "string") return "";
    if (part.type === "text") {
      if (typeof part.text !== "string") return "";
      text.push(part.text);
    }
  }
  return text.join("");
}
/** Whether `message` is the prompt of this delivery. A model-created one goes out as pi-schedule's custom message, a user's as a user message: only that message counts. */
const isDelivery = (due: Schedule, message: { role: string; customType?: string; content?: unknown } | undefined) =>
  message !== undefined && (due.by === "model" ? message.role === "custom" && message.customType === "pi-schedule" : message.role === "user") && messageText(message.content).startsWith(scheduledPrefix(due));
const flattenStatus = (text: string) =>
  text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]_][^\x07\x1b]*(?:\x07|\x1b\\))/g, "").replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}]+/gu, " ").trim();
const cadence = (item: Schedule) => item.cron ? `cron ${item.cron} (${item.tz})` : item.every ? `every ${Number((item.every / MIN_INTERVAL_MS).toFixed(2))}m` : "once";
const printable = (text: string) => text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}]/gu, "");
const describe = (item: Schedule, waiting: boolean) =>
  `${item.id} · ${cadence(item)} · ${item.error ? `stopped: ${printable(item.error)}` : `next ${when(item.nextAt)}`} · fired ${item.fires}${item.maxIterations ? `/${item.maxIterations}`
    : ""}${item.cancelOn ? " · cancelled by any message" : ""}${waiting ? " · due, waiting on another branch" : item.due ? " · due" : ""}\n  ${printable(item.prompt)}`;
const COMMAND_USAGE =
  ("Usage: /schedule in <dur> [--cancel-on any] <prompt> · /schedule every <dur> [--max <n>] <prompt> · /schedule" +
    " cron [CRON_TZ=<zone>] <min> <hour> <dom> <month> <dow> [--tz <zone>] [--max <n>] <prompt> · /schedule list ·" +
    " /schedule cancel <id> (durations ") +
  DURATION_RANGE +
  ", e.g. 30m, 2h, 1d)";

/**
 * Reads /schedule's arguments. The prompt is what follows the verb, its timing and its options, with its own spacing and
 * newlines: it is the text that gets sent. Undefined when the arguments do not have the usage's shape.
 */
function parseCommand(args: string): { verb: "list" } | { verb: "cancel"; id: string } | { verb: "in" | "every" | "cron"; request: ScheduleRequest; prompt: string; timing: string } | undefined {
  const text = args.trim(), token = /(\S+)(?:\s+|$)/y, option = /--(tz|max|cancel-on)(?:\s+|$)/y;
  let offset = 0;
  const word = () => {
    token.lastIndex = offset;
    const match = token.exec(text);
    if (match) offset = token.lastIndex;
    return match?.[1];
  };
  const verb = word() ?? "list";
  if (verb === "list") return offset === text.length ? { verb } : undefined;
  if (verb === "cancel") { const id = word(); return id && offset === text.length ? { verb, id } : undefined; }
  if (verb !== "in" && verb !== "every" && verb !== "cron") return undefined;
  const request: ScheduleRequest = {};
  let timing: string;
  if (verb === "cron") {
    const fields: string[] = [];
    if (text.startsWith("CRON_TZ=", offset)) fields.push(word()!);
    for (let i = 0; i < 5; i++) { const field = word(); if (!field) return undefined; fields.push(field); }
    timing = request.cron = fields.join(" ");
  } else {
    const amount = word();
    if (!amount) return undefined;
    timing = request[verb] = amount;
  }
  for (;;) {
    option.lastIndex = offset;
    const flag = option.exec(text)?.[1];
    if (!flag) break;
    offset = option.lastIndex;
    const value = word();
    if (!value) return undefined;
    if (flag === "tz") request.tz = value;
    else if (flag === "max") { if (!/^\d+$/.test(value)) return undefined; request.maxIterations = Number(value); }
    else { if (value !== "any") return undefined; request.cancelOn = value; }
  }
  return offset < text.length ? { verb, request, prompt: text.slice(offset), timing } : undefined;
}

/**
 * Durable reminders and repeating prompts for one Pi session. Timers are pi-durable tasks asleep in a SQLite store next
 * to the session, so they survive restarts; a time that passed while Pi was closed fires once when it opens again. A
 * due prompt is sent as a user message as soon as Pi is idle.
 */
export default function (pi: ExtensionAPI) {
  let open: Promise<Open> | undefined;
  let openKey: string | undefined;
  let generation = 0;
  let stopWatch: (() => Promise<unknown>) | undefined;
  const pendingCloses = new Set<Promise<void>>();
  let ctxRef: ExtensionContext | undefined;
  // The delivery in flight, and whether a trigger arrived during it: a delivery that sent nothing looks again.
  let delivering: Promise<void> | undefined;
  let rerun = false;
  // The take in flight: until it returns, a one-shot it took is in no list and not yet unconfirmed, so a cancel finds it here.
  let taking: { harness: Harness; due: Promise<Schedule | undefined> } | undefined;
  // Set when a send fails, so its restored schedule is not retried in a loop; the next settled agent retries.
  let paused = false;
  // A prompt sent but not yet seen starting. Pi rejects a send (no credentials, compaction) asynchronously and tells only
  // the user, so a prompt still unseen when the agent settles or the session ends is put back.
  // Pi gives the extension no sign of that rejection, so the wait is bounded: every CONFIRM_MS the timer looks whether Pi is idle, and if it is, the prompt is put back and sending pauses until the next settled agent.
  let unconfirmed: { harness: Harness; due: Schedule; timer: ReturnType<typeof setTimeout> } | undefined;
  // The prompt put back last: slow input hooks or auth can still start it while Pi reads as idle, and it is then taken again.
  // shortcut: if another run settles first, it is sent twice; upgrade when Pi reports a rejected send to the extension.
  let late: { harness: Harness; due: Schedule } | undefined;
  // A run is active from agent_start until our agent_settled handler: Pi reports idle while earlier handlers of that event still await, and a prompt sent then is deferred, not started.
  let running = false;

  function storeKey(ctx: ExtensionContext) {
    return databasePath(ctx, "pi-schedule").path;
  }

  const harnessKeys = new WeakMap<Harness, string>();
  let nextHarnessId = 0;
  const cancelKey = (harness: Harness, id: string) => {
    let key = harnessKeys.get(harness);
    if (key === undefined) {
      key = String(++nextHarnessId);
      harnessKeys.set(harness, key);
    }
    return `${key}:${id}`;
  };

  async function openStore(ctx: ExtensionContext): Promise<Open> {
    // Read before any await: a reload meanwhile makes the ctx stale, and the next instance shares this open.
    const { sessionManager } = ctx;
    const store = await openSessionStore(ctx, "pi-schedule");
    let harness: Harness | undefined;
    const record = { reportTo: report } as Pick<Open, "reportTo">;
    try {
      const registry = createRegistry();
      registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
      harness = await Harness.open(store.storage, { models: createModels(), registry, onReport: (r: Report) => record.reportTo(r.error ?? r.kind) }, C);
      harnessKeys.set(harness, `${storeKey(ctx)}#${++nextHarnessId}`);
      harness.resume();
      await harness.commit(async (tx) => { await tx.doc(Schedules); }, C);
      await settleSent(harness, (sent) =>
        sessionManager
          .getEntries()
          .some((
            entry) =>
              Date.parse(entry.timestamp) >= sent.takenAt &&
              isDelivery(
                sent,
                entry.type === "message"
                  ? entry.message
                  : entry.type === "custom_message"
                    ? { role: "custom", customType: entry.customType, content: entry.content }
                    : undefined)));
      return Object.assign(record, { harness, release: store.releaseLock });
    } catch (error) {
      await (harness ? harness.close(C) : store.storage.close(C)).catch(() => {});
      await store.releaseLock();
      throw error;
    }
  }

  async function openFor(ctx: ExtensionContext, gen: number): Promise<Open> {
    const key = storeKey(ctx), store = opened();
    const pendingClose = closing().get(key);
    if (pendingClose) await pendingClose.catch(() => {});
    if (gen !== generation) throw new Error("Schedule session changed while opening");
    let shared: Promise<Open> | undefined = store.get(key);
    if (!shared) {
      shared = openStore(ctx);
      store.set(key, shared);
      shared.catch(() => { if (store.get(key) === shared) store.delete(key); });
    }
    const current: Open = await shared;
    if (gen !== generation) return current;
    current.reportTo = report;
    retained().delete(key);
    try {
      const watch = (await current.harness.watchDoc(Schedules, C))!;
      if (gen !== generation) { await watch.stop().catch(() => {}); return current; }
      watch.start(async (call) => { if (gen === generation && call.kind === "value") { status(call.value.schedules); kick(); } });
      status(watch.value.schedules);
      const prevStop = stopWatch;
      stopWatch = () => watch.stop();
      await prevStop?.();
    } catch (error) {
      // This session's store only: the harness and lock go now, and a retry opens a fresh one.
      stopWatch = undefined;
      await closeSession(shared, key, undefined, () => undefined, undefined).catch(() => {});
      throw error;
    }
    return current;
  }

  // Due schedules the user has already been told are waiting, so each is announced once.
  const announced = new Set<string>();
  const stopped = new Set<string>();
  function status(schedules: readonly Schedule[]) {
    if (!ctxRef) return;
    const { sessionManager, ui } = ctxRef;
    const waiting = new Set(schedules.filter((item) => isWaiting(sessionManager, item)));
    for (const id of announced) if (!schedules.some((item) => item.id === id && item.due)) announced.delete(id);
    for (const item of waiting) {
      if (announced.has(item.id)) continue;
      announced.add(item.id);
      const name = flattenStatus(item.prompt).slice(0, 80);
      ui.notify(`Schedule ${item.id} (${name}) is due and waiting: it was set on another branch. Return there with /tree to receive it, or drop it with /schedule cancel ${item.id}.`, "info");
    }
    for (const item of schedules) {
      if (!item.error || stopped.has(item.id)) continue;
      stopped.add(item.id);
      ui.notify(`Schedule ${item.id} (${flattenStatus(item.prompt).slice(0, 80)}) fires no more: ${flattenStatus(item.error)}. Drop it with /schedule cancel ${item.id} and create it again.`, "error");
    }
    const next = schedules.reduce<number | undefined>((min, item) => item.error || waiting.has(item) || (min !== undefined && min <= item.nextAt) ? min : item.nextAt, undefined);
    // A failure shown in the status bar stays until the next settled agent.
    if (paused) return;
    ui.setStatus(STATUS, schedules.length ? `schedule ${schedules.length} · next ${next ? when(next) : "-"}${waiting.size ? ` · ${waiting.size} waiting on another branch` : ""}` : undefined);
  }

  // Manual compaction and tree navigation can end without an agent_settled event.
  let idleRetry: ReturnType<typeof setTimeout> | undefined;
  function checkIdle() {
    if (ctxRef?.isIdle()) return true;
    if (!idleRetry) {
      idleRetry = setTimeout(() => { idleRetry = undefined; kick(); }, 250);
      idleRetry.unref?.();
    }
    return false;
  }

  function deliver(): Promise<void> {
    if (delivering) { rerun = true; return delivering; }
    delivering = (async () => {
      for (;;) {
        rerun = false;
        const gen = generation;
        if (paused || unconfirmed || running || !open || !checkIdle()) return;
        const { harness } = await open;
        if (gen !== generation) return;
        const { sessionManager } = ctxRef!;
        const take = { harness, due: takeDue(harness, (item) => isHere(sessionManager, item)) };
        taking = take;
        let due: Schedule | undefined;
        try { due = await take.due; }
        finally { taking = undefined; }
        if (due && (gen !== generation || paused || unconfirmed || running || !open || !checkIdle())) {
          await restore({ harness, due });
          return;
        }
        if (gen !== generation) return;
        // Checked again with no await before the send: /tree may have left the branch during the take, or a cancel started.
        if (due && (!isHere(sessionManager, due) || cancelling.has(cancelKey(harness, due.id)))) {
          await restore({ harness, due });
          continue;
        }
        // One prompt per idle turn: the turn it starts settles and delivers the next.
        if (due) {
          // As a follow-up, so a turn that started meanwhile queues it instead of rejecting it.
          const expire = () => {
            if (unconfirmed !== sent) return;
            // Pi is working, or holds queued messages: the prompt may be among them or starting.
            if (!ctxRef?.isIdle() || ctxRef.hasPendingMessages()) { sent.timer = setTimeout(expire, CONFIRM_MS); sent.timer.unref?.(); return; }
            paused = true;
            report(new Error(`pi-schedule: ${due.id} was not seen starting; it is put back until the next run.`));
            putBack().catch(report);
          };
          const sent = { harness, due, timer: setTimeout(expire, CONFIRM_MS) };
          sent.timer.unref?.();
          unconfirmed = sent;
          late = undefined;
          // A model-created prompt is not the user's words: it goes in as a custom message, which pi-guards does not take for what the user asked.
          try {
            const text = scheduledPrefix(due) + due.prompt;
            if (due.by === "model") pi.sendMessage({ customType: "pi-schedule", content: text, display: true }, { deliverAs: "followUp", triggerTurn: true });
            else pi.sendUserMessage(text, { deliverAs: "followUp" });
          }
          catch (error) { clearTimeout(sent.timer); unconfirmed = undefined; paused = true; await restore({ harness, due }); throw error; }
          return;
        }
        if (!rerun) return;
      }
    })().finally(() => { delivering = undefined; });
    return delivering;
  }
  // Detaches the unconfirmed prompt at once, so a session switch cannot hand it to the next session's delivery.
  const detach = () => { const lost = unconfirmed; unconfirmed = undefined; if (lost) clearTimeout(lost.timer); return lost; };
  // Put-backs and cancels in flight, by schedule id. A put-back waits for the cancels of its schedule that started first and
  // skips the restore if one of them removed it; a cancel waits for a put-back that started first, then removes what it restored.
  // A close waits for every put-back of its harness, so a detached one-shot is written back before the store closes.
  const restoring = new Set<{ harness: Harness; id: string; done: Promise<void> }>();
  const cancelling = new Map<string, Promise<Schedule | undefined>>();
  const restore = (lost: { harness: Harness; due: Schedule } | undefined): Promise<void> => {
    if (!lost) return Promise.resolve();
    const cancel = cancelling.get(cancelKey(lost.harness, lost.due.id));
    const entry = { harness: lost.harness, id: lost.due.id, done: Promise.resolve() };
    entry.done = (async () => {
      if (cancel && await cancel) return;
      await restoreDue(lost.harness, lost.due);
    })().finally(() => { restoring.delete(entry); });
    restoring.add(entry);
    return entry.done;
  };
  const restored = (harness: Harness, id?: string) => Promise.allSettled([...restoring].filter((item) => item.harness === harness && (id === undefined || item.id === id)).map((item) => item.done));
  const putBack = () => { const lost = detach(); late = lost ?? late; return restore(lost); };
  // A one-shot that was taken and not yet confirmed is in no list: cancelling it must also stop its being put back.
  const cancelSchedule = (harness: Harness, id: string, by?: "model") => {
    const pending = restored(harness, id);
    // Taken now: a put-back that detaches it meanwhile waits for this cancel instead of restoring it.
    const inFlight = unconfirmed?.harness === harness && unconfirmed.due.id === id ? unconfirmed : undefined;
    const take = taking?.harness === harness ? taking.due : undefined;
    const run = (async () => {
      await pending;
      const taken = await take?.catch(() => undefined);
      const removed = await removeSchedule(harness, id, by, inFlight?.due ?? taken);
      if (inFlight && unconfirmed === inFlight) detach();
      return removed;
    })();
    const key = cancelKey(harness, id);
    // Kept with the earlier cancels of this schedule: a refused one must not hide one that removed it.
    const tracked: Promise<Schedule | undefined> = Promise.all([cancelling.get(key), run.catch(() => undefined)])
      .then(([earlier, removed]) => earlier ?? removed)
      .finally(() => { if (cancelling.get(key) === tracked) cancelling.delete(key); });
    cancelling.set(key, tracked);
    return run;
  };
  const report = (error: unknown) => ctxRef?.ui.setStatus(STATUS, flattenStatus(error instanceof Error ? error.message : String(error)));
  const kick = () => { deliver().catch(report); };

  function closeSession(prevOpen: Promise<Open>, prevKey: string, prevStop: (() => Promise<unknown>) | undefined, prevDelivering: () => Promise<void> | undefined, lost: { harness: Harness; due: Schedule } | undefined): Promise<void> {
    const run = (async () => {
      const current = await prevOpen.catch(() => undefined);
      await prevStop?.().catch(() => {});
      await prevDelivering()?.catch(() => {});
      await restore(lost).catch(report);
      if (!current) return;
      await restored(current.harness);
      const store = opened();
      if (await store.get(prevKey)?.catch(() => undefined) === current) store.delete(prevKey);
      try { await current.harness.close(C); } finally { await current.release(); }
    })();
    const tracked = run.finally(() => { if (closing().get(prevKey) === tracked) closing().delete(prevKey); });
    closing().set(prevKey, tracked);
    return tracked;
  }

  // A reload keeps its store open for the next instance; one that never reopens that session leaves it here, with its lock.
  // `token`: close the store only while the reload that kept it is still the one keeping it.
  function closeStray(key: string, token?: object) {
    if (!retained().has(key) || (token && retained().get(key) !== token)) return;
    const stray = opened().get(key);
    if (!stray) { retained().delete(key); return; }
    if (closing().has(key)) return;
    retained().delete(key);
    const done = closeSession(stray, key, undefined, () => undefined, undefined).catch(() => {}).finally(() => { pendingCloses.delete(done); });
    pendingCloses.add(done);
  }
  function closeStrays(except?: string) {
    for (const key of [...retained().keys()]) if (key !== except) closeStray(key);
  }

  const closeActive = (ctx: ExtensionContext) => {
    if (!open) return;
    generation++;
    clearTimeout(idleRetry); idleRetry = undefined;
    const prevOpen = open, prevKey = openKey!, prevStop = stopWatch, prevDelivering = delivering, lost = detach();
    stopWatch = undefined;
    open = undefined;
    openKey = undefined;
    paused = false;
    late = undefined;
    ctx.ui.setStatus(STATUS, undefined);
    const done = closeSession(prevOpen, prevKey, prevStop, () => prevDelivering, lost).catch(() => {}).finally(() => { pendingCloses.delete(done); });
    pendingCloses.add(done);
  };

  const ensure = (ctx: ExtensionContext) => {
    const key = storeKey(ctx);
    if (open && openKey !== key) closeActive(ctx);
    if (!open) {
      closeStrays(key);
      const gen = generation;
      openKey = key;
      const opening = openFor(ctx, gen).catch((error) => { if (open === opening) { open = undefined; openKey = undefined; } throw error; });
      open = opening;
    }
    return open;
  };

  pi.on("agent_start", () => { running = true; });
  pi.on("session_start", (_event, ctx) => {
    ctxRef = ctx;
    running = false;
    const db = databasePath(ctx, "pi-schedule");
    const key = db.path;
    if (db.persistent && !existsSync(key) && !opened().has(key) && !retained().has(key)) {
      if (open && openKey !== key) closeActive(ctx);
      closeStrays(key);
      return;
    }
    const opening = ensure(ctx);
    const gen = generation;
    void opening.then(() => gen === generation ? deliver() : undefined).catch((error) => { if (gen === generation) ctx.ui.setStatus(STATUS, flattenStatus(error instanceof Error ? error.message : String(error))); });
  });
  // A one-shot set to be cancelled by any message goes when the user writes before it is due; prompts schedules deliver do not count.
  const cancelOnMessage = async (gen: number) => {
    const current = await open?.catch(() => undefined);
    if (!current || gen !== generation) return;
    await restored(current.harness);
    const listed = (await current.harness.snapshot(Schedules, C))?.schedules ?? [];
    const taken = taking?.harness === current.harness ? await taking.due.catch(() => undefined) : undefined;
    if (gen !== generation) return;
    const all = taken && !listed.some((item) => item.id === taken.id) ? [...listed, { ...taken, due: true }] : listed;
    // One already due and waiting for its branch was not overtaken by this message.
    const schedules = all.filter((item) => !isWaiting(ctxRef!.sessionManager, item));
    // A one-shot taken and sent but not yet seen starting is in no list; the user writing first cancels it too.
    const inFlight = unconfirmed?.harness === current.harness && unconfirmed.due.cancelOn === "any" ? [unconfirmed.due.id] : [];
    for (const id of [...schedules.filter((item) => item.cancelOn === "any").map((item) => item.id), ...inFlight]) if (gen === generation) await cancelSchedule(current.harness, id);
  };
  // Awaited by Pi, so the run cannot settle, and send again, before the late prompt is taken.
  const takeLate = async ({ harness, due }: { harness: Harness; due: Schedule }) => {
    await restored(harness, due.id);
    await takeDue(harness, (item) => item.id === due.id);
  };
  pi.on("message_start", (event) => {
    const { message } = event;
    if (message.role !== "user" && message.role !== "custom") return;
    if (unconfirmed && isDelivery(unconfirmed.due, message)) detach();
    else if (late && isDelivery(late.due, message)) {
      const started = late;
      late = undefined;
      return takeLate(started).catch(report);
    }
    else if (message.role === "user" && open && !isScheduledText(messageText(message.content))) cancelOnMessage(generation).catch(report);
  });
  // /tree can bring a waiting prompt's branch back, or leave one behind.
  pi.on("session_tree", async (_event, ctx) => {
    ctxRef = ctx;
    const gen = generation;
    const current = await open?.catch(() => undefined);
    const saved = current ? await current.harness.snapshot(Schedules, C) : undefined;
    if (gen !== generation) return;
    if (saved) status(saved.schedules);
    kick();
  });
  // A sent prompt starts before the run that takes it settles; one still unseen was rejected.
  pi.on("agent_settled", async (_event, ctx) => {
    running = false;
    // An abort or a compaction in mid-turn settles the run with its follow-ups still queued; Pi starts them with the next run.
    if (!ctx.hasPendingMessages()) await putBack().catch(report);
    const wasPaused = paused;
    paused = false;
    const gen = generation;
    kick();
    if (wasPaused && open) {
      await delivering?.catch(() => {});
      if (gen !== generation || paused || !open) return;
      const current = await open.catch(() => undefined);
      const saved = current ? await current.harness.snapshot(Schedules, C).catch(() => undefined) : undefined;
      if (saved && gen === generation && !paused) status(saved.schedules);
    }
  });
  pi.on("session_shutdown", async (event) => {
    // First, so a delivery or an open that is awaiting meanwhile sees the session gone.
    generation++;
    clearTimeout(idleRetry); idleRetry = undefined;
    const prevOpen = open, prevKey = openKey, stop = stopWatch;
    open = undefined;
    openKey = undefined;
    stopWatch = undefined;
    paused = false;
    late = undefined;
    const lost = detach();
    try {
      if (prevOpen && event.reason === "reload") {
        // The store and its lock stay open for the next instance.
        const token = {};
        retained().set(prevKey!, token);
        try {
          const current = await prevOpen.catch(() => undefined);
          await stop?.().catch(() => {});
          await delivering?.catch(() => {});
          await restore(lost).catch(report);
          if (current) await restored(current.harness);
        } finally {
          // A store a reload left open waits RELOAD_GRACE_MS for the next instance, else it is closed with its lock (the reload
          // disabled pi-schedule). The grace starts once this instance is done with the store, so a stray close cannot overlap its put-back.
          setTimeout(closeStray, RELOAD_GRACE_MS, prevKey!, token).unref?.();
        }
      } else if (prevOpen) await closeSession(prevOpen, prevKey!, stop, () => delivering, lost);
      if (event.reason !== "reload") closeStrays();
    } finally {
      if (pendingCloses.size) await Promise.allSettled([...pendingCloses]);
    }
  });

  pi.registerTool({ ...TOOL_EXPOSURE,
    name: "schedule",
    label: "Schedule",
    executionMode: "sequential",
    description:
      ("Durable reminders for this session: create one that sends you a prompt once (in), repeatedly at an interval" +
        " (every) or at the times of a cron expression (cron, read in tz or a CRON_TZ= prefix), list them, or cancel one" +
        " (only a schedule you created; the user cancels theirs with /schedule). maxIterations ends a repeating schedule" +
        " after that many deliveries; cancelOn any drops a one-shot when the user writes first. A due prompt arrives as a" +
        " message once Pi is idle and on the conversation branch the schedule was created on (at most ") +
      MAX_SCHEDULES +
      (" schedules at once), and each repeat costs a turn, so use every and cron sparingly, give them maxIterations" +
        " when the work has an end, and cancel them when they are no longer needed. Schedules show in the status bar and" +
        " the user can cancel them with /schedule."),
    promptSnippet: "Schedule a reminder prompt for later, or list or cancel schedules",
    parameters: ScheduleSchema,
    outputSchema: ScheduleOutputSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      ctxRef = ctx;
      const anchor = ctx.sessionManager.getLeafId();
      const { harness } = await ensure(ctx);
      const result = (value: string, details: Record<string, unknown>, structuredContent: ScheduleOutput) => ({
        content: [{ type: "text" as const, text: value }],
        details,
        structuredContent: structuredContent as unknown as JsonValue,
      });
      if (params.action === "list") {
        const schedules = (await harness.snapshot(Schedules, C))?.schedules ?? [];
        const items = schedules.map((item) => ({ item, waiting: isWaiting(ctx.sessionManager, item) }));
        const raw = items.length ? items.map(({ item, waiting }) => describe(item, waiting)).join("\n") : "No schedules.";
        const out = truncateHead(raw);
        const listed = out.truncated
          ? `${out.content}\n\n[Output truncated: showing ${out.outputLines} of ${out.totalLines} lines (${formatSize(out.outputBytes)} of ${formatSize(out.totalBytes)}).]`
          : out.content;
        return result(listed, { schedules }, { action: "list", schedules: items.map(({ item, waiting }) => ({ ...scheduleItem(item), ...(waiting ? { waiting } : {}) })), truncated: out.truncated });
      }
      if (params.action === "cancel") {
        if (!params.id) throw new Error("cancel requires id");
        const removed = await cancelSchedule(harness, params.id, "model");
        if (!removed) throw new Error(`No schedule ${params.id}`);
        return result(`Cancelled ${removed.id}.`, { id: removed.id }, { action: "cancel", id: removed.id });
      }
      const { firstAt, ...timing } = planSchedule(params, Date.now());
      if (!params.prompt?.trim()) throw new Error("create requires prompt");
      const id = await addSchedule(harness, params.prompt.trim(), firstAt, { ...timing, by: "model", anchor });
      const how = timing.cron ? `cron ${timing.cron} (${timing.tz})` : params.every !== undefined ? `every ${params.every}` : `in ${params.in}`;
      return result(`Scheduled ${id} ${how}${timing.maxIterations ? ` for ${timing.maxIterations} deliveries` : ""}; first at ${when(firstAt)}.`, { id, firstAt }, { action: "create", id, firstAt });
    },
  });
  pi.registerCommand("schedule", {
    description: "Durable reminders: in <30m|2h|1d> <prompt>, every <dur> <prompt>, cron <5 fields> <prompt>, list, cancel <id>",
    getArgumentCompletions: (prefix) => {
      const values = ["list", "in", "every", "cron", "cancel"];
      const hits = values.filter((value) => value.startsWith(prefix));
      return hits.length ? [...hits, ...values.filter((value) => !value.startsWith(prefix))].map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      ctxRef = ctx;
      const anchor = ctx.sessionManager.getLeafId();
      const command = parseCommand(args);
      if (!command) return ctx.ui.notify(COMMAND_USAGE, "warning");
      let planned: ReturnType<typeof planSchedule> | undefined;
      if (command.verb !== "list" && command.verb !== "cancel") {
        if (command.prompt.length > MAX_PROMPT_CHARS) return ctx.ui.notify(`Schedule prompt exceeds ${MAX_PROMPT_CHARS} characters.`, "warning");
        try { planned = planSchedule(command.request, Date.now()); }
        catch (error) { return ctx.ui.notify(`${error instanceof Error ? error.message : String(error)}. ${COMMAND_USAGE}`, "warning"); }
      }
      const { harness } = await ensure(ctx);
      if (command.verb === "list") {
        const schedules = (await harness.snapshot(Schedules, C))?.schedules ?? [];
        return ctx.ui.notify(schedules.length ? schedules.map((item) => describe(item, isWaiting(ctx.sessionManager, item))).join("\n") : "No schedules.", "info");
      }
      if (command.verb === "cancel") {
        const removed = await cancelSchedule(harness, command.id);
        return ctx.ui.notify(removed ? `Cancelled ${removed.id}.` : `No schedule ${command.id}.`, removed ? "info" : "warning");
      }
      const { firstAt, ...timing } = planned!;
      const id = await addSchedule(harness, command.prompt, firstAt, { ...timing, anchor });
      const how = timing.cron ? `cron ${timing.cron} (${timing.tz})` : `${command.verb} ${command.timing}`;
      ctx.ui.notify(`Scheduled ${id} ${how}${timing.maxIterations ? ` for ${timing.maxIterations} deliveries` : ""}; first at ${when(firstAt)}.`, "info");
    },
  });
}
