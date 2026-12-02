import { describe, expect, it } from "@effect/vitest";
import { checkRecords } from "./extract.ts";
import type { StoredMessage } from "./TelegramDeskStore.ts";

const said = (messageId: number, text: string): StoredMessage => ({
  messageId,
  at: "2026-12-03T07:10:00.000Z",
  from: "them",
  senderName: "Оксана",
  text,
  media: null,
  replyTo: null,
  mentioned: false,
});

describe("checkRecords", () => {
  it("keeps records the new lines state and refuses names or times they lack", () => {
    const burst = [
      said(7, "Добрий ранок! Марічка сьогодні не прийде, температура"),
      said(8, "Данило буде о 10:00"),
    ];
    const record = (subject: string, kind: "absent" | "late", note: string) => ({
      day: "2026-12-03",
      subject,
      kind,
      note,
    });
    const { records, refused } = checkRecords({
      output: {
        topic: "absence",
        needsReply: false,
        records: [
          record("Марічка", "absent", "температура"),
          record("Данило", "late", "о 10:00"),
          record("Софійка", "absent", ""),
          record("Данило", "late", "о 11:00"),
        ],
      },
      burst,
      chatId: -100,
    });
    expect(records.map((r) => [r.subject, r.kind, r.messageId, r.chatId])).toEqual([
      ["Марічка", "absent", 8, -100],
      ["Данило", "late", 8, -100],
    ]);
    expect(refused).toEqual(["Софійка: adds Софійка", "Данило: adds 11:00"]);
  });
});
