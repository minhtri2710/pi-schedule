import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_CONTEXT as C } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createRegistry, defineExtension, Harness, type Report } from "@earendil-works/pi-durable";
import { addSchedule, DURATION_RANGE, MAX_PROMPT_CHARS, MAX_SCHEDULES, MIN_INTERVAL_MS, parseDuration, removeSchedule, restoreDue, Schedules, scheduledPrefix, takeDue, Timer, type Schedule } from "./schedule.ts";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { databasePath, openSessionStore } from "@minhtri2710/pi-durable-shared/session-store";

// `reportTo`: where the store's reports go. A reload keeps this record for the next instance, which points it at its own `report`.
type Open = { harness: Harness; release: () => Promise<void>; reportTo: (error: unknown) => void };
const STATUS = "pi-schedule";
// A reload replaces this module but keeps the process, its lock, and the open harness; the next instance reuses them.
const opened = () => processState("pi-schedule.open", () => new Map<string, Promise<Open>>());
// Stores a reload left open for the next instance, each with the token of the reload that kept it: only these are closed when no instance takes them over.
const retained = () => processState("pi-schedule.retained", () => new Map<string, object>());
const closing = () => processState("pi-schedule.closing", () => new Map<string, Promise<void>>());

const CONFIRM_MS = 15_000;
/** How long a store a reload left open waits for the next instance: if no instance takes it over by then (the reload disabled pi-schedule), it is closed with its lock. */
export const RELOAD_GRACE_MS = 5_000;
const when = (at: number) => new Date(at).toLocaleString();
const ScheduleSchema = Type.Object({
  action: Type.Union([Type.Literal("create"), Type.Literal("list"), Type.Literal("cancel")]),
  in: Type.Optional(Type.String({ description: "create: send the prompt once after this long, e.g. 30m, 2h, 1d (" + DURATION_RANGE + ")" })),
  every: Type.Optional(Type.String({ description: "create: send the prompt repeatedly at this interval, e.g. 30m, 2h, 1d (" + DURATION_RANGE + ")" })),
  prompt: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_PROMPT_CHARS, description: "create: the message that is sent to you when it is due" })),
  id: Type.Optional(Type.String({ description: "cancel: the schedule id from create or list" })),
});
const describe = (item: Schedule) => `${item.id} · ${item.every ? `every ${Number((item.every / MIN_INTERVAL_MS).toFixed(2))}m` : "once"} · next ${when(item.nextAt)} · fired ${item.fires}${item.due ? " · due" : ""}\n  ${item.prompt.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")}`;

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
  // Set when a send fails, so its restored schedule is not retried in a loop; the next settled agent retries.
  let paused = false;
  // A prompt sent but not yet seen starting. Pi rejects a send (no credentials, compaction) asynchronously and tells only
  // the user, so a prompt still unseen when the agent settles or the session ends is put back.
  // Pi gives the extension no sign of that rejection, so the wait is bounded: past CONFIRM_MS the prompt is put back and sending pauses until the next settled agent.
  // shortcut: a start later than CONFIRM_MS is delivered twice; upgrade when Pi reports a rejected send to the extension.
  let unconfirmed: { harness: Harness; due: Schedule; timer: ReturnType<typeof setTimeout> } | undefined;
  // A run is active from agent_start until our agent_settled handler: Pi reports idle while earlier handlers of that event still await, and a prompt sent then is deferred, not started.
  let running = false;

  function storeKey(ctx: ExtensionContext) {
    return databasePath(ctx, "pi-schedule").path;
  }

  async function openStore(ctx: ExtensionContext): Promise<Open> {
    const store = await openSessionStore(ctx, "pi-schedule");
    let harness: Harness | undefined;
    const record = { reportTo: report } as Pick<Open, "reportTo">;
    try {
      const registry = createRegistry();
      registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
      harness = await Harness.open(store.storage, { models: createModels(), registry, onReport: (r: Report) => record.reportTo(r.error ?? r.kind) }, C);
      harness.resume();
      await harness.commit(async (tx) => { await tx.doc(Schedules); }, C);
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
    current.reportTo = report;
    retained().delete(key);
    if (gen !== generation) return current;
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

  function status(schedules: readonly Schedule[]) {
    const next = schedules.reduce<number | undefined>((min, item) => min === undefined || item.nextAt < min ? item.nextAt : min, undefined);
    // A failure shown in the status bar stays until the next settled agent.
    if (paused) return;
    ctxRef?.ui.setStatus(STATUS, schedules.length ? `schedule ${schedules.length} · next ${next ? when(next) : "-"}` : undefined);
  }

  function deliver(): Promise<void> {
    if (delivering) { rerun = true; return delivering; }
    delivering = (async () => {
      for (;;) {
        rerun = false;
        const gen = generation;
        if (paused || unconfirmed || running || !open || !ctxRef?.isIdle()) return;
        const { harness } = await open;
        if (gen !== generation) return;
        const due = await takeDue(harness);
        if (due && (gen !== generation || paused || unconfirmed || running || !open || !ctxRef?.isIdle())) {
          await restoreDue(harness, due);
          return;
        }
        if (gen !== generation) return;
        // One prompt per idle turn: the turn it starts settles and delivers the next.
        if (due) {
          // As a follow-up, so a turn that started meanwhile queues it instead of rejecting it.
          const sent = { harness, due, timer: setTimeout(() => { if (unconfirmed !== sent) return; paused = true; report(new Error(`pi-schedule: ${due.id} was not seen starting; it is put back until the next run.`)); putBack().catch(report); }, CONFIRM_MS) };
          sent.timer.unref?.();
          unconfirmed = sent;
          // A model-created prompt is not the user's words: it goes in as a custom message, which pi-guards does not take for what the user asked.
          try {
            const text = scheduledPrefix(due.id) + due.prompt;
            if (due.by === "model") pi.sendMessage({ customType: "pi-schedule", content: text, display: true }, { deliverAs: "followUp", triggerTurn: true });
            else pi.sendUserMessage(text, { deliverAs: "followUp" });
          }
          catch (error) { clearTimeout(sent.timer); unconfirmed = undefined; paused = true; await restoreDue(harness, due); throw error; }
          return;
        }
        if (!rerun) return;
      }
    })().finally(() => { delivering = undefined; });
    return delivering;
  }
  // Detaches the unconfirmed prompt at once, so a session switch cannot hand it to the next session's delivery.
  const detach = () => { const lost = unconfirmed; unconfirmed = undefined; if (lost) clearTimeout(lost.timer); return lost; };
  // Put-backs and cancels in flight, by schedule id. A put-back waits for a cancel of its schedule that started first and
  // skips the restore if the cancel removed it; a cancel waits for a put-back that started first, then removes what it restored.
  // A close waits for every put-back of its harness, so a detached one-shot is written back before the store closes.
  const restoring = new Set<{ harness: Harness; id: string; done: Promise<void> }>();
  const cancelling = new Map<string, Promise<Schedule | undefined>>();
  const restore = (lost: { harness: Harness; due: Schedule } | undefined): Promise<void> => {
    if (!lost) return Promise.resolve();
    const cancel = cancelling.get(lost.due.id);
    const entry = { harness: lost.harness, id: lost.due.id, done: Promise.resolve() };
    entry.done = (async () => {
      if (cancel && await cancel.catch(() => undefined)) return;
      await restoreDue(lost.harness, lost.due);
    })().finally(() => { restoring.delete(entry); });
    restoring.add(entry);
    return entry.done;
  };
  const restored = (harness: Harness, id?: string) => Promise.allSettled([...restoring].filter((item) => item.harness === harness && (id === undefined || item.id === id)).map((item) => item.done));
  const putBack = () => restore(detach());
  // A one-shot that was taken and not yet confirmed is in no list: cancelling it must also stop its being put back.
  const cancelSchedule = (harness: Harness, id: string, by?: "model") => {
    const pending = restored(harness, id);
    // Taken now: a put-back that detaches it meanwhile waits for this cancel instead of restoring it.
    const inFlight = unconfirmed?.harness === harness && unconfirmed.due.id === id ? unconfirmed : undefined;
    const run = (async () => {
      await pending;
      const removed = await removeSchedule(harness, id, by, inFlight?.due);
      if (inFlight && unconfirmed === inFlight) detach();
      return removed;
    })();
    const tracked: Promise<Schedule | undefined> = run.finally(() => { if (cancelling.get(id) === tracked) cancelling.delete(id); });
    cancelling.set(id, tracked);
    return tracked;
  };
  const report = (error: unknown) => ctxRef?.ui.setStatus(STATUS, error instanceof Error ? error.message : String(error));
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
    const prevOpen = open, prevKey = openKey!, prevStop = stopWatch, prevDelivering = delivering, lost = detach();
    stopWatch = undefined;
    open = undefined;
    openKey = undefined;
    paused = false;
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
    void opening.then(() => gen === generation ? deliver() : undefined).catch((error) => { if (gen === generation) ctx.ui.setStatus(STATUS, error instanceof Error ? error.message : String(error)); });
  });
  pi.on("message_start", (event) => {
    const { message } = event;
    if (!unconfirmed || (message.role !== "user" && message.role !== "custom")) return;
    const text = typeof message.content === "string" ? message.content : (message.content as { type: string; text?: string }[]).map((part) => part.type === "text" ? part.text ?? "" : "").join("");
    // A model-created prompt goes out as pi-schedule's custom message, a user's as a user message: only that message confirms it.
    if (unconfirmed.due.by === "model" ? message.role !== "custom" || message.customType !== "pi-schedule" : message.role !== "user") return;
    if (text.startsWith(scheduledPrefix(unconfirmed.due.id))) detach();
  });
  // A sent prompt starts before the run that takes it settles; one still unseen was rejected.
  pi.on("agent_settled", async () => {
    running = false;
    await putBack().catch(report);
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
    const prevOpen = open, prevKey = openKey, stop = stopWatch;
    open = undefined;
    openKey = undefined;
    stopWatch = undefined;
    paused = false;
    const lost = detach();
    try {
      if (prevOpen && event.reason === "reload") {
        // The store and its lock stay open for the next instance.
        const token = {};
        retained().set(prevKey!, token);
        setTimeout(closeStray, RELOAD_GRACE_MS, prevKey!, token).unref?.();
        const current = await prevOpen.catch(() => undefined);
        await stop?.().catch(() => {});
        await delivering?.catch(() => {});
        await restore(lost).catch(report);
        if (current) await restored(current.harness);
      } else if (prevOpen) await closeSession(prevOpen, prevKey!, stop, () => delivering, lost);
      if (event.reason !== "reload") closeStrays();
    } finally {
      if (pendingCloses.size) await Promise.allSettled([...pendingCloses]);
    }
  });

  pi.registerTool({
    name: "schedule",
    label: "Schedule",
    description: "Durable reminders for this session: create one that sends you a prompt once (in) or repeatedly (every) when it is due, list them, or cancel one (only a schedule you created; the user cancels theirs with /schedule). A due prompt arrives as a message once Pi is idle (at most " + MAX_SCHEDULES + " schedules at once), and each repeat costs a turn, so use every sparingly and cancel it when it is no longer needed. Schedules show in the status bar and the user can cancel them with /schedule.",
    promptSnippet: "Schedule a reminder prompt for later, or list or cancel schedules",
    parameters: ScheduleSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      ctxRef = ctx;
      const { harness } = await ensure(ctx);
      const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });
      if (params.action === "list") {
        const schedules = (await harness.snapshot(Schedules, C))?.schedules ?? [];
        return { content: [{ type: "text" as const, text: schedules.length ? schedules.map(describe).join("\n") : "No schedules." }], details: { schedules } };
      }
      if (params.action === "cancel") {
        if (!params.id) throw new Error("cancel requires id");
        const removed = await cancelSchedule(harness, params.id, "model");
        if (!removed) throw new Error(`No schedule ${params.id}`);
        return { ...text(`Cancelled ${removed.id}.`), details: { id: removed.id } };
      }
      if ((params.in === undefined) === (params.every === undefined)) throw new Error("create requires exactly one of in or every");
      if (!params.prompt?.trim()) throw new Error("create requires prompt");
      const duration = (params.in ?? params.every)!, ms = parseDuration(duration);
      if (!ms) throw new Error(`${duration} is not a duration from ${DURATION_RANGE}, such as 30m, 2h or 1d`);
      const firstAt = Date.now() + ms;
      const id = await addSchedule(harness, params.prompt.trim(), firstAt, params.every === undefined ? undefined : ms, "model");
      return { ...text(`Scheduled ${id} ${params.every === undefined ? "in" : "every"} ${duration}; first at ${when(firstAt)}.`), details: { id, firstAt } };
    },
  });
  pi.registerCommand("schedule", {
    description: "Durable reminders: in <30m|2h|1d> <prompt>, every <dur> <prompt>, list, cancel <id>",
    getArgumentCompletions: (prefix) => {
      const values = ["list", "in", "every", "cancel"];
      const hits = values.filter((value) => value.startsWith(prefix));
      return hits.length ? [...hits, ...values.filter((value) => !value.startsWith(prefix))].map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      ctxRef = ctx;
      const [verb = "list", amount = "", ...rest] = args.trim().split(/\s+/).filter(Boolean);
      // The prompt keeps its own spacing and newlines: it is the text that gets sent.
      const prompt = args.trim().replace(/^\S+\s+\S+\s*/, "");
      const ms = parseDuration(amount);
      const usage = "Usage: /schedule in|every <" + DURATION_RANGE + ", e.g. 30m, 2h, 1d> <prompt> · /schedule list · /schedule cancel <id>";
      if (verb !== "list" && verb !== "cancel" && ((verb !== "in" && verb !== "every") || !ms || !prompt)) return ctx.ui.notify(usage, "warning");
      if (verb === "list" && (amount || rest.length)) return ctx.ui.notify(usage, "warning");
      if (verb === "cancel" && (!amount || rest.length)) return ctx.ui.notify(usage, "warning");
      if (prompt.length > MAX_PROMPT_CHARS) return ctx.ui.notify(`Schedule prompt exceeds ${MAX_PROMPT_CHARS} characters.`, "warning");
      const { harness } = await ensure(ctx);
      if (verb === "list") {
        const schedules = (await harness.snapshot(Schedules, C))?.schedules ?? [];
        return ctx.ui.notify(schedules.length ? schedules.map(describe).join("\n") : "No schedules.", "info");
      }
      if (verb === "cancel") {
        const removed = await cancelSchedule(harness, amount);
        return ctx.ui.notify(removed ? `Cancelled ${removed.id}.` : `No schedule ${amount}.`, removed ? "info" : "warning");
      }
      const firstAt = Date.now() + ms!;
      const id = await addSchedule(harness, prompt, firstAt, verb === "every" ? ms! : undefined);
      ctx.ui.notify(`Scheduled ${id} ${verb} ${amount}; first at ${when(firstAt)}.`, "info");
    },
  });
}
