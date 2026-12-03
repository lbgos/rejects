import type { Automation } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { activeCount, automationChip, compactIn, groupAutomations } from "./format";

const NOW = Date.parse("2026-11-30T09:00:00Z");
const at = (ms: number) => new Date(NOW + ms).toISOString();

const row = (fields: Partial<Automation> = {}): Automation => ({
  id: "task:scheduled-task:plan",
  kind: "schedule",
  title: "Morning plan",
  botThreadId: null,
  prompt: "Plan my day.",
  schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
  connection: null,
  status: "active",
  pausedBy: null,
  nextRunAt: at(2 * 3_600_000),
  lastRunAt: null,
  lastOutcome: null,
  lastOutput: null,
  lastError: null,
  lastThreadId: null,
  expiresAt: null,
  running: false,
  ...fields,
});

const watcher = (fields: Partial<Automation> = {}) =>
  row({
    id: "watch:gmail",
    kind: "watch",
    title: "Gmail",
    prompt: null,
    schedule: null,
    connection: "gmail",
    nextRunAt: null,
    lastRunAt: at(-2 * 60_000),
    lastOutcome: "ok",
    ...fields,
  });

it.each([
  [30_000, "en", "<1m"],
  [5 * 60_000, "en", "5m"],
  [59 * 60_000 + 40_000, "en", "1h"],
  [2 * 3_600_000, "en", "2h"],
  [3 * 86_400_000, "en", "3d"],
  [5 * 60_000, "ru", "5 мин"],
  [2 * 3_600_000, "ru", "2 ч"],
  [3 * 86_400_000, "ru", "3 д"],
  [5 * 60_000, "uk", "5 хв"],
  [2 * 3_600_000, "uk", "2 год"],
  [3 * 86_400_000, "uk", "3 д"],
] as const)("%i ms ahead in %s reads %s", (ms, language, text) => {
  expect(compactIn(at(ms), NOW, language)).toBe(text);
});

it.each([
  ["an active schedule shows its next run", row(), { type: "time", text: "2h" }],
  [
    "a failed run replaces the time while the task stays active",
    row({ lastOutcome: "failed" }),
    { type: "failed" },
  ],
  ["a missed slot keeps the time", row({ lastOutcome: "missed" }), { type: "time", text: "2h" }],
  [
    "a webhook task listens",
    row({ schedule: { type: "webhook", signature: null }, nextRunAt: null }),
    { type: "live" },
  ],
  ["a watcher polled lately", watcher(), { type: "live" }],
  ["a watcher whose last poll is stale", watcher({ lastRunAt: at(-11 * 60_000) }), null],
  ["a watcher whose last poll failed", watcher({ lastOutcome: "failed" }), { type: "failed" }],
  ["a watcher not polled yet", watcher({ lastRunAt: null, lastOutcome: null }), null],
  ["paused by the owner", row({ status: "paused", pausedBy: "user" }), null],
  [
    "a watcher that lost its sign-in",
    watcher({ status: "paused", pausedBy: "sign_in" }),
    { type: "reason", text: "sign in again" },
  ],
  [
    "a capped bot",
    row({ status: "paused", pausedBy: "cap" }),
    { type: "reason", text: "daily limit" },
  ],
  [
    "a policy block",
    row({ status: "paused", pausedBy: "policy" }),
    { type: "reason", text: "blocked" },
  ],
  ["done", row({ status: "done", nextRunAt: null, lastOutcome: "ok" }), null],
  [
    "autopilot shows the time to its end",
    row({ kind: "desk", schedule: null, nextRunAt: null, expiresAt: at(3 * 86_400_000) }),
    { type: "time", text: "3d" },
  ],
] as const)("chip: %s", (_name, automation, chip) => {
  expect(automationChip(automation, NOW)).toEqual(chip);
});

it("groups rows by status in list order and counts the active ones", () => {
  const rows = [
    row({ id: "a" }),
    row({ id: "b", status: "done" }),
    watcher({ id: "c", status: "paused", pausedBy: "sign_in" }),
    row({ id: "d", lastOutcome: "failed" }),
    row({ id: "e", status: "done" }),
  ];
  const groups = groupAutomations(rows);
  expect({
    active: groups.active.map((a) => a.id),
    paused: groups.paused.map((a) => a.id),
    done: groups.done.map((a) => a.id),
  }).toEqual({ active: ["a", "d"], paused: ["c"], done: ["b", "e"] });
  expect(activeCount(rows, "en")).toBe("2 active");
  expect(activeCount(rows, "uk")).toBe("2 активні");
  expect(activeCount(rows, "ru")).toBe("2 активные");
});
