import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_CONTEXT as C } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createRegistry, defineExtension, Harness } from "@earendil-works/pi-durable";
import { addSchedule, parseDuration, removeSchedule, restoreDue, Schedules, takeDue, Timer, type Schedule } from "./schedule.ts";
import { databasePath, openSessionStore } from "./session-store.ts";

type Open = { harness: Harness; release: () => Promise<void> };
const STATUS = "pi-schedule";
// A reload replaces this module but keeps the process, its lock, and the open harness; the next instance reuses them.
const OPEN_KEY = Symbol.for("pi-schedule.open");
const CLOSING_KEY = Symbol.for("pi-schedule.closing");
const opened = () => ((globalThis as Record<symbol, Map<string, Promise<Open>> | undefined>)[OPEN_KEY] ??= new Map());
const closing = () => ((globalThis as Record<symbol, Map<string, Promise<void>> | undefined>)[CLOSING_KEY] ??= new Map());

const when = (at: number) => new Date(at).toLocaleString();
const ScheduleSchema = Type.Object({
  action: Type.Union([Type.Literal("create"), Type.Literal("list"), Type.Literal("cancel")]),
  in: Type.Optional(Type.String({ description: "create: send the prompt once after this long, e.g. 30m, 2h, 1d (1m to 366d)" })),
  every: Type.Optional(Type.String({ description: "create: send the prompt repeatedly at this interval, e.g. 30m, 2h, 1d (1m to 366d)" })),
  prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 8000, description: "create: the message that is sent to you when it is due" })),
  id: Type.Optional(Type.String({ description: "cancel: the schedule id from create or list" })),
});
const describe = (item: Schedule) => `${item.id} · ${item.every ? `every ${item.every / 60_000}m` : "once"} · next ${when(item.nextAt)} · fired ${item.fires}${item.due ? " · due" : ""}\n  ${item.prompt.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")}`;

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
  let unconfirmed: { harness: Harness; due: Schedule } | undefined;
  // A run is active from agent_start until our agent_settled handler: Pi reports idle while earlier handlers of that event still await, and a prompt sent then is deferred, not started.
  let running = false;

  function storeKey(ctx: ExtensionContext) {
    return databasePath(ctx, "pi-schedule").path;
  }

  async function openStore(ctx: ExtensionContext): Promise<Open> {
    const store = await openSessionStore(ctx, "pi-schedule");
    let harness: Harness | undefined;
    try {
      const registry = createRegistry();
      registry.install(defineExtension({ name: "schedule", tasks: [Timer] }));
      harness = await Harness.open(store.storage, { models: createModels(), registry }, C);
      harness.resume();
      await harness.commit(async (tx) => { await tx.doc(Schedules); }, C);
      return { harness, release: store.releaseLock };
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
    const watch = (await current.harness.watchDoc(Schedules, C))!;
    if (gen !== generation) { await watch.stop().catch(() => {}); return current; }
    watch.start(async (call) => { if (gen === generation && call.kind === "value") { status(call.value.schedules); kick(); } });
    status(watch.value.schedules);
    const prevStop = stopWatch;
    stopWatch = () => watch.stop();
    await prevStop?.();
    return current;
  }

  function status(schedules: readonly Schedule[]) {
    const next = schedules.reduce<number | undefined>((min, item) => min === undefined || item.nextAt < min ? item.nextAt : min, undefined);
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
        if (gen !== generation) { if (due) await restoreDue(harness, due); return; }
        // One prompt per idle turn: the turn it starts settles and delivers the next.
        if (due) {
          // As a follow-up, so a turn that started meanwhile queues it instead of rejecting it.
          unconfirmed = { harness, due };
          // A model-created prompt is not the user's words: it goes in as a custom message, which pi-guards does not take for what the user asked.
          try {
            const text = `[scheduled ${due.id}] ${due.prompt}`;
            if (due.by === "model") pi.sendMessage({ customType: "pi-schedule", content: text, display: true }, { deliverAs: "followUp", triggerTurn: true });
            else pi.sendUserMessage(text, { deliverAs: "followUp" });
          }
          catch (error) { unconfirmed = undefined; paused = true; await restoreDue(harness, due); throw error; }
          return;
        }
        if (!rerun) return;
      }
    })().finally(() => { delivering = undefined; });
    return delivering;
  }
  const putBack = async () => { const lost = unconfirmed; unconfirmed = undefined; if (lost) await restoreDue(lost.harness, lost.due); };
  const report = (error: unknown) => ctxRef?.ui.setStatus(STATUS, error instanceof Error ? error.message : String(error));
  const kick = () => { deliver().catch(report); };

  function closeSession(prevOpen: Promise<Open>, prevKey: string, prevStop: (() => Promise<unknown>) | undefined, prevDelivering: () => Promise<void> | undefined): Promise<void> {
    const run = (async () => {
      const current = await prevOpen.catch(() => undefined);
      await prevStop?.().catch(() => {});
      await prevDelivering()?.catch(() => {});
      if (current && unconfirmed?.harness === current.harness) await putBack().catch(report);
      if (!current) return;
      const store = opened();
      if (await store.get(prevKey)?.catch(() => undefined) === current) store.delete(prevKey);
      try { await current.harness.close(C); } finally { await current.release(); }
    })();
    const tracked = run.finally(() => { if (closing().get(prevKey) === tracked) closing().delete(prevKey); });
    closing().set(prevKey, tracked);
    return tracked;
  }

  const ensure = (ctx: ExtensionContext) => {
    const key = storeKey(ctx);
    if (open && openKey !== key) {
      generation++;
      const prevOpen = open, prevKey = openKey!, prevStop = stopWatch, prevDelivering = delivering;
      stopWatch = undefined;
      open = undefined;
      openKey = undefined;
      paused = false;
      ctx.ui.setStatus(STATUS, undefined);
      const done = closeSession(prevOpen, prevKey, prevStop, () => prevDelivering).catch(() => {}).finally(() => { pendingCloses.delete(done); });
      pendingCloses.add(done);
    }
    if (!open) {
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
    const opening = ensure(ctx);
    const gen = generation;
    void opening.then(() => gen === generation ? deliver() : undefined).catch((error) => { if (gen === generation) ctx.ui.setStatus(STATUS, error instanceof Error ? error.message : String(error)); });
  });
  pi.on("message_start", (event) => {
    const { message } = event;
    if (!unconfirmed || (message.role !== "user" && message.role !== "custom")) return;
    const text = typeof message.content === "string" ? message.content : (message.content as { type: string; text?: string }[]).map((part) => part.type === "text" ? part.text ?? "" : "").join("");
    if (text.startsWith(`[scheduled ${unconfirmed.due.id}] `)) unconfirmed = undefined;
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
    try {
      if (prevOpen && event.reason === "reload") {
        // The store and its lock stay open for the next instance.
        const current = await prevOpen.catch(() => undefined);
        await stop?.().catch(() => {});
        await delivering?.catch(() => {});
        if (current && unconfirmed?.harness === current.harness) await putBack().catch(report);
      } else if (prevOpen) await closeSession(prevOpen, prevKey!, stop, () => delivering);
    } finally {
      if (pendingCloses.size) await Promise.allSettled([...pendingCloses]);
    }
  });

  pi.registerTool({
    name: "schedule",
    label: "Schedule",
    description: "Durable reminders for this session: create one that sends you a prompt once (in) or repeatedly (every) when it is due, list them, or cancel one. A due prompt arrives as a message once Pi is idle (at most 20 schedules at once), and each repeat costs a turn, so use every sparingly and cancel it when it is no longer needed. Schedules show in the status bar and the user can cancel them with /schedule.",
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
        const removed = await removeSchedule(harness, params.id);
        if (!removed) throw new Error(`No schedule ${params.id}`);
        return { ...text(`Cancelled ${removed.id}.`), details: { id: removed.id } };
      }
      if ((params.in === undefined) === (params.every === undefined)) throw new Error("create requires exactly one of in or every");
      if (!params.prompt?.trim()) throw new Error("create requires prompt");
      const duration = (params.in ?? params.every)!, ms = parseDuration(duration);
      if (!ms) throw new Error(`${duration} is not a duration from 1m to 366d, such as 30m, 2h or 1d`);
      const firstAt = Date.now() + ms;
      const id = await addSchedule(harness, params.prompt.trim(), firstAt, params.every === undefined ? undefined : ms, "model");
      return { ...text(`Scheduled ${id} ${params.every === undefined ? "in" : "every"} ${duration}; first at ${when(firstAt)}.`), details: { id, firstAt } };
    },
  });
  pi.registerCommand("schedule", {
    description: "Durable reminders: in <30m|2h|1d> <prompt>, every <dur> <prompt>, list, cancel <id>",
    handler: async (args, ctx) => {
      ctxRef = ctx;
      const { harness } = await ensure(ctx);
      const [verb = "list", amount = "", ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const prompt = rest.join(" ").trim();
      if (verb === "list") {
        const schedules = (await harness.snapshot(Schedules, C))?.schedules ?? [];
        return ctx.ui.notify(schedules.length ? schedules.map(describe).join("\n") : "No schedules.", "info");
      }
      if (verb === "cancel") {
        const removed = await removeSchedule(harness, amount);
        return ctx.ui.notify(removed ? `Cancelled ${removed.id}.` : `No schedule ${amount}.`, removed ? "info" : "warning");
      }
      const ms = parseDuration(amount);
      if ((verb !== "in" && verb !== "every") || !ms || !prompt) return ctx.ui.notify("Usage: /schedule in|every <1m..366d, e.g. 30m, 2h, 1d> <prompt> · /schedule list · /schedule cancel <id>", "warning");
      const firstAt = Date.now() + ms;
      const id = await addSchedule(harness, prompt, firstAt, verb === "every" ? ms : undefined);
      ctx.ui.notify(`Scheduled ${id} ${verb} ${amount}; first at ${when(firstAt)}.`, "info");
    },
  });
}
