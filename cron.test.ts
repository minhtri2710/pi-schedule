import assert from "node:assert/strict";
import test from "node:test";
import { nextCronAt, parseCron } from "./cron.ts";

const next = (expression: string, tz: string | undefined, after: string) => {
  const at = nextCronAt(parseCron(expression, tz), Date.parse(after));
  return at === undefined ? undefined : new Date(at).toISOString();
};

test("fields accept *, */n, values, ranges, stepped ranges and lists, and name the field they reject", () => {
  const cron = parseCron("*/20 9-17/4 1,15 * 1-5", "UTC");
  assert.deepEqual([cron.minutes, cron.hours, [...cron.days], cron.months.size, [...cron.weekdays]], [[0, 20, 40], [9, 13, 17], [1, 15], 12, [1, 2, 3, 4, 5]]);
  assert.deepEqual([...parseCron("0 0 * * 7", "UTC").weekdays], [0], "7 is Sunday");
  assert.equal(parseCron("  0   9 * *   1  ", "UTC").fields, "0 9 * * 1");
  for (const [bad, message] of [
    ["0 9 * *", /five fields/],
    ["0 9 * * * *", /five fields/],
    ["60 * * * *", /minute "60" is outside 0-59/],
    ["* 24 * * *", /hour/],
    ["* * 0 * *", /day of month/],
    ["* * * 13 *", /month/],
    ["* * * * 8", /day of week/],
    ["5-1 * * * *", /outside/],
    ["*/0 * * * *", /step below 1/],
    ["5/2 * * * *", /minute "5\/2"/],
    ["MON * * * *", /minute/],
    ["1,,2 * * * *", /minute/],
  ] as const) assert.throws(() => parseCron(bad, "UTC"), message, bad);
});

test("the zone comes from CRON_TZ or tz, is checked by Intl, and both must agree", () => {
  assert.equal(parseCron("CRON_TZ=Asia/Tokyo 0 9 * * *").tz, "Asia/Tokyo");
  assert.equal(parseCron("0 9 * * *", "Asia/Tokyo").tz, "Asia/Tokyo");
  assert.equal(parseCron("CRON_TZ=Asia/Tokyo 0 9 * * *", "Asia/Tokyo").fields, "0 9 * * *");
  assert.equal(parseCron("0 9 * * *").tz, parseCron("0 9 * * *", Intl.DateTimeFormat().resolvedOptions().timeZone).tz, "the host's zone by default");
  assert.throws(() => parseCron("0 9 * * *", "Mars/Olympus"), /Mars\/Olympus is not an IANA time zone/);
  assert.throws(() => parseCron("CRON_TZ=Nowhere 0 9 * * *"), /Nowhere is not an IANA time zone/);
  assert.throws(() => parseCron("CRON_TZ=Asia/Tokyo 0 9 * * *", "Europe/Berlin"), /disagree/);
});

test("cron refuses a numeric offset in place of an IANA time zone", () => {
  assert.throws(() => parseCron("0 9 * * *", "+01:00"), /not an IANA time zone/);
});

test("the next fire is the first matching wall-clock minute strictly after the given instant", () => {
  assert.equal(next("*/15 * * * *", "UTC", "2026-01-01T00:07:30Z"), "2026-01-01T00:15:00.000Z");
  assert.equal(next("*/15 * * * *", "UTC", "2026-01-01T00:15:00Z"), "2026-01-01T00:30:00.000Z", "not the instant itself");
  assert.equal(next("59 23 31 12 *", "UTC", "2026-12-31T23:59:00Z"), "2027-12-31T23:59:00.000Z");
  // 2026-12-11 is a Friday; 09:00 in Tokyo is 00:00 UTC, so Friday's has passed and Monday's is next.
  assert.equal(next("0 9 * * 1-5", "Asia/Tokyo", "2026-12-11T01:00:00Z"), "2026-12-14T00:00:00.000Z");
  assert.equal(next("CRON_TZ=Europe/Berlin 0 0 * * 0", undefined, "2026-12-11T00:00:00Z"), "2026-12-12T23:00:00.000Z");
  assert.equal(next("0 0 29 2 *", "UTC", "2026-01-01T00:00:00Z"), "2028-02-29T00:00:00.000Z");
  assert.equal(next("0 0 31 2 *", "UTC", "2026-01-01T00:00:00Z"), undefined, "a date that never exists");
});

test("cron crosses from year 99 to 100 without skipping wall-clock minutes", () => {
  assert.equal(next("* * * * *", "UTC", "0099-12-31T23:59:59Z"), "0100-01-01T00:00:00.000Z");
});

test("restricted day of month and day of week match either, as in Vixie cron; a * in one leaves only the other", () => {
  // 2026-12-11 is a Friday and the 13th a Sunday: "the 13th or a Friday" matches both days.
  assert.equal(next("0 0 13 * 5", "UTC", "2026-12-10T12:00:00Z"), "2026-12-11T00:00:00.000Z");
  assert.equal(next("0 0 13 * 5", "UTC", "2026-12-11T00:00:00Z"), "2026-12-13T00:00:00.000Z");
  assert.equal(next("0 0 * * 5", "UTC", "2026-12-11T00:00:00Z"), "2026-12-18T00:00:00.000Z");
  assert.equal(next("0 0 13 * *", "UTC", "2026-12-11T00:00:00Z"), "2026-12-13T00:00:00.000Z");
  // A stepped wildcard restricts its field: "odd days or Mondays" fires on Sunday the 13th, then Monday the 14th.
  assert.equal(parseCron("0 9 */2 * 1", "UTC").anyDay, true);
  assert.equal(next("0 9 */2 * 1", "UTC", "2026-12-11T10:00:00Z"), "2026-12-13T09:00:00.000Z");
  assert.equal(next("0 9 */2 * 1", "UTC", "2026-12-13T09:00:00Z"), "2026-12-14T09:00:00.000Z");
});

test("across DST, a skipped time fires after the jump and a repeated time fires once, at its first occurrence", () => {
  // New York springs forward at 02:00 on 2026-03-08: 02:30 does not exist and is read as 03:30 EDT.
  assert.equal(next("30 2 * * *", "America/New_York", "2026-03-08T05:00:00Z"), "2026-03-08T07:30:00.000Z");
  assert.equal(next("30 2 * * *", "America/New_York", "2026-03-08T07:30:00Z"), "2026-03-09T06:30:00.000Z");
  // It falls back at 02:00 on 2026-11-01: 01:30 happens at 05:30Z (EDT) and 06:30Z (EST); only the first fires.
  assert.equal(next("30 1 * * *", "America/New_York", "2026-11-01T04:00:00Z"), "2026-11-01T05:30:00.000Z");
  assert.equal(next("30 1 * * *", "America/New_York", "2026-11-01T05:30:00Z"), "2026-11-02T06:30:00.000Z");
  // Every minute through the gap: 01:59 EST is followed by 03:00 EDT, one minute later.
  assert.equal(next("* * * * *", "America/New_York", "2026-03-08T06:59:00Z"), "2026-03-08T07:00:00.000Z");
  // A zone east of UTC with a half-hour offset.
  assert.equal(next("0 0 * * *", "Asia/Kolkata", "2026-06-01T00:00:00Z"), "2026-06-01T18:30:00.000Z");
});
