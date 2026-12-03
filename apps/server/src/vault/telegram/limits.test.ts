import { describe, expect, it } from "@effect/vitest";
import { faultOf, NO_SENDS, type SendDay, sendTextRefusal, takeSend } from "./limits.ts";

const NOON = Date.parse("2026-12-03T12:00:00.000Z");
const day = (fields: Partial<SendDay>): SendDay => ({ ...NO_SENDS, date: "2026-12-03", ...fields });
const send = (fields: Partial<Parameters<typeof takeSend>[0]>) =>
  takeSend({
    day: NO_SENDS,
    lastAt: null,
    chatLastAt: null,
    chatId: -100,
    kind: "group",
    actor: "user",
    now: NOON,
    ...fields,
  });
const MIDNIGHT_S = 12 * 3_600;

describe("takeSend", () => {
  it.each([
    { name: "a first send", fields: {}, wait: null },
    { name: "4 s after the account's last send", fields: { lastAt: NOON - 4_000 }, wait: 1 },
    { name: "5 s after it", fields: { lastAt: NOON - 5_000 }, wait: null },
    { name: "15 s after this chat's last send", fields: { chatLastAt: NOON - 15_000 }, wait: 5 },
    {
      name: "the 11th group reply today",
      fields: { day: day({ total: 10, chats: { "-100": 10 } }) },
      wait: MIDNIGHT_S,
    },
    {
      name: "a group's 10th reply today",
      fields: { day: day({ total: 9, chats: { "-100": 9 } }) },
      wait: null,
    },
    {
      name: "the 21st private reply today",
      fields: { kind: "dm" as const, chatId: 7, day: day({ total: 20, chats: { "7": 20 } }) },
      wait: MIDNIGHT_S,
    },
    {
      name: "a private chat's 20th reply today",
      fields: { kind: "dm" as const, chatId: 7, day: day({ total: 19, chats: { "7": 19 } }) },
      wait: null,
    },
    { name: "the account's 151st today", fields: { day: day({ total: 150 }) }, wait: MIDNIGHT_S },
    {
      name: "autopilot's 101st today",
      fields: { actor: "auto" as const, day: day({ total: 100, auto: 100 }) },
      wait: MIDNIGHT_S,
    },
    {
      name: "a holding reply after 100 autopilot ones",
      fields: { actor: "hold" as const, day: day({ total: 100, auto: 100 }) },
      wait: MIDNIGHT_S,
    },
    {
      name: "a user send after 100 autopilot ones",
      fields: { day: day({ total: 100, auto: 100 }) },
      wait: null,
    },
    {
      name: "yesterday's counts",
      fields: { day: { date: "2026-12-02", total: 150, auto: 100, chats: { "-100": 10 } } },
      wait: null,
    },
  ])("$name", ({ fields, wait }) => {
    const taken = send(fields);
    expect(taken.ok ? null : Math.ceil(taken.retryAfterMs / 1_000)).toBe(wait);
  });

  it("marks the two spacing waits, and only them, as a gap", () => {
    const gap = (taken: ReturnType<typeof send>) => (taken.ok ? null : taken.gap);
    expect([
      gap(send({ lastAt: NOON - 1_000 })),
      gap(send({ chatLastAt: NOON - 1_000 })),
      gap(send({ day: day({ total: 150 }) })),
    ]).toEqual([true, true, false]);
  });

  it("counts the send it allows", () => {
    const taken = send({ actor: "auto", day: day({ total: 3, auto: 1, chats: { "-100": 2 } }) });
    expect(taken.ok && taken.state).toEqual({
      date: "2026-12-03",
      total: 4,
      auto: 2,
      chats: { "-100": 3 },
    });
  });
});

describe("sendTextRefusal", () => {
  it.each([
    { text: "Так, приносьте", actor: "user" as const, refused: undefined },
    { text: "   ", actor: "user" as const, refused: /empty/ },
    { text: "я".repeat(4_096), actor: "user" as const, refused: undefined },
    { text: "я".repeat(4_097), actor: "user" as const, refused: /4096/ },
    { text: "Розклад тут: https://sadok.ua/plan", actor: "user" as const, refused: undefined },
    { text: "Розклад тут: https://sadok.ua/plan", actor: "auto" as const, refused: /link/ },
    { text: "Напишіть @buhgalter_sadok", actor: "auto" as const, refused: /mention/ },
    { text: "Пишіть на sadok.com.ua", actor: "auto" as const, refused: /link/ },
    { text: "Напишіть @buhgalter_sadok", actor: "hold" as const, refused: /mention/ },
  ])("$actor: $text", ({ text, actor, refused }) => {
    const result = sendTextRefusal(text, actor);
    if (refused === undefined) expect(result).toBeUndefined();
    else expect(result).toMatch(refused);
  });
});

describe("faultOf", () => {
  it("PEER_FLOOD is its own kind; a slow-mode wait is a flood wait", () => {
    expect(faultOf("PEER_FLOOD", undefined).kind).toBe("peer_flood");
    expect([
      faultOf("SLOWMODE_WAIT_30", undefined).kind,
      faultOf("SLOWMODE_WAIT_30", undefined).seconds,
    ]).toEqual(["flood", 30]);
  });
});
