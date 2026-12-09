import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT as C } from "@earendil-works/chord/context";
import { defineDoc, defineTask, type Harness, type TaskId } from "@earendil-works/pi-durable";

/** `by: "model"`: created through the schedule tool, so its prompt is the model's own text, never the user's. */
export type Schedule = { id: string; taskId: number; prompt: string; every?: number; nextAt: number; fires: number; due: boolean; dueAt?: number; by?: "model" };
export type ScheduleState = { schedules: Schedule[] } & Record<string, JsonValue>;
export const Schedules = defineDoc<ScheduleState>({ kind: "schedule.state", version: 1, scope: "session", initial: () => ({ schedules: [] }), checkpointWhen: (_value, _ops, info) => info.deltasSinceBase > 32 });

export const MIN_INTERVAL_MS = 60_000;
/** A model that is prompt-injected could otherwise register timers without end, each repeat costing a turn. */
export const MAX_SCHEDULES = 20;
export const MAX_DELAY_MS = 366 * 24 * 60 * 60 * 1000;
export const MAX_PROMPT_CHARS = 8000;
/** The range a duration may have, as the tool and the command name it: derived from the limits, so the text cannot drift from them. */
export const DURATION_RANGE = `${MIN_INTERVAL_MS / 60_000}m to ${MAX_DELAY_MS / 86_400_000}d`;
/** What a delivered prompt starts with; the message_start handler finds its own prompt by it. */
export const scheduledPrefix = (id: string) => `[scheduled ${id}] `;
const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `30m`, `2h`, `1d`: milliseconds, or undefined outside one minute to a year. */
export function parseDuration(text: string): number | undefined {
  const match = text.trim().match(/^(\d+(?:\.\d+)?)([smhd])$/i);
  const ms = match ? Math.round(Number(match[1]) * UNITS[match[2].toLowerCase()]) : NaN;
  return Number.isFinite(ms) && ms >= MIN_INTERVAL_MS && ms <= MAX_DELAY_MS ? ms : undefined;
}

/**
 * One schedule's timer: sleeps until `nextAt`, then marks the schedule due. The sleep is stored, so it survives a
 * restart; a time that passed while Pi was closed fires once at the next open. A repeating schedule moves `nextAt`
 * to the next slot after now, so missed slots do not pile up.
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
        if (!schedule.every) return { status: "terminal", outcome: { status: "completed", result: null } };
        const now = runtime.now();
        // At least one slot: a wake a millisecond early, or a clock that went back, must still move nextAt.
        schedule.nextAt += Math.max(1, Math.ceil((now - schedule.nextAt + 1) / schedule.every)) * schedule.every;
        return { status: "sleeping", until: schedule.nextAt, checkpoint: { phase: "fire" } };
      }, context);
    },
  },
  abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

export async function addSchedule(harness: Harness, prompt: string, firstAt: number, every?: number, by?: "model") {
  if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`Schedule prompt exceeds ${MAX_PROMPT_CHARS} characters`);
  const id = crypto.randomUUID().slice(0, 8);
  // Tasks live in a conversation; the root one holds every timer.
  const root = await harness.root(C);
  await harness.commit(async (tx) => {
    const state = await tx.doc(Schedules);
    if (state.schedules.length >= MAX_SCHEDULES) throw new Error(`At most ${MAX_SCHEDULES} schedules are allowed; cancel one first`);
    const taskId = await tx.createTask(Timer, { id }, { ownership: { kind: "conversation" }, conversationId: root.id, background: true });
    state.schedules.push({ id, taskId, prompt, ...(every ? { every } : {}), ...(by ? { by } : {}), nextAt: firstAt, fires: 0, due: false });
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
    // Draft values do not outlive the commit.
    return schedule && { ...schedule };
  }, C);
  if (removed) await harness.abortTask(removed.taskId as TaskId, C);
  return removed;
}

/** Takes the oldest due schedule and counts the fire; one-shot schedules leave the list. */
export async function takeDue(harness: Harness): Promise<Schedule | undefined> {
  return harness.commit(async (tx) => {
    const state = await tx.doc(Schedules);
    const schedule = state.schedules.filter((item) => item.due).sort((a, b) => (a.dueAt ?? a.nextAt) - (b.dueAt ?? b.nextAt))[0];
    if (!schedule) return undefined;
    const taken = { ...schedule };
    schedule.due = false;
    delete schedule.dueAt;
    schedule.fires += 1;
    taken.fires = schedule.fires;
    if (!schedule.every) state.schedules = state.schedules.filter((item) => item.id !== schedule.id);
    return taken;
  }, C);
}

/** Puts back a schedule `takeDue` took whose prompt was not sent, due again, as if it had not been taken. */
export async function restoreDue(harness: Harness, taken: Schedule) {
  await harness.commit(async (tx) => {
    const state = await tx.doc(Schedules), schedule = state.schedules.find((item) => item.id === taken.id);
    if (schedule) {
      schedule.due = true;
      if (taken.dueAt !== undefined) schedule.dueAt = taken.dueAt;
      else delete schedule.dueAt;
      schedule.fires = Math.max(0, schedule.fires - 1);
    }
    // Only a one-shot leaves the list when taken; a repeating one missing here was cancelled.
    else if (!taken.every) state.schedules.push({ ...taken, due: true, fires: Math.max(0, taken.fires - 1) });
  }, C);
}
