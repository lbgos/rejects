import {
  type Automation,
  type AutomationPausedBy,
  CONNECTION_LABEL,
  CONNECTION_WATCH_EVERY_MS,
} from "@t3tools/contracts";
import { botScheduleLabel } from "../bots/presentation";
import { pluralIn, t, tIn, uiLanguage, uiLocales, type UiLanguage, type UiText } from "../i18n";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The time to a run in its largest whole unit: `5m`, `2h`, `3d`. */
export function compactIn(
  iso: string,
  now = Date.now(),
  language: UiLanguage = uiLanguage,
): string {
  const ms = Date.parse(iso) - now;
  if (ms < MINUTE_MS) return tIn(language, "<1m");
  const minutes = Math.round(ms / MINUTE_MS);
  if (minutes < 60) return tIn(language, "{minutes}m", { minutes });
  const hours = Math.round(ms / HOUR_MS);
  if (hours < 24) return tIn(language, "{hours}h", { hours });
  return tIn(language, "{days}d", { days: Math.round(ms / DAY_MS) });
}

const PAUSE_REASON: Record<Exclude<AutomationPausedBy, "user">, UiText> = {
  sign_in: "sign in again",
  cap: "daily limit",
  policy: "blocked",
};

export type AutomationChip =
  | { readonly type: "time"; readonly text: string }
  | { readonly type: "live" }
  | { readonly type: "failed" }
  | { readonly type: "reason"; readonly text: string };

/**
 * A watcher is live only while its polls keep landing: the last one succeeded within two
 * intervals. A webhook task listens whenever it is active.
 */
function isLive(automation: Automation, now = Date.now()): boolean {
  if (automation.kind === "schedule") return automation.schedule?.type === "webhook";
  return (
    automation.lastOutcome === "ok" &&
    automation.lastRunAt !== null &&
    now - Date.parse(automation.lastRunAt) <= 2 * CONNECTION_WATCH_EVERY_MS
  );
}

/** The one thing a row says at its end. A paused row the owner switched off needs no reason. */
export function automationChip(automation: Automation, now = Date.now()): AutomationChip | null {
  if (automation.status === "done") return null;
  if (automation.status === "paused")
    return automation.pausedBy === null || automation.pausedBy === "user"
      ? null
      : { type: "reason", text: t(PAUSE_REASON[automation.pausedBy]) };
  if (automation.lastOutcome === "failed") return { type: "failed" };
  // Autopilot shows how long it still runs.
  if (automation.kind === "desk")
    return automation.expiresAt === null
      ? null
      : { type: "time", text: compactIn(automation.expiresAt, now) };
  if (automation.kind === "watch" || automation.schedule?.type === "webhook")
    return isLive(automation, now) ? { type: "live" } : null;
  return automation.nextRunAt === null
    ? null
    : { type: "time", text: compactIn(automation.nextRunAt, now) };
}

export interface AutomationGroups {
  readonly active: ReadonlyArray<Automation>;
  readonly paused: ReadonlyArray<Automation>;
  readonly done: ReadonlyArray<Automation>;
}

export function groupAutomations(automations: ReadonlyArray<Automation>): AutomationGroups {
  return {
    active: automations.filter((a) => a.status === "active"),
    paused: automations.filter((a) => a.status === "paused"),
    done: automations.filter((a) => a.status === "done"),
  };
}

export function activeCount(automations: ReadonlyArray<Automation>, language = uiLanguage) {
  return pluralIn(language, automations.filter((a) => a.status === "active").length, {
    en: ["{count} active", "{count} active"],
    uk: ["{count} активна", "{count} активні", "{count} активних"],
    ru: ["{count} активная", "{count} активные", "{count} активных"],
  });
}

export function automationTitle(automation: Automation): string {
  if (automation.kind === "desk") return t("Autopilot: {name}", { name: automation.title });
  return automation.connection === null
    ? automation.title
    : t("{connection} watch", { connection: CONNECTION_LABEL[automation.connection] });
}

/** Autopilot's last day: replies it sent and replies it left to the owner. */
export function deskCounts(automation: Automation): string | null {
  if (automation.desk === undefined) return null;
  return t("{sent} sent · {held} left to you", automation.desk);
}

export function whenLabel(automation: Automation): string {
  if (automation.kind === "desk") return t("Answers parents in Auto chats");
  if (automation.schedule !== null) return botScheduleLabel(automation.schedule);
  return t("Every {minutes} min", { minutes: CONNECTION_WATCH_EVERY_MS / MINUTE_MS });
}

const clock = (at: number) =>
  new Date(at).toLocaleTimeString(uiLocales, { hour: "2-digit", minute: "2-digit", hour12: false });

/** A time today, otherwise the day. */
function shortWhen(iso: string, now = Date.now()): string {
  const at = Date.parse(iso);
  return new Date(at).toDateString() === new Date(now).toDateString()
    ? clock(at)
    : new Date(at).toLocaleDateString(uiLocales, { day: "numeric", month: "short" });
}

const OUTCOME_WORD = { ok: "ok", failed: "failed", missed: "missed" } as const satisfies Record<
  NonNullable<Automation["lastOutcome"]>,
  UiText
>;

export function lastRunSummary(automation: Automation, now = Date.now()): string | null {
  if (automation.running) return t("running");
  if (automation.lastRunAt === null || automation.lastOutcome === null) return null;
  return `${t(OUTCOME_WORD[automation.lastOutcome])} ${shortWhen(automation.lastRunAt, now)}`;
}

/** The row's second line: when it runs, whose it is, how the last run went. */
export function automationSummary(
  automation: Automation,
  botName: string | undefined,
  now = Date.now(),
): string {
  return [whenLabel(automation), botName, deskCounts(automation) ?? lastRunSummary(automation, now)]
    .filter((part) => part !== undefined && part !== null && part !== "")
    .join(" · ");
}
