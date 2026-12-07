/**
 * One list over what already runs on its own: bot schedules, connection watchers and Telegram
 * autopilot. Nothing here is stored as an automation; each row is projected from its owner, and
 * actions go back to it.
 */
import * as Schema from "effect/Schema";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "./auth.ts";
import { IsoDateTime, ThreadId } from "./baseSchemas.ts";
import { ConnectionKind } from "./connections.ts";
import { ScheduledTaskSchedule } from "./scheduledTask.ts";

export const AutomationKind = Schema.Literals(["schedule", "watch", "desk"]);
export type AutomationKind = typeof AutomationKind.Type;

export const AutomationStatus = Schema.Literals(["active", "paused", "done"]);
export type AutomationStatus = typeof AutomationStatus.Type;

/** Who stopped a paused row: only `user` is undone with Resume. */
export const AutomationPausedBy = Schema.Literals(["user", "cap", "policy", "sign_in"]);
export type AutomationPausedBy = typeof AutomationPausedBy.Type;

export const AutomationOutcome = Schema.Literals(["ok", "failed", "missed"]);
export type AutomationOutcome = typeof AutomationOutcome.Type;

/** `task:<scheduledTaskId>`, `watch:<connectionKind>` or `desk:<telegramAccountKey>`. */
export const Automation = Schema.Struct({
  id: Schema.String,
  kind: AutomationKind,
  title: Schema.String,
  botThreadId: Schema.NullOr(ThreadId),
  /** Schedules only: what each run is asked to do. */
  prompt: Schema.NullOr(Schema.String),
  /** Schedules only. */
  schedule: Schema.NullOr(ScheduledTaskSchedule),
  /** Watchers only. */
  connection: Schema.NullOr(ConnectionKind),
  status: AutomationStatus,
  pausedBy: Schema.NullOr(AutomationPausedBy),
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastOutcome: Schema.NullOr(AutomationOutcome),
  lastOutput: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  /** The thread the last run happened in, when it still exists. */
  lastThreadId: Schema.NullOr(ThreadId),
  expiresAt: Schema.NullOr(IsoDateTime),
  running: Schema.Boolean,
  /** Telegram autopilot only: its replies over the last 24 hours. */
  desk: Schema.optionalKey(
    Schema.Struct({ sent: Schema.Int, held: Schema.Int, offline: Schema.Int }),
  ),
});
export type Automation = typeof Automation.Type;

export const AutomationAction = Schema.Literals(["pause", "resume", "run", "delete"]);
export type AutomationAction = typeof AutomationAction.Type;

export const AutomationList = Schema.Struct({
  automations: Schema.Array(Automation),
});
export type AutomationList = typeof AutomationList.Type;

export const AUTOMATIONS_ENDPOINTS = {
  list: {
    path: "/api/automations/list",
    payload: Schema.Struct({}),
    success: AutomationList,
    scope: AuthOrchestrationReadScope,
  },
  act: {
    path: "/api/automations/act",
    payload: Schema.Struct({ id: Schema.String, action: AutomationAction }),
    success: Schema.Struct({}),
    scope: AuthOrchestrationOperateScope,
  },
} as const;
