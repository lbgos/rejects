import { describe, expect, it } from "@effect/vitest";
import {
  digestText,
  latestRecords,
  type RecordInput,
  recordRefusal,
  type StoredRecord,
} from "./Records.ts";

const TODAY = "2026-12-03";
const input = (fields: Partial<RecordInput>): RecordInput => ({
  list: "attendance",
  day: TODAY,
  subject: "Марічка К.",
  kind: "absent",
  note: "",
  chatId: -100,
  messageId: 1,
  ...fields,
});
const stored = (id: number, fields: Partial<RecordInput>): StoredRecord => ({
  ...input(fields),
  id,
  createdAt: "2026-12-03T07:00:00.000Z",
});

describe("recordRefusal", () => {
  it.each([
    { name: "a plain absence", fields: {}, refused: undefined },
    { name: "a day that does not exist", fields: { day: "2026-02-30" }, refused: /YYYY-MM-DD/ },
    { name: "a day in words", fields: { day: "tomorrow" }, refused: /YYYY-MM-DD/ },
    { name: "a week back", fields: { day: "2026-11-26" }, refused: undefined },
    { name: "eight days back", fields: { day: "2026-11-25" }, refused: /within/ },
    { name: "30 days ahead", fields: { day: "2027-01-02" }, refused: undefined },
    { name: "31 days ahead", fields: { day: "2027-01-03" }, refused: /within/ },
    { name: "an empty subject", fields: { subject: "  " }, refused: /subject/ },
    { name: "a subject over 80", fields: { subject: "М".repeat(81) }, refused: /subject/ },
    { name: "a two-line subject", fields: { subject: "Марічка\nДанило" }, refused: /subject/ },
    { name: "a note over 200", fields: { note: "x".repeat(201) }, refused: /note/ },
    {
      name: "a card number in the note",
      fields: { note: "картка 4111 1111 1111 1111" },
      refused: /secret/,
    },
  ])("$name", ({ fields, refused }) => {
    const result = recordRefusal(input(fields), TODAY);
    if (refused === undefined) expect(result).toBeUndefined();
    else expect(result).toMatch(refused);
  });
});

describe("latestRecords and digestText", () => {
  const rows = [
    stored(1, { subject: "Марічка К.", kind: "absent" }),
    stored(2, { subject: "Данило П.", kind: "absent" }),
    stored(3, { subject: "марічка к. ", kind: "late", note: "о 10:00" }),
    stored(4, { subject: "Данило П.", kind: "absent", day: "2026-12-04" }),
    stored(5, { subject: "Софія", kind: "present" }),
  ];

  it("a later row for the same subject and day replaces the earlier one", () => {
    expect(latestRecords(rows).map((row) => [row.id, row.day, row.kind])).toEqual([
      [2, TODAY, "absent"],
      [3, TODAY, "late"],
      [5, TODAY, "present"],
      [4, "2026-12-04", "absent"],
    ]);
  });

  it("names who is absent and late today, and nothing on a quiet day", () => {
    expect(digestText(rows, TODAY, "uk")).toBe(
      "Сьогодні відсутні: Данило П.\nСьогодні запізнюються: марічка к.",
    );
    expect(digestText(rows, "2026-12-05", "en")).toBeUndefined();
  });
});
