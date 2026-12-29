/** One cron field: the name used in errors and the values it may hold. Day of week 7 is Sunday, as 0 is. */
const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;
const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
/** The furthest a matching date can lie from the last: 29 February with a skipped leap year, 2096 to 2104. */
const SEARCH_DAYS = 8 * 366 + 3;
/** No zone is more than 14 hours from UTC, so no instant of a wall-clock date lies earlier than its midnight less this. */
const MAX_OFFSET = 14 * HOUR;

/**
 * A parsed five-field cron expression and the IANA zone its fields are read in. `fields`: the five fields as given,
 * single-spaced, without a CRON_TZ prefix. `anyDay`: day of month and day of week both restricted, so a date matching
 * either matches, as in Vixie cron; otherwise a date must match both. `clock`: reads wall-clock time in `tz`.
 */
type Cron = { fields: string; tz: string; minutes: number[]; hours: number[]; days: Set<number>; months: Set<number>; weekdays: Set<number>; anyDay: boolean; clock: Intl.DateTimeFormat };

/** The IANA zone `tz` names, in its canonical spelling; throws for a name Intl does not know. */
function timeZone(tz: string): string {
  try {
    const zone = new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
    if (!/^[+-]/.test(zone)) return zone;
  } catch {}
  throw new Error(`${tz} is not an IANA time zone, such as Europe/Berlin`);
}

/** The wall-clock time `clock` reads at `instant`, to the second, as milliseconds of the same reading in UTC. */
function wall(instant: number, clock: Intl.DateTimeFormat) {
  const parts: Record<string, number> = {};
  let bc = false;
  for (const part of clock.formatToParts(instant)) {
    if (part.type === "era") bc = part.value === "BC";
    else if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  const year = bc ? 1 - parts.year : parts.year;
  if (year < 0 || year >= 100) return Date.UTC(year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const date = new Date(0);
  date.setUTCFullYear(year, parts.month - 1, parts.day);
  return date.setUTCHours(parts.hour, parts.minute, parts.second);
}
const offsetAt = (instant: number, clock: Intl.DateTimeFormat) => wall(instant, clock) - Math.floor(instant / 1000) * 1000;

function parseField(text: string, { name, min, max }: (typeof FIELDS)[number]): number[] {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match || (match[4] !== undefined && match[2] !== undefined && match[3] === undefined)) throw new Error(`cron ${name} "${part}" is not *, */n, a, a-b or a-b/n`);
    const low = match[1] ? min : Number(match[2]), high = match[1] ? max : Number(match[3] ?? match[2]), step = Number(match[4] ?? 1);
    if (low < min || high > max || low > high) throw new Error(`cron ${name} "${part}" is outside ${min}-${max}`);
    if (step < 1) throw new Error(`cron ${name} "${part}" has a step below 1`);
    for (let value = low; value <= high; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

/**
 * Parses a standard five-field cron expression (minute hour day-of-month month day-of-week) with `*`, `*\/n`, ranges,
 * stepped ranges and lists. The zone is a `CRON_TZ=<IANA>` prefix or `tz`, which must agree when both are given, and
 * the host's when neither is. Throws an Error that names what is wrong.
 */
export function parseCron(text: string, tz?: string): Cron {
  let rest = text.trim(), zone = tz === undefined ? undefined : timeZone(tz);
  const prefix = /^CRON_TZ=(\S+)\s+/.exec(rest);
  if (prefix) {
    const named = timeZone(prefix[1]);
    if (zone !== undefined && zone !== named) throw new Error(`CRON_TZ=${prefix[1]} and tz ${tz} disagree`);
    zone = named;
    rest = rest.slice(prefix[0].length);
  }
  const parts = rest.split(/\s+/).filter(Boolean);
  if (parts.length !== 5) throw new Error("A cron expression has five fields: minute hour day-of-month month day-of-week, e.g. 0 9 * * 1-5");
  const [minutes, hours, days, months, weekdays] = parts.map((part, index) => parseField(part, FIELDS[index]));
  zone ??= timeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  return {
    fields: parts.join(" "),
    tz: zone,
    clock: new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", era: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }),
    minutes,
    hours,
    days: new Set(days),
    months: new Set(months),
    weekdays: new Set(weekdays.map((day) => day % 7)),
    anyDay: parts[2] !== "*" && parts[4] !== "*",
  };
}

/**
 * The first instant after `after` whose wall-clock minute in the cron's zone matches, or undefined when none does
 * within eight years (a date that does not exist, such as 31 February). Each matching wall-clock minute fires once: a
 * time a DST change repeats fires at its first occurrence, and one it skips fires at the same distance after the jump.
 */
export function nextCronAt(cron: Cron, after: number): number | undefined {
  let best: number | undefined;
  let date = Math.floor(wall(after, cron.clock) / DAY) * DAY - 2 * DAY;
  for (let i = 0; i < SEARCH_DAYS; i++, date += DAY) {
    if (best !== undefined && date - MAX_OFFSET > best) break;
    const day = new Date(date);
    if (!cron.months.has(day.getUTCMonth() + 1)) continue;
    const dom = cron.days.has(day.getUTCDate()), dow = cron.weekdays.has(day.getUTCDay());
    if (cron.anyDay ? !dom && !dow : !dom || !dow) continue;
    // The offsets before and after this date: they differ only on a date with a DST change.
    const before = offsetAt(date - DAY, cron.clock), later = offsetAt(date + 2 * DAY, cron.clock);
    const low = Math.min(before, later), high = Math.max(before, later);
    for (const hour of cron.hours) for (const minute of cron.minutes) {
      const at = date + hour * HOUR + minute * MINUTE;
      // Its instant lies between the readings with either offset: skip the ones surely past, stop at the first surely later than the best.
      if (at - low <= after) continue;
      if (best !== undefined && at - high > best) break;
      let instant = at - before;
      if (before !== later) {
        const early = at - before, late = at - later;
        const valid = [early, late].filter((candidate) => wall(candidate, cron.clock) === at);
        // A repeated time takes its first occurrence; a skipped one, read with the offset before the change, lands after the jump.
        instant = valid.length ? Math.min(...valid) : early;
      }
      if (instant > after && (best === undefined || instant < best)) best = instant;
    }
  }
  return best;
}
