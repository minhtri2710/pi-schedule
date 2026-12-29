import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT as C } from "@earendil-works/chord/context";
import { defineDoc, defineTask, type Harness, type TaskId } from "@earendil-works/pi-durable";
import { nextCronAt, parseCron } from "./cron.ts";

/**
 * How a schedule repeats and ends. `every`: an interval in milliseconds. `cron`: five cron fields read in the IANA zone
 * `tz`, which a cron schedule always has. Neither: it fires once. `maxIterations`: a repeating schedule ends after this
 * many deliveries. `cancelOn: "any"`: a one-shot that a message from the user, other than a scheduled prompt, cancels.
 */
type Timing = { every?: number; cron?: string; tz?: string; maxIterations?: number; cancelOn?: "any" };
/**
 * `by: "model"`: created through the schedule tool, so its prompt is the model's own text, never the user's.
 * `anchor`: the session's leaf when the schedule was created; its prompt is sent only on a branch that still has it.
 * `error`: why its next time could not be told; it has no timer any more, and stays listed until it is cancelled.
 */
export type Schedule = Timing & { id: string; taskId: number; prompt: string; nextAt: number; fires: number; due: boolean; dueAt?: number; by?: "model"; anchor?: string; error?: string };
/**
 * `sent`: the delivery taken last, with when it was taken. It stays after its prompt started, since the session file gets
 * the message only later; the next take replaces it, and the next open of the store settles it (`settleSent`).
 */
type ScheduleState = { schedules: Schedule[]; sent?: Schedule & { takenAt: number } } & Record<string, JsonValue>;
export const Schedules = defineDoc<ScheduleState>({ kind: "schedule.state", version: 1, scope: "session", initial: () => ({ schedules: [] }), checkpointWhen: (_value, _ops, info) => info.deltasSinceBase > 32 });

export const MIN_INTERVAL_MS = 60_000;
/** A model that is prompt-injected could otherwise register timers without end, each repeat costing a turn. */
export const MAX_SCHEDULES = 20;
const MAX_DELAY_MS = 366 * 24 * 60 * 60 * 1000;
export const MAX_PROMPT_CHARS = 8000;
/** The range a duration may have, as the tool and the command name it: derived from the limits, so the text cannot drift from them. */
export const DURATION_RANGE = `${MIN_INTERVAL_MS / 60_000}m to ${MAX_DELAY_MS / 86_400_000}d`;
/** What a delivered prompt starts with, with its iteration out of the cap when it has one; the message_start handler finds its own prompt by it. */
export const scheduledPrefix = (schedule: Pick<Schedule, "id" | "fires" | "maxIterations">) => `[scheduled ${schedule.id}${schedule.maxIterations ? ` ${schedule.fires}/${schedule.maxIterations}` : ""}] `;
/** Whether a message's text is a prompt some schedule delivered, rather than one the user wrote. */
export const isScheduledText = (text: string) => /^\[scheduled [0-9a-f]{8}(?: \d+\/\d+)?\] /.test(text);
/** Whether taking `schedule` with this many fires delivers it for the last time: a one-shot, or a repeating one at its cap. */
const isLast = (schedule: Schedule) => (!schedule.every && !schedule.cron) || (schedule.maxIterations !== undefined && schedule.fires >= schedule.maxIterations);
const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `30m`, `2h`, `1d`: milliseconds, or undefined outside one minute to a year. */
export function parseDuration(text: string): number | undefined {
  const match = text.trim().match(/^(\d+(?:\.\d+)?)([smhd])$/i);
  const ms = match ? Math.round(Number(match[1]) * UNITS[match[2].toLowerCase()]) : NaN;
  return Number.isFinite(ms) && ms >= MIN_INTERVAL_MS && ms <= MAX_DELAY_MS ? ms : undefined;
}

/** A create request as the tool and the command take it: exactly one of `in`, `every` and `cron`. */
export type ScheduleRequest = { in?: string; every?: string; cron?: string; tz?: string; maxIterations?: number; cancelOn?: "any" };

/** Validates a create request and resolves when it first fires after `now`; throws an Error that names what is wrong. */
export function planSchedule(request: ScheduleRequest, now: number): Timing & { firstAt: number } {
  if ([request.in, request.every, request.cron].filter((value) => value !== undefined).length !== 1) throw new Error("create requires exactly one of in, every or cron");
  if (request.tz !== undefined && request.cron === undefined) throw new Error("tz applies only to cron");
  if (request.cancelOn !== undefined && request.in === undefined) throw new Error("cancelOn applies only to in");
  if (request.maxIterations !== undefined) {
    if (request.in !== undefined) throw new Error("maxIterations applies only to every or cron");
    if (!Number.isSafeInteger(request.maxIterations) || request.maxIterations < 1) throw new Error("maxIterations must be a safe integer of at least 1");
  }
  const ends = { ...(request.maxIterations !== undefined ? { maxIterations: request.maxIterations } : {}), ...(request.cancelOn ? { cancelOn: request.cancelOn } : {}) };
  if (request.cron !== undefined) {
    const cron = parseCron(request.cron, request.tz), firstAt = nextCronAt(cron, now);
    if (firstAt === undefined) throw new Error(`cron ${cron.fields} matches no date`);
    return { firstAt, cron: cron.fields, tz: cron.tz, ...ends };
  }
  const duration = (request.in ?? request.every)!, ms = parseDuration(duration);
  if (!ms) throw new Error(`${duration} is not a duration from ${DURATION_RANGE}, such as 30m, 2h or 1d`);
  return { firstAt: now + ms, ...(request.every !== undefined ? { every: ms } : {}), ...ends };
}

/**
 * When a schedule whose due was just marked fires next, after `now` and after its current slot, so missed slots do not
 * pile up; undefined when that due is its last. Deliveries still to come are `fires` plus the one due: a due stays
 * until it is taken, and a put-back undoes the count of its take.
 */
function followingAt(schedule: Schedule, now: number): number | undefined {
  if (schedule.maxIterations !== undefined && schedule.fires + 1 >= schedule.maxIterations) return undefined;
  if (schedule.cron) return nextCronAt(parseCron(schedule.cron, schedule.tz), Math.max(now, schedule.nextAt));
  if (!schedule.every) return undefined;
  // At least one slot: a wake a millisecond early, or a clock that went back, must still move nextAt.
  return schedule.nextAt + Math.max(1, Math.ceil((now - schedule.nextAt + 1) / schedule.every)) * schedule.every;
}

/**
 * One schedule's timer: sleeps until `nextAt`, then marks the schedule due. The sleep is stored, so it survives a
 * restart; a time that passed while Pi was closed fires once at the next open. A repeating schedule moves `nextAt`
 * to the next slot after now, so missed slots do not pile up, and ends once the due it marked is its last.
 */
export const Timer = defineTask<{ id: string }, { phase: "sleep" } | { phase: "fire" }, null>({
  name: "schedule.timer",
  version: 1,
  initial: () => ({ phase: "sleep" }),
  phases: {
    sleep: async (task, runtime, context) => {
      const schedule = (await runtime.snapshot(Schedules, context))?.schedules.find((item) => item.id === task.input.id);
      if (!schedule) return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
      await runtime.sleepUntil(schedule.nextAt, { phase: "fire" }, context);
    },
    fire: async (task, runtime, context) => {
      await runtime.commit(async (tx) => {
        const state = await tx.doc(Schedules);
        const schedule = state.schedules.find((item) => item.id === task.input.id);
        if (!schedule) return { status: "terminal", outcome: { status: "completed", result: null } };
        // nextAt moves on at once, so the first time it was due is kept for the order of delivery.
        if (!schedule.due) schedule.dueAt = schedule.nextAt;
        schedule.due = true;
        let next: number | undefined;
        // A throw would fault the timer with the due unmarked: the prompt would never come, and the list would still promise it.
        try { next = followingAt(schedule, runtime.now()); } catch (error) { schedule.error = error instanceof Error ? error.message : String(error); }
        if (next === undefined) return { status: "terminal", outcome: { status: "completed", result: null } };
        schedule.nextAt = next;
        return { status: "sleeping", until: schedule.nextAt, checkpoint: { phase: "fire" } };
      }, context);
    },
  },
  abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

export async function addSchedule(harness: Harness, prompt: string, firstAt: number, options: Timing & { by?: "model"; anchor?: string | null } = {}) {
  const { every, cron, tz, maxIterations, cancelOn, by, anchor } = options;
  if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`Schedule prompt exceeds ${MAX_PROMPT_CHARS} characters`);
  const id = crypto.randomUUID().slice(0, 8);
  // Tasks live in a conversation; the root one holds every timer.
  const root = await harness.root(C);
  await harness.commit(async (tx) => {
    const state = await tx.doc(Schedules);
    if (state.schedules.length >= MAX_SCHEDULES) throw new Error(`At most ${MAX_SCHEDULES} schedules are allowed; cancel one first`);
    const taskId = await tx.createTask(Timer, { id }, { ownership: { kind: "conversation" }, conversationId: root.id, background: true });
    state.schedules.push({
      id,
      taskId,
      prompt,
      ...(every ? { every } : {}),
      ...(cron ? { cron, tz } : {}),
      ...(maxIterations !== undefined ? { maxIterations } : {}),
      ...(cancelOn ? { cancelOn } : {}),
      ...(by ? { by } : {}),
      ...(anchor ? { anchor } : {}),
      nextAt: firstAt,
      fires: 0,
      due: false
    });
  }, C);
  return id;
}

/**
 * `by: "model"`: only a schedule the model created may go, so the model cannot cancel what the user set; refused otherwise.
 * `inFlight`: the copy of a one-shot `takeDue` took whose prompt is not confirmed yet. It is no longer in the list, so it is
 * found, and judged by `by`, through this; the caller drops it so that `restoreDue` cannot bring it back.
 */
export async function removeSchedule(harness: Harness, id: string, by?: "model", inFlight?: Schedule) {
  const removed = await harness.commit(async (tx) => {
    const state = await tx.doc(Schedules);
    const schedule = state.schedules.find((item) => item.id === id) ?? (inFlight?.id === id ? inFlight : undefined);
    if (schedule && by && schedule.by !== by) throw new Error("Schedule " + id + " was set by the user; only they can cancel it with /schedule cancel");
    state.schedules = state.schedules.filter((item) => item.id !== id);
    if (state.sent?.id === id) delete state.sent;
    // Draft values do not outlive the commit.
    return schedule && { ...schedule };
  }, C);
  if (removed) await harness.abortTask(removed.taskId as TaskId, C);
  return removed;
}

/** Takes the oldest due schedule `ready` accepts and counts the fire; a schedule taken for the last time leaves the list. */
export async function takeDue(harness: Harness, ready: (schedule: Schedule) => boolean = () => true): Promise<Schedule | undefined> {
  return harness.commit(async (tx) => {
    const state = await tx.doc(Schedules);
    const schedule = state.schedules.filter((item) => item.due && ready(item)).sort((a, b) => (a.dueAt ?? a.nextAt) - (b.dueAt ?? b.nextAt))[0];
    if (!schedule) return undefined;
    const taken = { ...schedule };
    schedule.due = false;
    delete schedule.dueAt;
    schedule.fires += 1;
    taken.fires = schedule.fires;
    state.sent = { ...taken, takenAt: Date.now() };
    if (isLast(schedule)) state.schedules = state.schedules.filter((item) => item.id !== schedule.id);
    return taken;
  }, C);
}

/** After a crash: puts back the delivery taken last unless `delivered` finds its prompt in the session. */
export async function settleSent(harness: Harness, delivered: (sent: Schedule & { takenAt: number }) => boolean) {
  const sent = (await harness.snapshot(Schedules, C))?.sent;
  if (!sent) return;
  if (delivered(sent)) return harness.commit(async (tx) => { delete (await tx.doc(Schedules)).sent; }, C);
  const { takenAt: _takenAt, ...taken } = sent;
  await restoreDue(harness, taken);
}

/** Puts back a schedule `takeDue` took whose prompt was not sent, due again, as if it had not been taken. */
export async function restoreDue(harness: Harness, taken: Schedule) {
  await harness.commit(async (tx) => {
    const state = await tx.doc(Schedules), schedule = state.schedules.find((item) => item.id === taken.id);
    if (state.sent?.id === taken.id) delete state.sent;
    if (schedule) {
      schedule.due = true;
      if (taken.dueAt !== undefined) schedule.dueAt = taken.dueAt;
      else delete schedule.dueAt;
      schedule.fires = Math.max(0, schedule.fires - 1);
      // The next slot may have ended the timer while this take still counted towards the cap.
      if (!schedule.error && schedule.maxIterations === schedule.fires + 2) {
        const timer = await tx.task(schedule.taskId as TaskId);
        if (timer?.state.status === "terminal") {
          schedule.nextAt = followingAt(schedule, timer.endedAt ?? schedule.nextAt)!;
          schedule.taskId = await tx.createTask(Timer, { id: schedule.id }, { ownership: { kind: "conversation" }, conversationId: timer.conversationId, background: true });
        }
      }
    }
    // Only a last delivery leaves the list when taken; any other missing here was cancelled.
    else if (isLast(taken)) state.schedules.push({ ...taken, due: true, fires: Math.max(0, taken.fires - 1) });
  }, C);
}
