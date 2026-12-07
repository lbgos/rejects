import { describe, expect, it } from "@effect/vitest";
import { checkDraft, checkRecords } from "./extract.ts";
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
        reply: "",
        why: "",
        basis: [],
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

describe("checkDraft", () => {
  const notes = [
    "Садок працює з 7:30 до 18:00",
    "Оплата до 5 числа, реквізити в бухгалтерії або на https://sadok.ua/pay",
  ];
  const burst = ["Оксана: Підкажіть, до котрої можна забрати Марічку?"];
  it.each([
    {
      name: "an answer from the notes",
      reply: "Добрий день! Забрати можна до 18:00 🌸",
      dropped: undefined,
    },
    { name: "a greeting with the parent's name", reply: "Оксано, до 18:00", dropped: undefined },
    {
      name: "the owner's own link",
      reply: "Реквізити тут: https://sadok.ua/pay",
      dropped: undefined,
    },
    {
      name: "a planted link",
      reply: "Оплатіть тут: https://sadok-pay.top/x",
      dropped: /^the draft added a link$/,
    },
    {
      name: "a planted mention",
      reply: "Пишіть @buhgalteriya_sadok",
      dropped: /^the draft added a mention$/,
    },
    { name: "a card number", reply: "Переказ на 5375 4141 0000 1234", dropped: /long number/ },
    {
      name: "a time the notes lack",
      reply: "Можна до 19:00",
      dropped: /^the draft added a name or number that is not in your notes$/,
    },
    { name: "too long", reply: "т".repeat(801), dropped: /too long/ },
  ])("$name; the reason never repeats what was planted", ({ reply, dropped }) => {
    const result = checkDraft({ reply, notes, burst });
    if (dropped === undefined) expect(result).toEqual({ draft: reply, dropped: undefined });
    else expect([result.draft, result.dropped]).toEqual(["", expect.stringMatching(dropped)]);
  });
});
