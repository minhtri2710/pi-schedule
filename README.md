# pi-schedule

Durable reminders and repeating prompts for a Pi session, built on `pi-durable`. Schedules survive restarts: each one is a durable task asleep in a SQLite store next to the session. A time that passes while Pi is closed fires once when the session opens again; a repeating schedule then moves to its next slot instead of firing every missed one.

The session store and lock come from [@minhtri2710/pi-durable-shared](https://www.npmjs.com/package/@minhtri2710/pi-durable-shared); for a local checkout run `npm install --no-save --install-links ../pi-durable-shared` after `npm install` (not `npm link`, see that README).

```sh
cd <path-to>/pi-schedule && npm install --legacy-peer-deps
pi install <path-to>/pi-schedule
```

- `/schedule in 30m <prompt>`: send `<prompt>` once, in 30 minutes.
- `/schedule every 2h <prompt>`: send it every two hours.
- `/schedule list`, `/schedule cancel <id>`.
- The `schedule` tool gives the model the same three actions: `create` with `in` or `every` (one of them) and a `prompt`, `list`, and `cancel` with an `id`. It has the same limits as the command (1m to 366d). A repeating schedule costs the model a turn each time it fires, so the tool's description asks it to use `every` sparingly; schedules show in the status bar and `/schedule cancel` stops any of them.

Durations run from 1m (60s) to 366d with units `s`, `m`, `h`, `d` (decimals such as `1.5h` are accepted). At most 20 schedules exist at once and a prompt is at most 8000 characters. A due prompt is sent once Pi is idle, so it never interrupts a run: a schedule made with `/schedule` goes in as a user message, one made by the model through the `schedule` tool as a custom `pi-schedule` message. Pi does not tell an extension when it refuses a send, so a prompt not seen starting within 15 seconds is put back and sending pauses until the next run ends. Schedules belong to the session: resume the session (`pi -c`, `/resume`) to keep them firing. One process may own a session's schedules at a time; a lock left by a process that has exited is reclaimed on the next open.
