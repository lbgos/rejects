import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  hasExpired,
  isMissedFixedTimeRun,
  isSameSchedule,
  nextScheduledRunAt,
  scheduleEndAt,
} from "./Schedule.ts";

const kyiv = DateTime.zoneMakeNamedUnsafe("Europe/Kyiv");

describe("scheduled task schedule calculation", () => {
  it("runs one-time reminders only at their timezone-qualified instant", () => {
    const schedule = { type: "once", runAt: "2026-10-28T18:00:00+02:00" } as const;
    const due = DateTime.makeUnsafe("2026-10-28T16:00:00Z");
    expect(
      DateTime.toEpochMillis(
        nextScheduledRunAt(schedule, DateTime.subtract(due, { seconds: 1 }), kyiv)!,
      ),
    ).toBe(DateTime.toEpochMillis(due));
    expect(nextScheduledRunAt(schedule, due, kyiv)).toBeNull();
    expect(nextScheduledRunAt(schedule, DateTime.add(due, { days: 1 }), kyiv)).toBeNull();
    expect(isSameSchedule(schedule, { type: "once", runAt: "2026-10-28T16:00:00Z" })).toBe(true);
    expect(isSameSchedule(schedule, { type: "fixed_time", timeOfDay: "18:00" })).toBe(false);
    expect(isMissedFixedTimeRun(schedule, due, DateTime.add(due, { days: 1 }))).toBe(false);
  });
  it("skips to the next matching fixed-time weekday", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      DateTime.makeZonedUnsafe(
        {
          year: 2026,
          month: 7,
          day: 3,
          hour: 10,
          minute: 0,
          second: 0,
          millisecond: 0,
        },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
      DateTime.zoneMakeNamedUnsafe("America/Los_Angeles"),
    );
    const parts = next ? DateTime.toParts(next) : null;
    expect(parts?.weekDay).toBe(1);
    expect(parts?.hour).toBe(9);
    expect(parts?.minute).toBe(0);
  });

  it("keeps fixed times in the given zone when the clock and host are UTC", () => {
    // Tuesday 10:15 Kyiv ran at 08:15:04Z; the next run is a week later, not 10:15Z that day.
    const schedule = { type: "fixed_time", timeOfDay: "10:15", weekdays: [2] } as const;
    const ran = DateTime.makeUnsafe("2026-11-17T08:15:04Z");
    expect(DateTime.formatIso(nextScheduledRunAt(schedule, ran, kyiv)!)).toBe(
      "2026-11-24T08:15:00.000Z",
    );
    const daily = { type: "fixed_time", timeOfDay: "08:30" } as const;
    expect(
      DateTime.formatIso(
        nextScheduledRunAt(daily, DateTime.makeUnsafe("2026-11-18T06:30:04Z"), kyiv)!,
      ),
    ).toBe("2026-11-19T06:30:00.000Z");
  });

  it.each([
    [
      "a fixed time before the end",
      { type: "fixed_time", timeOfDay: "10:00" },
      "2026-11-30T09:00:00Z",
      "2026-11-30T08:00:00.000Z",
    ],
    [
      "a fixed time at the end",
      { type: "fixed_time", timeOfDay: "10:00" },
      "2026-11-30T08:00:00Z",
      "2026-11-30T08:00:00.000Z",
    ],
    [
      "a fixed time after the end",
      { type: "fixed_time", timeOfDay: "10:00" },
      "2026-11-30T07:30:00Z",
      null,
    ],
    [
      "an interval after the end",
      { type: "interval", everyMs: 3_600_000 },
      "2026-11-30T07:30:00Z",
      null,
    ],
    [
      "a one-time run after the end",
      { type: "once", runAt: "2026-12-01T00:00:00Z" },
      "2026-11-30T12:00:00Z",
      null,
    ],
    ["no end", { type: "interval", everyMs: 3_600_000 }, null, "2026-11-30T08:00:00.000Z"],
  ] as const)("ends at the task's end: %s", (_name, schedule, expiresAt, expected) => {
    const next = nextScheduledRunAt(
      schedule,
      DateTime.makeUnsafe("2026-11-30T07:00:00Z"),
      kyiv,
      expiresAt,
    );
    expect(next === null ? null : DateTime.formatIso(next)).toBe(expected);
  });

  it("a bare end date lasts through that day in the user's zone", () => {
    expect(scheduleEndAt("2026-12-24", kyiv)).toBe("2026-12-24T21:59:59.999Z");
    expect(scheduleEndAt("2026-12-24T18:00:00+02:00", kyiv)).toBe("2026-12-24T16:00:00.000Z");
  });

  it("an end has passed only after its instant", () => {
    const end = "2026-11-30T12:00:00Z";
    expect(hasExpired(end, DateTime.makeUnsafe("2026-11-30T12:00:00Z"))).toBe(false);
    expect(hasExpired(end, DateTime.makeUnsafe("2026-11-30T12:00:01Z"))).toBe(true);
    expect(hasExpired(null, DateTime.makeUnsafe("2030-01-01T00:00:00Z"))).toBe(false);
  });

  it("compares schedules structurally", () => {
    expect(
      isSameSchedule(
        { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
        { type: "once", runAt: "2026-11-01T08:00:00.000Z" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 60_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 30_000 }),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [5, 1] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 5, 5] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [] },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:30" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000 },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(false);
  });
});
