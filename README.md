# pi-schedule

pi-schedule makes Pi remind itself. Set a prompt for later, or repeat it, and Pi receives it when the time comes, once it is free.

![Two schedules listed: one every two hours, one on weekday mornings, each with its next time](https://raw.githubusercontent.com/minhtri2710/pi-schedule/main/docs/images/list.png)

## What you can do with it

- **Send something later.** "In 30 minutes, check the deploy."
- **Repeat it.** Every two hours, or at set times such as weekday mornings.
- **Drop a reminder that no longer matters.** It can cancel itself if you write first.
- **Ask in plain words.** Pi can create, list and cancel its own schedules.
- **Keep them across restarts.** Schedules are saved with the session.

## Install

You need Pi 1.11 or newer, Node 22.18 or newer, and a model you are signed in to.

```sh
pi install https://github.com/minhtri2710/pi-schedule
```

To let the model reach the deferred `schedule` tool, turn on Pi's code mode (the `/schedule` command works without it, and Pi's `tool_search` can also find and activate the tool). Code mode lets the model call tools from short scripts, and it is off by default. Add this to `~/.pi/agent/settings.json`, or add `"+codemode"` to the list if you already have one:

```json
{ "defaultTools": ["+codemode"] }
```

Restart Pi.

## First schedule

```text
/schedule in 30m Check whether the tests still pass
```

The status bar shows how many schedules exist, when the next one is due, and how many are waiting on another branch.

## Commands

| Type | What it does |
| --- | --- |
| `/schedule in 30m <prompt>` | Once, after a delay |
| `/schedule every 2h <prompt>` | Repeat at an interval |
| `/schedule cron 0 9 * * 1-5 <prompt>` | Repeat at set times: here 9:00, Monday to Friday |
| `/schedule list` | Show them |
| `/schedule cancel <id>` | Remove one |

Add these before the prompt:

- `--max 5`: stop a repeating schedule after five times.
- `--cancel-on any`: with `in`, cancel it if you write anything first.

The five `cron` fields are minute, hour, day of month, month and day of week. They use your computer's time zone unless you add `--tz Europe/Berlin` or prefix the fields with `CRON_TZ=Europe/Berlin`.

## Good to know

- **Pi must be open.** A time that passed while it was closed fires once when you open the session again.
- **Schedules belong to one session.** Come back to it with `pi -c` or `/resume`.
- **Each delivery is a turn** and uses model quota. Give repeating schedules a `--max` when the work has an end.
- **Limits:** 20 schedules, delays from one minute to 366 days, prompts up to 8,000 characters.

The exact rules for timing, delivery and storage are in the [reference](docs/reference.md).
