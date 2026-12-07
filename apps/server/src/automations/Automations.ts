/** Projects what already runs on its own into one list, and routes each action to the row's owner. */
import {
  type Automation,
  type AutomationAction,
  type AutomationList,
  CONNECTION_LABEL,
  type ConnectionView,
  SCHEDULED_TASK_MISSED_RUN,
  type ScheduledTask,
  ScheduledTaskId,
  type ThreadId,
  isConnectionKind,
  scheduledTaskThreadMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as BotStore from "../bots/BotStore.ts";
import * as Connections from "../connections/Connections.ts";
import { hasExpired } from "../scheduledTasks/Schedule.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";

export class AutomationsError extends Schema.TaggedError<AutomationsError>()("AutomationsError", {
  message: Schema.String,
}) {}

/**
 * First match wins. `paused` is only for what the owner has to fix: a recurring task that failed
 * stays active with its failure, and its next run tries again.
 */
function scheduleStatus(
  task: Pick<ScheduledTask, "blockedByPolicy" | "enabled" | "schedule" | "nextRunAt" | "expiresAt">,
  capped: boolean,
  now: DateTime.DateTime,
): Pick<Automation, "status" | "pausedBy"> {
  if (task.blockedByPolicy !== undefined) return { status: "paused", pausedBy: "policy" };
  if (!task.enabled) return { status: "paused", pausedBy: "user" };
  if (capped) return { status: "paused", pausedBy: "cap" };
  // Webhook tasks never get a null next run, so their end has to be read directly.
  if (hasExpired(task.expiresAt, now)) return { status: "done", pausedBy: null };
  if (task.schedule.type !== "webhook" && task.nextRunAt === null)
    return { status: "done", pausedBy: null };
  return { status: "active", pausedBy: null };
}

export function scheduleRow(
  task: ScheduledTask,
  owner: {
    readonly botThreadId: ThreadId | null;
    readonly capped: boolean;
    readonly lastThreadId: ThreadId | null;
  },
  now: DateTime.DateTime,
): Automation {
  return {
    id: `task:${task.id}`,
    kind: "schedule",
    title: task.title,
    botThreadId: owner.botThreadId,
    prompt: task.prompt,
    schedule: task.schedule,
    connection: null,
    ...scheduleStatus(task, owner.capped, now),
    nextRunAt: task.nextRunAt,
    lastRunAt: task.lastRunAt,
    lastOutcome:
      task.lastRunStatus === "succeeded"
        ? "ok"
        : task.lastRunStatus === "failed"
          ? task.lastRunError === SCHEDULED_TASK_MISSED_RUN
            ? "missed"
            : "failed"
          : null,
    lastOutput: task.lastRunOutput ?? null,
    lastError: task.lastRunError,
    lastThreadId: owner.lastThreadId,
    expiresAt: task.expiresAt ?? null,
    running: task.lastRunStatus === "running",
  };
}

/** A connection that was never connected, or that no bot reads, has no watcher to show. */
export function watchRow(view: ConnectionView): Automation | null {
  const holder = view.bots[0];
  if (view.status === "setup" || holder === undefined) return null;
  const pausedBy =
    !view.watch || view.status === "paused" ? "user" : view.status === "error" ? "sign_in" : null;
  return {
    id: `watch:${view.kind}`,
    kind: "watch",
    title: CONNECTION_LABEL[view.kind],
    botThreadId: holder,
    prompt: null,
    schedule: null,
    connection: view.kind,
    status: pausedBy === null ? "active" : "paused",
    pausedBy,
    nextRunAt: null,
    lastRunAt: view.watchedAt,
    lastOutcome: view.watchedAt === null ? null : view.watchError === null ? "ok" : "failed",
    lastOutput: null,
    lastError: view.watchError ?? view.error,
    lastThreadId: null,
    expiresAt: null,
    running: false,
  };
}

export class Automations extends Context.Service<
  Automations,
  {
    readonly list: Effect.Effect<AutomationList, AutomationsError>;
    readonly act: (input: {
      readonly id: string;
      readonly action: AutomationAction;
    }) => Effect.Effect<void, AutomationsError>;
  }
>()("t3/automations/Automations") {}

const make = Effect.gen(function* () {
  const tasks = yield* ScheduledTaskService.ScheduledTaskService;
  const connections = yield* Connections.Connections;
  const bots = yield* BotStore.BotStore;
  const fail = (error: { readonly message: string }) =>
    new AutomationsError({ message: error.message });

  const list = Effect.gen(function* () {
    const listed = yield* tasks.list().pipe(Effect.mapError(fail));
    const summaries = yield* bots.list.pipe(Effect.orElseSucceed(() => []));
    const state = yield* connections.state;
    const now = yield* DateTime.now;
    const schedules = yield* Effect.forEach(listed.tasks, (task) =>
      Effect.gen(function* () {
        const bot = summaries.find((summary) => summary.threadId === task.threadId);
        // A bot's run is a wake in a thread of its own; other bound tasks run in their thread.
        const lastThreadId = bot
          ? ((yield* bots.lastWake(task.id))?.threadId ?? null)
          : scheduledTaskThreadMode(task) === "new_thread"
            ? null
            : task.threadId;
        return scheduleRow(
          task,
          {
            botThreadId: bot?.threadId ?? null,
            capped: bot !== undefined && bot.tokensToday >= bot.dailyTokenCap,
            lastThreadId,
          },
          now,
        );
      }),
    );
    const watchers = state.connections.flatMap((view) => {
      const row = watchRow(view);
      return row === null ? [] : [row];
    });
    return { automations: [...schedules, ...watchers] };
  }).pipe(Effect.withSpan("Automations.list"));

  const act = Effect.fn("Automations.act")(function* (input: {
    readonly id: string;
    readonly action: AutomationAction;
  }) {
    const separator = input.id.indexOf(":");
    const owner = input.id.slice(0, separator);
    const key = input.id.slice(separator + 1);
    if (separator > 0 && owner === "task") {
      const id = ScheduledTaskId.make(key);
      if (input.action === "run")
        return yield* tasks.runNow({ id }).pipe(Effect.mapError(fail), Effect.asVoid);
      if (input.action === "delete")
        return yield* tasks.delete({ id }).pipe(Effect.mapError(fail), Effect.asVoid);
      return yield* tasks
        .setEnabled({ id, enabled: input.action === "resume" })
        .pipe(Effect.mapError(fail), Effect.asVoid);
    }
    if (separator > 0 && owner === "watch" && isConnectionKind(key)) {
      if (input.action === "delete")
        return yield* new AutomationsError({
          message: "A watcher goes away when its account is disconnected.",
        });
      if (input.action === "run")
        return yield* new AutomationsError({ message: "A watcher checks on its own." });
      return yield* connections
        .settings({ kind: key, watch: input.action === "resume" })
        .pipe(Effect.mapError(fail));
    }
    return yield* new AutomationsError({ message: "That automation does not exist." });
  });

  return Automations.of({ list, act });
});

export const layer = Layer.effect(Automations, make);
