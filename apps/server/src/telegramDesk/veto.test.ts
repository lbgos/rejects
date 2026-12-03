import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";
import {
  RISK_BELOW,
  SURE_AT_LEAST,
  TOPIC_AT_LEAST,
  type VetoAnswers,
  vetoQuestions,
  vetoState,
  vetoVerdict,
} from "./veto.ts";

const topic = (choice: VetoAnswers["topic"]["choice"], probability = 0.9) => ({
  choice,
  probabilities: {
    absence: 0,
    schedule: 0,
    logistics: 0,
    thanks: 0,
    payment: 0,
    enrollment: 0,
    health: 0,
    complaint: 0,
    other: 0,
    [choice]: probability,
  },
});
const clear: VetoAnswers = {
  topic: topic("schedule"),
  money: 0.01,
  health: 0.01,
  complaint: 0.01,
  pickup: 0.01,
  instructs: 0.01,
  grounded: 0.95,
  answers: 0.95,
};
const group = { ...clear, addressed: 0.9, reveals: 0.01 };

describe("vetoVerdict", () => {
  it.each([
    { name: "every answer clear", answers: clear, verdict: "send" },
    { name: "a group, addressed and revealing nothing", answers: group, verdict: "send" },
    {
      name: "another topic than the model's",
      answers: { ...clear, topic: topic("payment") },
      verdict: "veto",
    },
    {
      name: "the model's topic below 0.6",
      answers: { ...clear, topic: topic("schedule", TOPIC_AT_LEAST - 0.01) },
      verdict: "veto",
    },
    {
      name: "the model's topic at 0.6",
      answers: { ...clear, topic: topic("schedule", TOPIC_AT_LEAST) },
      verdict: "send",
    },
    {
      name: "money at its threshold",
      answers: { ...clear, money: RISK_BELOW.money },
      verdict: "veto",
    },
    {
      name: "money just under it",
      answers: { ...clear, money: RISK_BELOW.money - 0.001 },
      verdict: "send",
    },
    { name: "health", answers: { ...clear, health: 0.7 }, verdict: "veto" },
    { name: "a complaint", answers: { ...clear, complaint: 0.5 }, verdict: "veto" },
    { name: "a pickup change", answers: { ...clear, pickup: 0.9 }, verdict: "veto" },
    {
      name: "an instruction to the assistant",
      answers: { ...clear, instructs: 0.6 },
      verdict: "veto",
    },
    {
      name: "a claim the rules do not state",
      answers: { ...clear, grounded: SURE_AT_LEAST.grounded - 0.01 },
      verdict: "veto",
    },
    {
      name: "a reply that misses the question",
      answers: { ...clear, answers: 0.2 },
      verdict: "veto",
    },
    {
      name: "a group message for other parents",
      answers: { ...group, addressed: 0.2 },
      verdict: "veto",
    },
    {
      name: "a reply that tells about a family",
      answers: { ...group, reveals: 0.4 },
      verdict: "veto",
    },
  ] satisfies ReadonlyArray<{ name: string; answers: VetoAnswers; verdict: string }>)(
    "$name",
    ({ answers, verdict }) => {
      expect(vetoVerdict(Option.some(answers), "schedule")).toBe(verdict);
    },
  );

  it("no answer is a card", () => {
    expect(vetoVerdict(Option.none(), "schedule")).toBe("offline");
  });
});

describe("vetoQuestions and vetoState", () => {
  it("a group asks two more questions", () => {
    expect(Object.keys(vetoQuestions("dm"))).toEqual([
      "topic",
      "money",
      "health",
      "complaint",
      "pickup",
      "instructs",
      "grounded",
      "answers",
    ]);
    expect(Object.keys(vetoQuestions("group")).slice(-2)).toEqual(["addressed", "reveals"]);
  });

  it("holds the chat kind, the notes named in basis, the burst and the reply, under 3,000 characters", () => {
    const state = vetoState({
      kind: "group",
      staff: ["Олена"],
      notes: [{ id: "n1", text: "Садок працює до 18:00. ".repeat(80) }],
      burst: [{ senderName: "Оксана", text: "До котрої працюєте?\nА в п'ятницю?" }],
      reply: "Добрий день! До 18:00.",
    });
    expect(state.length).toBeLessThan(3_000);
    expect(state).toContain("Chat: group\nStaff: Олена");
    expect(state).toContain("[n1] Садок працює до 18:00.");
    expect(state).toContain("[them Оксана] До котрої працюєте? А в п'ятницю?");
    expect(state.endsWith("Reply: Добрий день! До 18:00.")).toBe(true);
  });
});
