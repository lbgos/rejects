import { describe, expect, it } from "@effect/vitest";
import { autopilotPolicy, type PolicyInput } from "./policy.ts";

const NOW = Date.parse("2026-12-03T09:00:00.000Z");
const HOUR = 3_600_000;
const routine: PolicyInput = {
  topic: "schedule",
  draft: "Добрий день! Садок працює до 18:00.",
  basis: ["n1"],
  noteIds: ["n1", "n2"],
  answeredBefore: true,
  ownerAt: NOW - 5 * HOUR,
  autoToday: 0,
  messageAt: NOW - 60_000,
  now: NOW,
};

describe("autopilotPolicy", () => {
  it.each([
    { name: "a routine answer from her notes", fields: {}, held: null },
    { name: "thanks", fields: { topic: "thanks" as const }, held: null },
    { name: "a pickup time", fields: { topic: "logistics" as const }, held: null },
    { name: "no draft survived the checks", fields: { draft: "" }, held: "no_draft" },
    { name: "a payment question", fields: { topic: "payment" as const }, held: "topic" },
    { name: "a health message", fields: { topic: "health" as const }, held: "topic" },
    { name: "a complaint", fields: { topic: "complaint" as const }, held: "topic" },
    { name: "enrollment", fields: { topic: "enrollment" as const }, held: "topic" },
    { name: "anything else", fields: { topic: "other" as const }, held: "topic" },
    { name: "an empty basis", fields: { basis: [] }, held: "basis" },
    { name: "a basis that was not in the prompt", fields: { basis: ["n9"] }, held: "basis" },
    {
      name: "one basis id that was not in the prompt",
      fields: { basis: ["n1", "n9"] },
      held: "basis",
    },
    {
      name: "a link, even one from her notes",
      fields: { draft: "Розклад: https://sadok.ua/plan" },
      held: "contact",
    },
    { name: "a phone number", fields: { draft: "Телефонуйте +380 67 123 45 67" }, held: "contact" },
    {
      name: "an amount of money",
      fields: { draft: "Внесок 500 грн до п'ятниці." },
      held: "contact",
    },
    { name: "a currency sign first", fields: { draft: "Это стоит ₴1200." }, held: "contact" },
    { name: "a mention", fields: { draft: "Напишіть @buhgalter_sadok" }, held: "contact" },
    {
      name: "a parent writing for the first time",
      fields: { answeredBefore: false },
      held: "first",
    },
    { name: "the owner wrote an hour ago", fields: { ownerAt: NOW - HOUR }, held: "cooldown" },
    { name: "the owner never wrote", fields: { ownerAt: null }, held: null },
    { name: "the fifth autopilot reply in this chat today", fields: { autoToday: 4 }, held: null },
    { name: "a sixth one", fields: { autoToday: 5 }, held: "chat_cap" },
    {
      name: "a message 2 h 1 min old",
      fields: { messageAt: NOW - 2 * HOUR - 60_000 },
      held: "old",
    },
  ] satisfies ReadonlyArray<{
    name: string;
    fields: Partial<PolicyInput>;
    held: string | null;
  }>)("$name", ({ fields, held }) => {
    const decision = autopilotPolicy({ ...routine, ...fields });
    expect(decision.act === "send" ? null : decision.held).toBe(held);
  });
});
