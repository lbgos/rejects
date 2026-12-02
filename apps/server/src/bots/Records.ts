/**
 * Structured lists a bot keeps per day, such as attendance from a kindergarten's chats. Rows are
 * append-only; a later row for the same subject and day replaces the earlier one in reads. Only
 * templates filled by code ever show them to anyone.
 */
import type { RecordKind, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { ChatLanguage } from "./language.ts";
import { looksSecret } from "./memory.ts";

export const RECORD_SUBJECT_CHARS = 80;
export const RECORD_NOTE_CHARS = 200;
const PAST_DAYS = 7;
const AHEAD_DAYS = 30;
const DAY_MS = 86_400_000;

export interface RecordInput {
  readonly list: "attendance";
  readonly day: string;
  readonly subject: string;
  readonly kind: RecordKind;
  readonly note: string;
  readonly chatId: number | null;
  readonly messageId: number | null;
}

export interface StoredRecord extends RecordInput {
  readonly id: number;
  readonly createdAt: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const shiftDay = (day: string, days: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS)).slice(
    0,
    10,
  );

/** Why a record is refused, or undefined. `today` is the day in the bot's zone. */
export function recordRefusal(input: RecordInput, today: string): string | undefined {
  const subject = input.subject.trim();
  if (!DAY.test(input.day) || Number.isNaN(Date.parse(`${input.day}T00:00:00.000Z`)))
    return "day must be YYYY-MM-DD";
  if (shiftDay(input.day, 0) !== input.day) return "day must be YYYY-MM-DD";
  if (input.day < shiftDay(today, -PAST_DAYS) || input.day > shiftDay(today, AHEAD_DAYS))
    return `day must be within ${PAST_DAYS} days back and ${AHEAD_DAYS} ahead`;
  if (subject === "" || subject.length > RECORD_SUBJECT_CHARS || /[\n\r]/u.test(subject))
    return `subject is one line of 1 to ${RECORD_SUBJECT_CHARS} characters`;
  if (input.note.length > RECORD_NOTE_CHARS)
    return `note is at most ${RECORD_NOTE_CHARS} characters`;
  if (looksSecret(`${subject} ${input.note}`)) return "looks like a secret";
  return undefined;
}

const subjectKey = (subject: string) => subject.trim().toLowerCase().replaceAll(/\s+/gu, " ");

/** The newest row per list, day and subject, ordered by day, then subject. */
export function latestRecords(rows: ReadonlyArray<StoredRecord>): ReadonlyArray<StoredRecord> {
  const latest = new Map<string, StoredRecord>();
  for (const row of rows.toSorted((a, b) => a.id - b.id))
    latest.set(`${row.list}\u0000${row.day}\u0000${subjectKey(row.subject)}`, row);
  return [...latest.values()].toSorted(
    (a, b) => a.day.localeCompare(b.day) || a.subject.localeCompare(b.subject),
  );
}

const DIGEST_WORDS: Record<ChatLanguage, Record<"absent" | "late", string>> = {
  en: { absent: "Absent today", late: "Late today" },
  uk: { absent: "Сьогодні відсутні", late: "Сьогодні запізнюються" },
  ru: { absent: "Сегодня отсутствуют", late: "Сегодня опаздывают" },
};

/** The morning line, or undefined when nobody is reported absent or late for `day`. */
export function digestText(
  records: ReadonlyArray<StoredRecord>,
  day: string,
  language: ChatLanguage,
): string | undefined {
  const today = latestRecords(records).filter((row) => row.day === day);
  const lines = (["absent", "late"] as const).flatMap((kind) => {
    const names = today.filter((row) => row.kind === kind).map((row) => row.subject.trim());
    return names.length === 0 ? [] : [`${DIGEST_WORDS[language][kind]}: ${names.join(", ")}`];
  });
  return lines.length === 0 ? undefined : lines.join("\n");
}

export class RecordsError extends Schema.TaggedError<RecordsError>()("RecordsError", {
  message: Schema.String,
}) {}

export class Records extends Context.Service<
  Records,
  {
    readonly add: (
      botThreadId: ThreadId,
      input: RecordInput,
      today: string,
      now: string,
    ) => Effect.Effect<StoredRecord, RecordsError>;
    /** The latest rows from `from` to `to`, both days included. */
    readonly list: (
      botThreadId: ThreadId,
      range: { readonly from: string; readonly to: string },
    ) => Effect.Effect<ReadonlyArray<StoredRecord>, RecordsError>;
  }
>()("t3/bots/Records") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const failed = Effect.mapError(
    () => new RecordsError({ message: "Could not read or save records." }),
  );
  return Records.of({
    add: Effect.fn("Records.add")(function* (botThreadId, input, today, now) {
      const refused = recordRefusal(input, today);
      if (refused !== undefined) return yield* new RecordsError({ message: refused });
      const subject = input.subject.trim();
      const note = input.note.trim();
      const rows = yield* sql<{ readonly id: number }>`
        INSERT INTO bot_records (bot_thread_id, list, day, subject, kind, note, chat_id, message_id,
          created_at)
        VALUES (${botThreadId}, ${input.list}, ${input.day}, ${subject}, ${input.kind}, ${note},
          ${input.chatId}, ${input.messageId}, ${now})
        RETURNING id
      `.pipe(failed);
      return { ...input, subject, note, id: rows[0]?.id ?? 0, createdAt: now };
    }),
    list: Effect.fn("Records.list")((botThreadId, range) =>
      sql<StoredRecord>`
        SELECT id, list, day, subject, kind, note, chat_id AS "chatId", message_id AS "messageId",
          created_at AS "createdAt"
        FROM bot_records
        WHERE bot_thread_id = ${botThreadId} AND day >= ${range.from} AND day <= ${range.to}
        ORDER BY id
      `.pipe(failed, Effect.map(latestRecords)),
    ),
  });
});

export const layer = Layer.effect(Records, make);
