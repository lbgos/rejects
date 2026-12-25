import { assert, it } from "@effect/vitest";
import {
  type BotSummary,
  type ConnectionView,
  ProjectId,
  ProviderInstanceId,
  SCHEDULED_TASK_MISSED_RUN,
  SCHEDULED_TASK_MISSED_WHILE_OFF,
  type ScheduledTask,
  ScheduledTaskId,
  type TgAccount,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as BotStore from "../bots/BotStore.ts";
import * as Connections from "../connections/Connections.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { Automations, deskRow, layer, scheduleRow, watchRow } from "./Automations.ts";

const bot = ThreadId.make("bot:home");

const task = (fields: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id: ScheduledTaskId.make("scheduled-task:rent"),
  title: "Rent reminder",
  prompt: "Remind me about rent.",
  enabled: true,
  schedule: { type: "fixed_time", timeOfDay: "09:00" },
  projectId: ProjectId.make("project:bots"),
  threadId: bot,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "haiku" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "agent",
  creationSource: "mcp",
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  nextRunAt: "2026-12-01T07:00:00.000Z",
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
  ...fields,
});

const view = (fields: Partial<ConnectionView> = {}): ConnectionView => ({
  kind: "gmail",
  status: "connected",
  account: "me@example.com",
  fields: [],
  connectedAt: "2026-11-01T00:00:00.000Z",
  lastUsedAt: null,
  error: null,
  watch: true,
  model: null,
  vip: [],
  bots: [bot],
  watchedAt: "2026-11-30T09:00:00.000Z",
  watchError: null,
  ...fields,
});

it.each([
  [
    "a policy block, even while off",
    task({ blockedByPolicy: "No webhooks.", enabled: false }),
    false,
    ["paused", "policy", null],
  ],
  [
    "a switched-off task",
    task({ enabled: false, nextRunAt: null }),
    false,
    ["paused", "user", null],
  ],
  ["a capped bot's task", task(), true, ["paused", "cap", null]],
  [
    "a one-time task that ran",
    task({
      schedule: { type: "once", runAt: "2026-11-29T09:00:00Z" },
      nextRunAt: null,
      lastRunStatus: "succeeded",
    }),
    false,
    ["done", null, "ok"],
  ],
  [
    "a task past its end",
    task({ nextRunAt: null, expiresAt: "2026-11-29T00:00:00.000Z" }),
    false,
    ["done", null, null],
  ],
  [
    "a webhook task, which has no next run",
    task({ schedule: { type: "webhook", signature: null }, nextRunAt: null }),
    false,
    ["active", null, null],
  ],
  [
    "a webhook task past its end",
    task({
      schedule: { type: "webhook", signature: null },
      nextRunAt: null,
      expiresAt: "2026-11-29T00:00:00.000Z",
    }),
    false,
    ["done", null, null],
  ],
  [
    "a recurring task whose last run failed",
    task({ lastRunStatus: "failed", lastRunError: "Provider down." }),
    false,
    ["active", null, "failed"],
  ],
  [
    "a missed slot",
    task({ lastRunStatus: "failed", lastRunError: SCHEDULED_TASK_MISSED_RUN }),
    false,
    ["active", null, "missed"],
  ],
  [
    "a slot missed while bots were off",
    task({ lastRunStatus: "failed", lastRunError: SCHEDULED_TASK_MISSED_WHILE_OFF }),
    false,
    ["active", null, "missed"],
  ],
] as const)("a schedule row: %s", (_name, scheduled, capped, expected) => {
  const row = scheduleRow(
    scheduled,
    { botThreadId: bot, capped, lastThreadId: null },
    DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
  );
  assert.deepEqual<ReadonlyArray<string | null>>(
    [row.status, row.pausedBy, row.lastOutcome],
    expected,
  );
});

it.each([
  ["never connected", view({ status: "setup" }), null],
  ["read by no bot", view({ bots: [] }), null],
  ["watching switched off", view({ watch: false }), ["paused", "user", "ok"]],
  ["the connection paused", view({ status: "paused" }), ["paused", "user", "ok"]],
  ["signed out", view({ status: "error", error: "Token revoked." }), ["paused", "sign_in", "ok"]],
  ["polling", view(), ["active", null, "ok"]],
  ["its last poll failed", view({ watchError: "Timed out." }), ["active", null, "failed"]],
  ["not polled yet", view({ watchedAt: null }), ["active", null, null]],
] as const)("a watch row: %s", (_name, connection, expected) => {
  const row = watchRow(connection);
  assert.deepEqual<ReadonlyArray<string | null> | null>(
    row && [row.status, row.pausedBy, row.lastOutcome],
    expected,
  );
});

const NOW = Date.parse("2026-12-03T09:00:00.000Z");
const deskAccount = (autopilot: TgAccount["autopilot"]): TgAccount => ({
  key: "desk",
  role: "desk",
  userId: 1,
  name: "Садок Сонечко",
  username: null,
  phoneTail: null,
  status: "connected",
  error: null,
  paused: false,
  connectedAt: null,
  botThreadId: bot,
  autopilot,
});
const pilot = (until: string | null, paused = false) => ({
  until,
  paused,
  holding: "",
  fallbackMinutes: 180,
});

it.each([
  ["a read-only account", deskAccount(null), null],
  ["autopilot never set", deskAccount(pilot(null)), null],
  ["on until January", deskAccount(pilot("2027-01-20T10:00:00.000Z")), ["active", null]],
  ["paused by her", deskAccount(pilot("2027-01-20T10:00:00.000Z", true)), ["paused", "user"]],
  ["ended exactly now", deskAccount(pilot("2026-12-03T09:00:00.000Z")), ["done", null]],
] as const)("a desk row: %s", (_name, account, expected) => {
  const row = deskRow(
    account,
    { sent: 4, held: 2, offline: 1, heldCards: [{ chatTitle: "Оксана", held: "offline" }] },
    NOW,
    "en",
  );
  assert.deepEqual<ReadonlyArray<string | null> | null>(
    row && [row.status, row.pausedBy],
    expected,
  );
  // The digest's own lines, as spec §3 asks for the row's last output.
  if (row !== null)
    assert.deepEqual(
      [row.expiresAt, row.desk, row.lastOutput],
      [
        account.autopilot?.until,
        { sent: 4, held: 2, offline: 1 },
        [
          "Autopilot, last 24 hours: 4 sent, 2 left to you.",
          "1 of them because the safety check was offline.",
          "• Оксана: The safety check was offline.",
        ].join("\n"),
      ],
    );
});

const withAutomations = <A, E>(
  body: (calls: Ref.Ref<ReadonlyArray<string>>) => Effect.Effect<A, E, Automations>,
  fixtures: {
    readonly tasks?: ReadonlyArray<ScheduledTask>;
    readonly bots?: ReadonlyArray<Pick<BotSummary, "threadId" | "tokensToday" | "dailyTokenCap">>;
    readonly connections?: ReadonlyArray<ConnectionView>;
  } = {},
) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (all) => [...all, call]);
    const dependencies = Layer.mergeAll(
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        list: () => Effect.succeed({ tasks: fixtures.tasks ?? [] }),
        setEnabled: ({ id, enabled }) =>
          record(`setEnabled ${id} ${enabled}`).pipe(Effect.as({ task: task() })),
        runNow: ({ id }) =>
          record(`runNow ${id}`).pipe(Effect.as({ task: task(), threadId: null })),
        delete: ({ id }) => record(`delete ${id}`).pipe(Effect.as({ id })),
      }),
      Layer.mock(Connections.Connections)({
        state: Effect.succeed({
          available: true,
          redirectUri: null,
          connections: fixtures.connections ?? [],
          accounts: [],
          loginRequests: [],
          secrets: [],
          audit: [],
          alerts: [],
        }),
        settings: ({ kind, watch }) => record(`watch ${kind} ${watch}`),
      }),
      Layer.mock(BotStore.BotStore)({
        list: Effect.succeed((fixtures.bots ?? []) as ReadonlyArray<BotSummary>),
        lastWake: (taskId) =>
          Effect.succeed(
            taskId === "scheduled-task:rent"
              ? {
                  threadId: ThreadId.make("bot-wake:rent"),
                  botThreadId: bot,
                  taskId,
                  title: "Rent reminder",
                  startedAt: 0,
                }
              : undefined,
          ),
      }),
    );
    return yield* body(calls).pipe(Effect.provide(layer.pipe(Layer.provide(dependencies))));
  });

it.effect.each([
  ["task:scheduled-task:rent", "pause", "setEnabled scheduled-task:rent false"],
  ["task:scheduled-task:rent", "resume", "setEnabled scheduled-task:rent true"],
  ["task:scheduled-task:rent", "run", "runNow scheduled-task:rent"],
  ["task:scheduled-task:rent", "delete", "delete scheduled-task:rent"],
  ["watch:gmail", "pause", "watch gmail false"],
  ["watch:gmail", "resume", "watch gmail true"],
  ["watch:gmail", "delete", "A watcher goes away when its account is disconnected."],
  ["watch:gmail", "run", "A watcher checks on its own."],
  ["watch:telegram", "pause", "That automation does not exist."],
  ["scheduled-task:rent", "pause", "That automation does not exist."],
] as const)("%s %s goes to its owner: %s", ([id, action, expected]) =>
  withAutomations((calls) =>
    Effect.gen(function* () {
      const automations = yield* Automations;
      const refused = yield* automations.act({ id, action }).pipe(Effect.flip, Effect.option);
      const outcome = refused._tag === "Some" ? [refused.value.message] : yield* Ref.get(calls);
      assert.deepEqual(outcome, [expected]);
    }),
  ),
);

it.effect("lists bot schedules with their wake, other tasks and watchers", () =>
  withAutomations(
    () =>
      Effect.gen(function* () {
        const { automations } = yield* (yield* Automations).list;
        assert.deepEqual(
          automations.map((row) => [row.id, row.status, row.botThreadId, row.lastThreadId]),
          [
            ["task:scheduled-task:rent", "paused", bot, "bot-wake:rent"],
            ["task:scheduled-task:review", "active", null, null],
            ["watch:gmail", "active", bot, null],
          ],
        );
      }),
    {
      tasks: [
        task(),
        task({
          id: ScheduledTaskId.make("scheduled-task:review"),
          threadId: null,
          threadMode: "new_thread",
        }),
      ],
      bots: [{ threadId: bot, tokensToday: 200_000, dailyTokenCap: 200_000 }],
      connections: [view(), view({ kind: "slack", status: "setup" })],
    },
  ),
);
