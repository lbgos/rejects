import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";
import {
  ADDRESSED_BELOW,
  type BurstMessage,
  FACT_BELOW,
  type WakeAnswers,
  wakeOutcome,
  wakeRule,
  wakeShadowLine,
  wakeState,
  wakeVerdict,
} from "./wake.ts";

const said = (text: string, fields: Partial<BurstMessage> = {}): BurstMessage => ({
  from: "them",
  senderName: "Оксана",
  text,
  media: null,
  mentioned: false,
  ...fields,
});

describe("wakeRule", () => {
  it.each([
    { name: "a private chat, even a thank-you", kind: "dm", burst: [said("Дякую")], rule: "wake" },
    {
      name: "a channel post",
      kind: "channel",
      burst: [said("Олено, завтра свято")],
      rule: "store",
    },
    { name: "a mention", kind: "group", burst: [said("👍", { mentioned: true })], rule: "wake" },
    { name: "a reply to the owner", kind: "group", burst: [said("ок")], owner: true, rule: "wake" },
    {
      name: "the owner's name in the vocative",
      kind: "group",
      burst: [said("Олено, а завтра працюєте?")],
      rule: "wake",
    },
    { name: "only emoji", kind: "group", burst: [said("👍🙏"), said("❤️")], rule: "drop" },
    { name: "a sticker", kind: "group", burst: [said("", { media: "sticker" })], rule: "drop" },
    { name: "thanks in Russian", kind: "group", burst: [said("Спасибо большое!")], rule: "drop" },
    { name: "a voice note", kind: "group", burst: [said("", { media: "voice" })], rule: "gate" },
    {
      name: "a question to the group",
      kind: "group",
      burst: [said("Хто забирає о 17?")],
      rule: "gate",
    },
  ] as const)("$name", ({ kind, burst, rule, ...rest }) => {
    expect(
      wakeRule({
        kind,
        burst,
        repliesToOwner: "owner" in rest,
        callNames: ["Олена Коваленко", "Садочок"],
      }),
    ).toBe(rule);
  });
});

const answers = (
  addressed: number,
  fact: number,
  choice: WakeAnswers["kind"]["choice"],
  chatter: number,
): Option.Option<WakeAnswers> =>
  Option.some({
    addressed,
    fact,
    kind: {
      choice,
      probabilities: {
        staff_question: (1 - chatter) / 3,
        notice: (1 - chatter) / 3,
        chatter,
        announcement: (1 - chatter) / 3,
      },
    },
  });

describe("wakeVerdict", () => {
  it.each([
    {
      name: "everything at the edges",
      given: answers(ADDRESSED_BELOW, FACT_BELOW, "chatter", 0.8),
      verdict: "drop",
    },
    {
      name: "addressed just over",
      given: answers(ADDRESSED_BELOW + 0.001, 0, "chatter", 0.99),
      verdict: "wake",
    },
    {
      name: "a fact just over",
      given: answers(0, FACT_BELOW + 0.001, "chatter", 0.99),
      verdict: "wake",
    },
    { name: "chatter under 0.8", given: answers(0, 0, "chatter", 0.79), verdict: "wake" },
    { name: "not chatter", given: answers(0, 0, "announcement", 0.1), verdict: "wake" },
    { name: "no answer", given: Option.none(), verdict: "wake" },
  ] as const)("$name", ({ given, verdict }) => {
    expect(wakeVerdict(given)).toBe(verdict);
  });
});

describe("wakeOutcome", () => {
  const drop = answers(0, 0, "chatter", 0.95);
  it("rules beat the gate, shadow only logs, and on acts on a drop", () => {
    expect(wakeOutcome("wake", drop, "on")).toEqual({ act: "wake", verdict: null });
    expect(wakeOutcome("store", drop, "on")).toEqual({ act: "store", verdict: null });
    expect(wakeOutcome("gate", drop, "shadow")).toEqual({ act: "wake", verdict: "drop" });
    expect(wakeOutcome("gate", drop, "on")).toEqual({ act: "drop", verdict: "drop" });
    expect(wakeOutcome("gate", Option.none(), "on")).toEqual({ act: "wake", verdict: "wake" });
  });
});

describe("wake state and shadow line", () => {
  it("the state marks the newest of the last six and stays short; the line holds no text", () => {
    const recent = Array.from({ length: 9 }, (_, i) =>
      said(`повідомлення ${i} ${"x".repeat(400)}`),
    );
    const state = wakeState("Група Сонечко", recent);
    expect(state.split("\n")).toHaveLength(7);
    expect(state).not.toContain("повідомлення 2");
    expect(state.split("\n").at(-1)).toMatch(/^\[them Оксана\] \(newest\) повідомлення 8/);
    expect(state.length).toBeLessThan(3_000);
    const line = wakeShadowLine({
      time: "2026-12-03T08:00:00.000Z",
      chatId: -100,
      messageId: 7,
      answers: answers(0.5, 0.01, "staff_question", 0.1),
      model: "reply",
    });
    expect(Object.keys(line)).toEqual([
      "time",
      "kind",
      "chatId",
      "messageId",
      "addressed",
      "fact",
      "category",
      "chatter",
      "gate",
      "model",
    ]);
    expect(JSON.stringify(line)).not.toMatch(/повідомлення|Оксана/);
  });
});
