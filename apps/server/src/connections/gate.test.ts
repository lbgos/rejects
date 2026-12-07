import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import type { SystemOneMode } from "../systemOne/SystemOne.ts";
import {
  DROP_BELOW,
  type GateAnswers,
  gateQuestions,
  gateState,
  gateVerdict,
  type Judged,
  settleBatch,
  shadowLine,
  toClassify,
} from "./gate.ts";
import type { FeedItem } from "./rules.ts";

const answers = (important: number, choice: GateAnswers["category"]["choice"], bulk: number) => ({
  important,
  category: {
    choice,
    probabilities: {
      person: 0,
      deadline: 0,
      money: 0,
      security: 0,
      travel: 0,
      work: 0,
      bulk,
    },
  },
});

describe("gateVerdict", () => {
  it.each([
    {
      case: "confident bulk at the threshold",
      answers: answers(DROP_BELOW, "bulk", 0.8),
      verdict: "drop",
    },
    {
      case: "importance just above it",
      answers: answers(DROP_BELOW + 0.001, "bulk", 0.99),
      verdict: "classify",
    },
    { case: "bulk below 0.8", answers: answers(0, "bulk", 0.79), verdict: "classify" },
    { case: "another category", answers: answers(0, "person", 0.4), verdict: "classify" },
  ])("$case: $verdict", ({ answers, verdict }) => {
    assert.strictEqual(gateVerdict(answers), verdict);
  });
});

describe("gateQuestions", () => {
  it("puts standing preferences into the true criterion, capped", () => {
    const plain = gateQuestions([]).important.criteria.true;
    const asked = gateQuestions(["mail from the school", "x".repeat(3_000)]).important.criteria
      .true;
    assert.notInclude(plain, "also asked");
    assert.include(asked, "The user also asked to hear about: mail from the school; xxx");
    assert.strictEqual(asked.length, plain.length + 1 + 1_500);
  });

  it("sends the sender, the subject and at most 2,000 characters of text", () => {
    const state = gateState({
      id: "1",
      kind: "mail",
      from: "Dana <dana@example.org>",
      title: "Lunch?",
      text: "y".repeat(5_000),
      at: null,
    });
    assert.strictEqual(
      state,
      `From: Dana <dana@example.org>\nSubject: Lunch?\n\n${"y".repeat(2_000)}`,
    );
  });
});

const item = (id: string): FeedItem => ({
  id,
  kind: "mail",
  from: "",
  title: "",
  text: "",
  at: null,
});
const BATCH = [item("drop"), item("keep"), item("none")];
const GATE = new Map([
  ["drop", Option.some(answers(0, "bulk", 0.95))],
  ["keep", Option.some(answers(0.9, "person", 0))],
  ["none", Option.none<GateAnswers>()],
]);
const judgedAll = (ids: ReadonlyArray<string>): Option.Option<ReadonlyArray<Judged>> =>
  Option.some(ids.map((id) => ({ id, important: id === "drop", why: "w" })));

describe("watcher branches", () => {
  it.each<{
    case: string;
    mode: SystemOneMode;
    gate: ReadonlyMap<string, Option.Option<GateAnswers>>;
    classifierFails: boolean;
    classified: ReadonlyArray<string>;
    seen: ReadonlyArray<string>;
    alerts: ReadonlyArray<string>;
  }>([
    {
      case: "off sends everything to the classifier",
      mode: "off",
      gate: new Map(),
      classifierFails: false,
      classified: ["drop", "keep", "none"],
      seen: ["drop", "keep", "none"],
      alerts: ["drop"],
    },
    {
      case: "shadow never changes what the classifier sees or alerts",
      mode: "shadow",
      gate: GATE,
      classifierFails: false,
      classified: ["drop", "keep", "none"],
      seen: ["drop", "keep", "none"],
      alerts: ["drop"],
    },
    {
      case: "on skips the classifier for a drop and sends a missing answer to it",
      mode: "on",
      gate: GATE,
      classifierFails: false,
      classified: ["keep", "none"],
      seen: ["drop", "keep", "none"],
      alerts: [],
    },
    {
      case: "a failed classifier leaves its items unseen",
      mode: "off",
      gate: new Map(),
      classifierFails: true,
      classified: ["drop", "keep", "none"],
      seen: [],
      alerts: [],
    },
    {
      case: "a failed classifier in on keeps only the gate's drops",
      mode: "on",
      gate: GATE,
      classifierFails: true,
      classified: ["keep", "none"],
      seen: ["drop"],
      alerts: [],
    },
  ])("$case", ({ mode, gate, classifierFails, classified, seen, alerts }) => {
    const sent = toClassify(mode, BATCH, gate);
    assert.deepStrictEqual(
      sent.map((i) => i.id),
      classified,
    );
    const settled = settleBatch({
      classified: sent,
      dropped: BATCH.filter((i) => !sent.includes(i)),
      judged: classifierFails ? Option.none() : judgedAll(classified),
      retried: new Set(),
    });
    assert.deepStrictEqual([...settled.seen].sort(), [...seen].sort());
    assert.deepStrictEqual(
      settled.important.map((j) => j.id),
      alerts,
    );
  });

  it("retries an id the classifier skipped once, then marks it seen", () => {
    const first = settleBatch({
      classified: BATCH,
      dropped: [],
      judged: judgedAll(["keep"]),
      retried: new Set(),
    });
    assert.deepStrictEqual([first.seen, first.unanswered], [["keep"], ["drop", "none"]]);
    const rest = [item("drop"), item("none")];
    // A failed call gives nothing up: the classifier never looked.
    const failed = settleBatch({
      classified: rest,
      dropped: [],
      judged: Option.none(),
      retried: new Set(first.unanswered),
    });
    assert.deepStrictEqual([failed.seen, failed.unanswered], [[], ["drop", "none"]]);
    const second = settleBatch({
      classified: rest,
      dropped: [],
      judged: judgedAll(["drop"]),
      retried: new Set(failed.unanswered),
    });
    assert.deepStrictEqual([second.seen, second.unanswered], [["drop", "none"], []]);
    // A failed call marks nothing new, so the next answered skip is only the first.
    const cold = settleBatch({
      classified: rest,
      dropped: [],
      judged: Option.none(),
      retried: new Set(),
    });
    assert.deepStrictEqual([cold.seen, cold.unanswered], [[], []]);
    const afterFailure = settleBatch({
      classified: rest,
      dropped: [],
      judged: judgedAll(["drop"]),
      retried: new Set(cold.unanswered),
    });
    assert.deepStrictEqual([afterFailure.seen, afterFailure.unanswered], [["drop"], ["none"]]);
  });

  it("logs ids and numbers only", () => {
    const line = shadowLine({
      time: "2026-11-30T20:00:00.000Z",
      kind: "gmail",
      id: "drop",
      answers: GATE.get("drop")!,
      judged: judgedAll(["drop"]),
    });
    assert.deepStrictEqual(line, {
      time: "2026-11-30T20:00:00.000Z",
      kind: "gmail",
      id: "drop",
      important: 0,
      category: "bulk",
      bulk: 0.95,
      gate: "drop",
      classifier: "important",
    });
  });
});
