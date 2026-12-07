import { MIN_SCHEDULED_TASK_INTERVAL_MS, type ScheduledTaskSchedule } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const MINUTE_MS = 60_000;

function parseTimeOfDay(value: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/** The user's zone when it is a valid IANA name, else the host's. */
export function scheduleTimeZone(zoneId: string | undefined): DateTime.TimeZone {
  const named = zoneId === undefined ? Option.none() : DateTime.zoneMakeNamed(zoneId);
  return Option.getOrElse(named, DateTime.zoneMakeLocal);
}

/**
 * Fixed times are wall-clock times in `timeZone`, whatever zone `from` or the host is in. An
 * occurrence after `expiresAt` is no occurrence.
 */
export function nextScheduledRunAt(
  schedule: ScheduledTaskSchedule,
  from: DateTime.DateTime,
  timeZone: DateTime.TimeZone,
  expiresAt?: string | null,
): DateTime.DateTime | null {
  const next = nextOccurrence(schedule, from, timeZone);
  const end = expiresAt == null ? Option.none() : DateTime.make(expiresAt);
  return next !== null &&
    Option.isSome(end) &&
    DateTime.toEpochMillis(next) > DateTime.toEpochMillis(end.value)
    ? null
    : next;
}

function nextOccurrence(
  schedule: ScheduledTaskSchedule,
  from: DateTime.DateTime,
  timeZone: DateTime.TimeZone,
): DateTime.DateTime | null {
  if (schedule.type === "webhook") return null;
  if (schedule.type === "once") {
    const runAt = DateTime.make(schedule.runAt);
    return Option.isSome(runAt) &&
      DateTime.toEpochMillis(runAt.value) > DateTime.toEpochMillis(from)
      ? runAt.value
      : null;
  }
  if (schedule.type === "interval") {
    // Intervals advance elapsed time, including across daylight-saving changes.
    return DateTime.addDuration(from, Math.max(schedule.everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS));
  }

  const time = parseTimeOfDay(schedule.timeOfDay);
  if (time === null) return null;
  const weekdays =
    schedule.weekdays && schedule.weekdays.length > 0 ? new Set(schedule.weekdays) : null;
  const local = DateTime.setZone(from, timeZone);
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = DateTime.setParts(DateTime.add(local, { days: offset }), {
      hour: time.hour,
      minute: time.minute,
      second: 0,
      millisecond: 0,
    });
    if (DateTime.toEpochMillis(candidate) <= DateTime.toEpochMillis(from)) continue;
    if (weekdays !== null && !weekdays.has(DateTime.toParts(candidate).weekDay)) continue;
    return candidate;
  }
  return null;
}

function weekdayKey(weekdays: ReadonlyArray<number> | undefined): string {
  const unique = [...new Set(weekdays ?? [])].toSorted((x, y) => x - y);
  if (unique.length === 0 || unique.length === 7) return "daily";
  return unique.join(",");
}

export function isSameSchedule(a: ScheduledTaskSchedule, b: ScheduledTaskSchedule): boolean {
  if (a.type === "interval") {
    return b.type === "interval" && a.everyMs === b.everyMs;
  }
  if (a.type === "webhook") return b.type === "webhook";
  if (a.type === "once") return b.type === "once" && Date.parse(a.runAt) === Date.parse(b.runAt);
  if (b.type !== "fixed_time") return false;
  // Compare parsed times so padded-hour edits do not reschedule pending runs.
  const aTime = parseTimeOfDay(a.timeOfDay);
  const bTime = parseTimeOfDay(b.timeOfDay);
  return (
    aTime !== null &&
    bTime !== null &&
    aTime.hour === bTime.hour &&
    aTime.minute === bTime.minute &&
    weekdayKey(a.weekdays) === weekdayKey(b.weekdays)
  );
}

const MISSED_FIXED_TIME_GRACE_MS = 10 * MINUTE_MS;

/** A bare date ends with that day in `timeZone`; an instant is kept as it is, in UTC. */
export function scheduleEndAt(expires: string, timeZone: DateTime.TimeZone): string {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expires);
  const end = date
    ? DateTime.makeZonedUnsafe(
        {
          year: Number(date[1]),
          month: Number(date[2]),
          day: Number(date[3]),
          hour: 23,
          minute: 59,
          second: 59,
          millisecond: 999,
        },
        { timeZone, adjustForTimeZone: true },
      )
    : DateTime.makeUnsafe(expires);
  return DateTime.formatIso(DateTime.toUtc(end));
}

/** Whether the task's end has passed at `now`. */
export function hasExpired(expiresAt: string | null | undefined, now: DateTime.DateTime): boolean {
  const end = expiresAt == null ? Option.none() : DateTime.make(expiresAt);
  return Option.isSome(end) && DateTime.toEpochMillis(now) > DateTime.toEpochMillis(end.value);
}

export function isMissedFixedTimeRun(
  schedule: ScheduledTaskSchedule,
  dueAt: DateTime.DateTime,
  now: DateTime.DateTime,
): boolean {
  if (schedule.type !== "fixed_time") return false;
  return DateTime.toEpochMillis(now) - DateTime.toEpochMillis(dueAt) > MISSED_FIXED_TIME_GRACE_MS;
}
