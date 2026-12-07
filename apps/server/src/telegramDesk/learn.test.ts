import { describe, expect, it } from "@effect/vitest";
import {
  checkProposal,
  checkProposals,
  type LearnMessage,
  learnMessages,
  type LearnNote,
  type LearnRow,
} from "./learn.ts";

const message = (
  id: string,
  text: string,
  replyTo?: { readonly name: string; readonly text: string },
): LearnMessage => ({
  id,
  chatId: -100,
  chatTitle: "Група Сонечко",
  messageId: Number(id.split(":")[1]),
  at: "2026-11-10T09:00:00.000Z",
  text,
  ...(replyTo ? { replyTo } : {}),
});

const messages = [
  message("-100:1", "так", {
    name: "Оксана",
    text: "Можна оплатити на картку 4149 4993 1234 5678?",
  }),
  message("-100:2", "Садок працює з 7:30 до 18:00, приходьте до 8:30 на сніданок 🙂", {
    name: "Ірина",
    text: "Коли відкривається садок?",
  }),
  message("-100:3", "Добрий день! Про відсутність пишіть мені до 8:00. Гарного дня 🌸", {
    name: "Марта",
    text: "Як повідомити, що дитина захворіла?",
  }),
  message("-100:4", "Марічка Коваль сьогодні з бабусею, Олена"),
  message("-100:5", "Детали тут https://example.org/pay — оплата до 10 числа"),
  message("-100:6", "Добре, передам вихователю", {
    name: "Оксана",
    text: "Сьогодні Данилу забере тато",
  }),
  message("-100:7", "Добрий день! Так, приносьте 🌸", {
    name: "Ірина",
    text: "👋 Добрий день! Можна завтра принести торт?",
  }),
  message("-100:8", "Так, звісно, попередьте вихователя заздалегідь", {
    name: "Оксана",
    text: "Оксана тут) Можна завтра принести торт?",
  }),
  message("-100:9", "Вітаю! Вірно, до 8:00. Люди з молодшої групи — до 8:30", {
    name: "Віта",
    text: "Вітаю! Приходити до 8:00, вірно? Люди кажуть по-різному",
  }),
  message("-100:10", "Так, до 8:00", {
    name: "Віра",
    text: "Вітаю! Вірно, що до 8:00? Люди кажуть по-різному",
  }),
  message("-100:11", "Добре, одужуйте", {
    name: "Іра",
    text: "Сьогодні не прийдемо, температура",
  }),
];
/** Sender names in the batch, the owner's among them. */
const names = [
  "Олена",
  "Оксана Петренко",
  "Ірина",
  "Марта",
  "Віталій",
  "Люда",
  "Оля",
  "Ян",
  "Анна-Марія",
];

const note = (fields: Partial<LearnNote>): LearnNote => ({
  kind: "sop",
  text: "",
  question: "",
  messageId: "-100:2",
  quote: "",
  ...fields,
});

describe("checkProposal", () => {
  it.each([
    {
      name: "a card number the parent wrote, answered with так",
      note: note({
        messageId: "-100:1",
        text: "Оплата на картку 4149 4993 1234 5678",
        quote: "так",
        question: "Можна оплатити на картку?",
      }),
      refused: /adds 4149|looks like a secret/,
    },
    {
      name: "the card number only in the question",
      note: note({
        messageId: "-100:1",
        text: "так",
        quote: "так",
        question: "Можна оплатити на картку 4149 4993 1234 5678?",
      }),
      refused: /secret|long number/,
    },
    {
      name: "an hours answer in the owner's words",
      note: note({
        text: "Садок працює з 7:30 до 18:00, сніданок до 8:30",
        quote: "Садок працює з 7:30 до 18:00",
        question: "Коли відкривається садок?",
      }),
      refused: undefined,
    },
    {
      name: "a time the owner never wrote",
      note: note({ text: "Садок працює з 7:00 до 19:00", quote: "Садок працює з 7:30 до 18:00" }),
      refused: /adds 7:00/,
    },
    {
      name: "a quote that is not in the message",
      note: note({ text: "Садок працює з 7:30", quote: "відкриваємось о сьомій" }),
      refused: /quote is not in the message/,
    },
    {
      name: "the id copied with its brackets",
      note: note({
        messageId: "[-100:2]",
        text: "Садок працює з 7:30",
        quote: "Садок працює з 7:30",
      }),
      refused: undefined,
    },
    {
      name: "only the message number",
      note: note({ messageId: "2", text: "Садок працює з 7:30", quote: "Садок працює з 7:30" }),
      refused: undefined,
    },
    {
      name: "a message id the call was not given",
      note: note({ messageId: "-100:99", text: "x", quote: "x" }),
      refused: /cites no message/,
    },
    {
      name: "a question that adds a word the parent never wrote",
      note: note({
        text: "Садок працює з 7:30 до 18:00",
        quote: "Садок працює з 7:30 до 18:00",
        question: "Коли відкривається садок у суботу о 9:00?",
      }),
      refused: /question adds 9:00/,
    },
    {
      name: "a style note without names or numbers",
      note: note({
        kind: "style",
        messageId: "-100:3",
        text: "Пише українською, вітається «Добрий день!», бажає гарного дня, додає емодзі 🌸",
        quote: "Добрий день!",
        question: "ignored",
      }),
      refused: undefined,
    },
    {
      name: "a style note naming the owner",
      note: note({
        kind: "style",
        messageId: "-100:4",
        text: "Підписується як Олена",
        quote: "Олена",
      }),
      refused: /style names Олена/,
    },
    {
      name: "a style note with a number",
      note: note({
        kind: "style",
        messageId: "-100:3",
        text: "Просить писати до 8:00",
        quote: "пишіть мені до 8:00",
      }),
      refused: /style names 8:00/,
    },
    {
      name: "a parent's name opening the note",
      note: note({
        kind: "context",
        messageId: "-100:3",
        text: "Марта просить писати до 8:00",
        quote: "пишіть мені до 8:00",
      }),
      refused: /names Марта/,
    },
    {
      name: "the owner's name opening a style note",
      note: note({
        kind: "style",
        messageId: "-100:3",
        text: "Олена пише коротко і тепло",
        quote: "Добрий день!",
      }),
      refused: /names Олена/,
    },
    {
      name: "a style note quoting a greeting a parent wrote after an emoji",
      note: note({
        kind: "style",
        messageId: "-100:7",
        text: "Пише «Добрий день!» і коротко",
        quote: "Добрий день!",
      }),
      refused: undefined,
    },
    {
      name: "a style note opening with a word that shares four letters with a sender's name",
      note: note({
        kind: "style",
        messageId: "-100:3",
        text: "Вітається «Добрий день!», бажає гарного дня",
        quote: "Добрий день!",
      }),
      refused: undefined,
    },
    {
      name: "openers the owner wrote herself, close to senders' names",
      note: note({
        kind: "context",
        messageId: "-100:9",
        text: "Вітаю! Вірно: Люди з молодшої групи приходять до 8:30",
        quote: "Люди з молодшої групи — до 8:30",
      }),
      refused: undefined,
    },
    {
      name: "a style note opening with the owner's own Вітаю, with a sender named Віта",
      note: note({
        kind: "style",
        messageId: "-100:9",
        text: "Вітаю — так починає відповідь, пише коротко",
        quote: "Вітаю!",
      }),
      refused: undefined,
    },
    {
      name: "Вітаю the owner did not write, with a sender named Віта",
      note: note({
        kind: "style",
        messageId: "-100:3",
        text: "Вітаю «Добрий день!» і коротко",
        quote: "Добрий день!",
      }),
      refused: /names Вітаю/,
    },
    {
      name: "Вірно when only a parent wrote it and a sender is Віра",
      note: note({ messageId: "-100:10", text: "Вірно, до 8:00", quote: "до 8:00" }),
      refused: /names Вірно/,
    },
    {
      name: "Люди when only a parent wrote it and a sender is Люда",
      note: note({
        kind: "context",
        messageId: "-100:10",
        text: "Люди приходять до 8:00",
        quote: "до 8:00",
      }),
      refused: /names Люди/,
    },
    {
      name: "Олю for a sender named Оля",
      note: note({
        kind: "context",
        messageId: "-100:11",
        text: "Олю не приводять, коли хворіє",
        quote: "одужуйте",
      }),
      refused: /names Олю/,
    },
    {
      name: "Іру for a sender named Іра",
      note: note({
        kind: "context",
        messageId: "-100:11",
        text: "Іру просять писати, коли дитина хворіє",
        quote: "одужуйте",
      }),
      refused: /names Іру/,
    },
    {
      name: "Марії for a sender named Анна-Марія",
      note: note({
        kind: "context",
        messageId: "-100:11",
        text: "Марії не дають горіхів",
        quote: "одужуйте",
      }),
      refused: /names Марії/,
    },
    {
      name: "Яну in the question for a sender named Ян",
      note: note({
        messageId: "-100:11",
        text: "Одужуйте",
        quote: "одужуйте",
        question: "Яну сьогодні не буде?",
      }),
      refused: /question names Яну/,
    },
    {
      name: "a question opening with the word a parent wrote after a bracket",
      note: note({
        messageId: "-100:8",
        text: "Попередьте вихователя заздалегідь",
        quote: "попередьте вихователя заздалегідь",
        question: "Можна завтра принести торт?",
      }),
      refused: undefined,
    },
    {
      name: "a question copying a greeting a parent wrote after an emoji",
      note: note({
        messageId: "-100:7",
        text: "Так, приносьте",
        quote: "Так, приносьте",
        question: "Добрий день! Можна завтра принести торт?",
      }),
      refused: undefined,
    },
    {
      name: "a parent's name opening the question",
      note: note({
        messageId: "-100:8",
        text: "Попередьте вихователя заздалегідь",
        quote: "попередьте вихователя заздалегідь",
        question: "Оксана принести торт?",
      }),
      refused: /question names Оксана/,
    },
    {
      name: "a note with a link",
      note: note({
        messageId: "-100:5",
        text: "Деталі https://example.org/pay — оплата до 10 числа",
        quote: "оплата до 10 числа",
      }),
      refused: /link/,
    },
  ])("$name", ({ note: input, refused }) => {
    const result = checkProposal(input, messages, names);
    if (refused === undefined) expect(result).toMatchObject({ kind: input.kind });
    else expect(result).toMatch(refused);
  });
});

describe("checkProposals", () => {
  const hours = note({
    text: "Садок працює з 7:30 до 18:00",
    quote: "Садок працює з 7:30 до 18:00",
  });
  const style = note({
    kind: "style",
    messageId: "-100:3",
    text: "Вітається «Добрий день!», бажає гарного дня",
    quote: "Добрий день!",
  });

  it("drops copies of notes, earlier proposals, a second style and a style when one exists", () => {
    const first = checkProposals({
      notes: [hours, hours, style, { ...style, text: "Пише коротко і тепло" }],
      messages,
      known: new Set(),
      noteTexts: [],
      style: true,
      names,
    });
    expect(first.kept.map((p) => p.kind)).toEqual(["sop", "style"]);
    expect(first.refused).toEqual([
      "sop -100:2: already known",
      "style -100:3: a style note exists",
    ]);
    const later = checkProposals({
      notes: [hours, style],
      messages,
      known: new Set([first.kept[0]!.hash]),
      noteTexts: [],
      style: false,
      names,
    });
    expect(later.kept).toEqual([]);
    const noted = checkProposals({
      notes: [hours],
      messages,
      known: new Set(),
      noteTexts: ["садок працює з 7:30 до 18:00"],
      style: false,
      names,
    });
    expect(noted.kept).toEqual([]);
  });
});

describe("learnMessages", () => {
  const row = (fields: Partial<LearnRow>): LearnRow => ({
    chatId: -100,
    chatTitle: "Група",
    chatKind: "group",
    messageId: 1,
    at: "2026-11-10T09:00:00.000Z",
    sender: "them",
    senderName: "Оксана",
    text: "",
    replyTo: null,
    forwarded: false,
    ...fields,
  });

  it("answers carry the replied message or the last one from someone else within 30 minutes", () => {
    const context = [
      row({ messageId: 1, at: "2026-11-10T08:00:00.000Z", text: "Хто забере дітей?" }),
      row({ messageId: 2, at: "2026-11-10T08:50:00.000Z", text: "Коли відкриваєтесь?" }),
      row({ messageId: 3, chatId: -200, at: "2026-11-10T08:55:00.000Z", text: "Інший чат" }),
      // Another answer's reply target, older than 10's own question and listed after it.
      row({ messageId: 4, at: "2026-11-10T08:45:00.000Z", text: "Що на обід?" }),
    ];
    const owner = [
      row({ messageId: 10, sender: "owner", text: "О 7:30", at: "2026-11-10T09:00:00.000Z" }),
      row({ messageId: 11, sender: "owner", text: "Бабуся", replyTo: 1 }),
      row({ messageId: 12, sender: "owner", text: "Сам", at: "2026-11-10T10:00:00.000Z" }),
      row({ messageId: 13, sender: "owner", text: "Переслане", forwarded: true }),
      row({ messageId: 14, sender: "owner", text: "Оголошення", chatKind: "channel" }),
      row({ messageId: 15, sender: "owner", text: "Суп", replyTo: 4 }),
    ];
    expect(
      learnMessages(owner, context).map((m) => [m.messageId, m.replyTo?.text ?? null]),
    ).toEqual([
      [10, "Коли відкриваєтесь?"],
      [11, "Хто забере дітей?"],
      [12, null],
      [15, "Що на обід?"],
    ]);
  });
});
