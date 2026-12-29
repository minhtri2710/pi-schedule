# pi-schedule reference

For people who already use pi-schedule and want the details. New here? Start with the [README](../README.md).

## Commands

- `/schedule in 30m [--cancel-on any] <prompt>`: send `<prompt>` once, in 30 minutes. With `--cancel-on any`, a message the user writes before then cancels it; a prompt a schedule delivered does not count.
- `/schedule every 2h [--max <n>] <prompt>`: send it every two hours; `--max <n>` ends it after `n` deliveries.
- `/schedule cron [CRON_TZ=<zone>] <min> <hour> <dom> <month> <dow> [--tz <zone>] [--max <n>] <prompt>`: send it at the times of a five-field cron expression, such as `/schedule cron 0 9 * * 1-5 standup notes`.
- `/schedule` or `/schedule list` to list schedules; `/schedule cancel <id>` to cancel one.

## The schedule tool

The `schedule` tool gives the model the same three actions: `create` with exactly one of `in`, `every` or `cron` and a `prompt` (plus `tz` with `cron`, `maxIterations` with `every` or `cron`, `cancelOn: "any"` with `in`), `list`, and `cancel` with an `id`. It has the same limits as the command. The model can cancel only schedules it created; the user can cancel any schedule.

A repeating schedule costs the model a turn each time it fires, so the tool's description asks it to use `every` and `cron` sparingly and to give them `maxIterations` when the work has an end; schedules show in the status bar and `/schedule cancel` stops any of them.

## Cron expressions

A cron expression has five fields, minute (0-59), hour (0-23), day of month (1-31), month (1-12) and day of week (0-7, where 0 and 7 are Sunday), each `*`, `*/n`, `a`, `a-b`, `a-b/n` or a comma list of these; names such as `MON` are not accepted. When both day fields are restricted, a date matching either fires, as in Vixie cron.

The fields are read in an IANA time zone: a `CRON_TZ=<zone>` prefix or `tz` (both must name the same zone when both are given), else the host's zone, which is stored with the schedule so it keeps firing in that zone. A wall-clock time that a DST change repeats fires once, at its first occurrence; one that DST skips fires the same distance after the jump.

An expression that matches no date within eight years (`0 0 31 2 *`) is refused.

If the next time of a stored schedule cannot be told, for example because the system no longer knows its zone, what is due is still sent, then the schedule stops. You are told once, and `/schedule list` shows the reason until you cancel it.

## Counting and cancelling

`maxIterations` (`--max`) must be a positive safe integer (up to 9,007,199,254,740,991) and counts deliveries, so `[scheduled <id> 2/5]` starts the second of five; the schedule leaves the list after its last one. A send that Pi refuses does not count, even if the next slot passes before Pi retries. `cancelOn: "any"` (`--cancel-on any`) is for a one-shot reminder that is moot once the user writes: any user message other than a delivered schedule prompt cancels every such reminder of the session, except one already due and waiting for its branch.

## Branches

A schedule belongs to the place in the conversation where it was set. Its prompt is sent only while the session is on a branch that still has that point, so after `/tree` to another branch a due prompt waits. You are told once, naming the schedule, and the status bar counts the waiting ones. Return with `/tree` and it is sent, which may start a turn by itself. A repeating schedule leaves one waiting prompt however many times it fell due. If two branches both have the point, whichever you are on first gets the prompt, once. A compaction changes nothing, and a schedule set before the first message is sent on any branch.

`/schedule list`, `cancel` and the tool work from every branch; listing does not count as a delivery.

## Delivery, limits and storage

Durations run from 1m (60s) to 366d with units `s`, `m`, `h`, `d` (decimals such as `1.5h` are accepted). At most 20 schedules exist at once and a prompt is at most 8000 characters.

A due prompt waits for Pi to be idle, including when you run `/compact`. It never interrupts a run: a schedule made with `/schedule` goes in as a user message, one made by the model through the `schedule` tool as a custom `pi-schedule` message. Pi does not tell an extension when it refuses a send. So every 15 seconds pi-schedule checks a prompt not yet seen starting: if Pi is idle, the prompt is put back and sending pauses until the next run ends. If Pi is working (a turn, a compaction) or holds queued messages, as after an abort or a compaction in the middle of a turn, the prompt is left alone, since it may still be queued; a queued one starts with the next run. A put-back prompt that then starts usually counts as that delivery. It can still be sent twice if another run ends before it starts, or if you `/reload` while it is still in Pi's queue.

If Pi crashes after sending a prompt but before the session file has it, the prompt is sent again when you reopen the session. One that is already in the session is not.

Schedules belong to the session: resume the session (`pi -c`, `/resume`) to keep them firing. One process may own a session's schedules at a time; a lock left by a process that has exited is reclaimed on the next open.

A `/reload` keeps the store and its lock open for the reloaded instance; when no instance takes them over within a minute (the reload disabled pi-schedule), they are closed.

Schedules are kept in `pi-schedule-<hash>.sqlite` in the session directory. Sessions without a directory keep schedules in memory only.

## Working on pi-schedule

Run `npm install --legacy-peer-deps`, then `npm run typecheck` and `npm test`. To try a local copy of the shared package, run `npm install --no-save --install-links ../pi-durable-shared` afterwards (not `npm link`).
