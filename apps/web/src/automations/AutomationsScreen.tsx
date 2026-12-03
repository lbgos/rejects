import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type Automation,
  type AutomationAction,
  AUTOMATIONS_ENDPOINTS,
  type BotSummary,
  type EnvironmentId,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { ChevronLeftIcon, ChevronRightIcon, PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { rememberBackPage } from "../bots/backPage";
import { EdgeSwipeBack } from "../bots/EdgeSwipeBack";
import { botRequest } from "../bots/http";
import {
  ACTION_ROW,
  EMPTY_NOTE,
  ROW_META,
  ROW_TEXT,
  SECTION_HEADER,
  SHEET_LIST,
} from "../bots/panelStyles";
import { formatWakeIn } from "../bots/presentation";
import { useBots } from "../bots/state";
import { closeBotPanel } from "../bots/ui";
import { Button } from "../components/ui/button";
import { useSidebar } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { useComposerDraftStore } from "../composerDraftStore";
import { failed } from "../connections/rows";
import { t, uiLocales } from "../i18n";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { cn } from "../lib/utils";
import { readLocalApi } from "../localApi";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { usePreparedConnection } from "../state/session";
import {
  type AutomationChip,
  automationChip,
  automationSummary,
  automationTitle,
  deskCounts,
  groupAutomations,
  lastRunSummary,
  whenLabel,
} from "./format";

/** The last list per environment, so a remount draws it at once. */
const lastLists = new Map<EnvironmentId, ReadonlyArray<Automation>>();

const readAutomations = (environmentId: EnvironmentId) =>
  botRequest(environmentId, AUTOMATIONS_ENDPOINTS.list, {}).then(({ automations }) => {
    lastLists.set(environmentId, automations);
    return automations;
  });

const REFRESH_MS = 30_000;

/** `visible` false keeps the last list and stops the timer (a hidden tab in BotTabHost). */
export function useAutomations(environmentId: EnvironmentId, visible = true) {
  const [automations, setAutomations] = useState(() => lastLists.get(environmentId) ?? null);
  const connected = Option.isSome(usePreparedConnection(environmentId));
  // Every schedule change already reaches this stream, so the list follows it without one of its own.
  const tasksAt = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  ).dataUpdatedAt;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server's list on open, when the live task list moves, and every 30 s while shown
  useEffect(() => {
    if (!connected) return;
    let current = true;
    const load = () =>
      void readAutomations(environmentId).then(
        (next) => current && setAutomations(next),
        () => undefined,
      );
    load();
    const timer = visible
      ? window.setInterval(() => document.visibilityState === "visible" && load(), REFRESH_MS)
      : undefined;
    return () => {
      current = false;
      window.clearInterval(timer);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a move in the live task list reloads the automations
  }, [environmentId, connected, visible, tasksAt]);
  const refresh = () => readAutomations(environmentId).then(setAutomations, () => undefined);
  return { automations, refresh };
}

const act = (environmentId: EnvironmentId, automation: Automation, action: AutomationAction) =>
  botRequest(environmentId, AUTOMATIONS_ENDPOINTS.act, { id: automation.id, action });

/** A bot makes and edits schedules from its chat: the composer opens with the request started. */
function useOpenChat(environmentId: EnvironmentId) {
  const navigate = useNavigate();
  const phone = useMediaQuery("max-md");
  return (threadId: ThreadId, text: string) => {
    // On a phone the bot's panel is a sheet over that same chat; close it onto the composer.
    if (phone) closeBotPanel();
    useComposerDraftStore.getState().setPrompt(scopeThreadRef(environmentId, threadId), text);
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  };
}

const mainBotOf = (bots: ReadonlyArray<BotSummary>) => bots.find((bot) => bot.main) ?? bots[0];

function emptyNote(bot: BotSummary | undefined) {
  return bot
    ? t("No schedules. Ask {bot} to create one.", { bot: bot.name })
    : t("No schedules. Ask the bot to create one.");
}

function ChipView({ chip }: { chip: AutomationChip }) {
  if (chip.type === "live")
    return (
      <span className={cn("flex shrink-0 items-center gap-1.5", ROW_META)}>
        <span aria-hidden data-holiday-dot="fir" className="size-1.5 rounded-full bg-success" />
        {t("live")}
      </span>
    );
  return (
    <span
      className={cn(
        "shrink-0",
        ROW_META,
        chip.type === "failed" && "text-destructive-foreground",
        chip.type === "reason" && "text-warning-foreground",
      )}
    >
      {chip.type === "failed" ? t("failed") : chip.text}
    </span>
  );
}

function AutomationRow({
  automation,
  botName,
  selected,
  onOpen,
}: {
  automation: Automation;
  botName: string | undefined;
  selected: boolean;
  onOpen: () => void;
}) {
  const chip = automationChip(automation);
  return (
    <button
      type="button"
      data-automation-row={automation.id}
      aria-current={selected || undefined}
      onClick={onOpen}
      className={cn(
        "flex w-full min-w-0 items-center gap-3 px-4 py-2.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-md:px-5 max-md:hover:bg-transparent",
        selected && "bg-accent",
      )}
    >
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate", ROW_TEXT)}>{automationTitle(automation)}</span>
        <span className={cn("block truncate", ROW_META)}>
          {automationSummary(automation, botName)}
        </span>
      </span>
      {chip ? <ChipView chip={chip} /> : null}
      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground md:hidden" />
    </button>
  );
}

/** Active, then Paused, then Done, which stays folded until opened. */
function AutomationList({
  environmentId,
  automations,
  selectedId,
  onOpen,
  showBot = true,
}: {
  environmentId: EnvironmentId;
  automations: ReadonlyArray<Automation>;
  selectedId: string | null;
  onOpen: (automation: Automation) => void;
  showBot?: boolean;
}) {
  const bots = useBots(environmentId);
  const [doneOpen, setDoneOpen] = useState(false);
  const groups = groupAutomations(automations);
  const rows = (list: ReadonlyArray<Automation>) => (
    <ul className={SHEET_LIST}>
      {list.map((automation) => (
        <li key={automation.id}>
          <AutomationRow
            automation={automation}
            botName={
              showBot
                ? bots.find((bot) => bot.threadId === automation.botThreadId)?.name
                : undefined
            }
            selected={automation.id === selectedId}
            onOpen={() => onOpen(automation)}
          />
        </li>
      ))}
    </ul>
  );
  const showDone = doneOpen || groups.done.some((automation) => automation.id === selectedId);
  return (
    <div data-automation-list>
      {groups.active.length > 0 ? (
        <section>
          <h2 className={SECTION_HEADER}>{t("Active")}</h2>
          {rows(groups.active)}
        </section>
      ) : null}
      {groups.paused.length > 0 ? (
        <section>
          <h2 className={SECTION_HEADER}>{t("Paused")}</h2>
          {rows(groups.paused)}
        </section>
      ) : null}
      {groups.done.length > 0 ? (
        <section>
          <h2 className={SECTION_HEADER}>
            <button
              type="button"
              aria-expanded={showDone}
              className="flex items-center gap-1 outline-none focus-visible:underline"
              onClick={() => setDoneOpen(!showDone)}
            >
              {t("Done ({count})", { count: groups.done.length })}
              <ChevronRightIcon className={cn("size-3.5", showDone && "rotate-90")} />
            </button>
          </h2>
          {showDone ? rows(groups.done) : null}
        </section>
      ) : null}
    </div>
  );
}

const DETAIL_ROW =
  "grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-4 py-2.5 max-md:grid-cols-[6rem_minmax(0,1fr)] max-md:px-5 max-md:py-3";
const DETAIL_LABEL = "text-muted-foreground";

const endLabel = (iso: string) =>
  new Date(iso).toLocaleString(uiLocales, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

/** Four facts and the actions on them. Changes go through the bot's chat, never a form here. */
function AutomationDetail({
  environmentId,
  automation,
  onChanged,
  onDeleted,
}: {
  environmentId: EnvironmentId;
  automation: Automation;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const bots = useBots(environmentId);
  const navigate = useNavigate();
  const openChat = useOpenChat(environmentId);
  const [busy, setBusy] = useState(false);
  const owner = bots.find((bot) => bot.threadId === automation.botThreadId);
  const title = automationTitle(automation);
  const run = (action: AutomationAction) => {
    setBusy(true);
    act(environmentId, automation, action)
      .then(onChanged, failed)
      .finally(() => setBusy(false));
  };
  const remove = async () => {
    const confirmed = await (readLocalApi()?.dialogs.confirm(t("Delete {name}?", { name: title }), {
      variant: "destructive",
      confirmLabel: t("Delete"),
    }) ?? Promise.resolve(false));
    if (confirmed) act(environmentId, automation, "delete").then(onDeleted, failed);
  };
  // A watcher's settings live on its connection, autopilot's on its Telegram account; a task no
  // bot owns is edited in the full form.
  const change = () => {
    if (automation.kind === "desk")
      void navigate({ to: "/connections", search: { tg: automation.id.slice("desk:".length) } });
    else if (automation.connection !== null)
      void navigate({ to: "/connections", search: { connector: automation.connection } });
    else if (owner) openChat(owner.threadId, t('Change "{title}": ', { title: automation.title }));
    else
      void navigate({
        to: "/settings/scheduled-tasks",
        search: {
          environmentId,
          taskId: ScheduledTaskId.make(automation.id.slice("task:".length)),
        },
      });
  };
  const next =
    automation.status === "active" && automation.nextRunAt !== null
      ? t("next {time}", { time: formatWakeIn(automation.nextRunAt) })
      : null;
  const last = lastRunSummary(automation);
  const canRun = automation.kind === "schedule" && automation.schedule?.type !== "webhook";
  return (
    <div data-automation-detail className={ROW_TEXT}>
      <h2 className="truncate px-4 pt-5 pb-2 text-base font-semibold max-md:hidden">{title}</h2>
      <ul className={SHEET_LIST}>
        <li className={DETAIL_ROW}>
          <span className={DETAIL_LABEL}>{t("When")}</span>
          <span className="break-words">
            {whenLabel(automation)}
            {next ? ` · ${next}` : null}
          </span>
        </li>
        <li className={DETAIL_ROW}>
          <span className={DETAIL_LABEL}>{t("Does")}</span>
          <span className="line-clamp-6 break-words whitespace-pre-wrap">
            {automation.prompt ??
              (automation.kind === "desk"
                ? t(
                    "Answers routine parent messages from your notes. Everything else waits for you.",
                  )
                : t("Tells you about important new messages."))}
          </span>
        </li>
        <li className={DETAIL_ROW}>
          <span className={DETAIL_LABEL}>{t("Last run")}</span>
          <span className="flex min-w-0 flex-col gap-1">
            {/* Autopilot's last output is the digest, which already opens with its counts. */}
            {automation.kind === "desk" && automation.lastOutput ? null : (
              <span
                className={cn(automation.lastOutcome === "failed" && "text-destructive-foreground")}
              >
                {deskCounts(automation) ?? last ?? t("Not yet")}
              </span>
            )}
            {automation.lastOutcome === "failed" && automation.lastError ? (
              <span className="break-words text-muted-foreground">{automation.lastError}</span>
            ) : null}
            {automation.lastOutput ? (
              <span className="break-words whitespace-pre-wrap">{automation.lastOutput}</span>
            ) : null}
            {automation.lastThreadId ? (
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId: automation.lastThreadId }}
                className="text-bot-action"
              >
                {t("Open the run")}
              </Link>
            ) : null}
          </span>
        </li>
        {automation.expiresAt ? (
          <li className={DETAIL_ROW}>
            <span className={DETAIL_LABEL}>{t("Ends")}</span>
            <span>{endLabel(automation.expiresAt)}</span>
          </li>
        ) : null}
      </ul>
      <ul className={cn(SHEET_LIST, "mt-5")}>
        {automation.status === "done" ? null : (
          <li>
            <button
              type="button"
              className={ACTION_ROW}
              disabled={busy}
              onClick={() => run(automation.pausedBy === "user" ? "resume" : "pause")}
            >
              {automation.pausedBy === "user" ? t("Resume") : t("Pause")}
            </button>
          </li>
        )}
        {canRun ? (
          <li>
            <button
              type="button"
              className={ACTION_ROW}
              disabled={busy || automation.running}
              onClick={() => run("run")}
            >
              {t("Run now")}
            </button>
          </li>
        ) : null}
        <li>
          <button type="button" className={ACTION_ROW} onClick={change}>
            {t("Change")}
          </button>
        </li>
        {automation.kind === "schedule" ? (
          <li>
            <button
              type="button"
              className={cn(ACTION_ROW, "text-destructive-foreground")}
              disabled={busy}
              onClick={() => void remove()}
            >
              {t("Delete")}
            </button>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

/** Rows in the order the list shows them, so the first row is the one selected by default. */
const listed = (automations: ReadonlyArray<Automation>) => {
  const { active, paused, done } = groupAutomations(automations);
  return [...active, ...paused, ...done];
};

/**
 * Desktop: the list beside the selected row's detail. Phone: the list, pushed from You, and each
 * row's detail pushed from it.
 */
export function AutomationsScreen({
  environmentId,
  selectedId,
}: {
  environmentId: EnvironmentId;
  selectedId: string | null;
}) {
  const { isMobile } = useSidebar();
  const navigate = useNavigate();
  const { automations, refresh } = useAutomations(environmentId);
  const bots = useBots(environmentId);
  const openChat = useOpenChat(environmentId);
  const main = mainBotOf(bots);
  const ordered = automations === null ? [] : listed(automations);
  const found = ordered.find((automation) => automation.id === selectedId);
  const selected = isMobile ? found : (found ?? ordered[0]);
  const phoneDetail = isMobile ? found : undefined;
  const open = (automation: Automation) => {
    if (!isMobile) {
      void navigate({ to: "/automations", search: { id: automation.id }, replace: true });
      return;
    }
    rememberBackPage();
    void navigate({
      to: "/automations",
      search: { id: automation.id },
      viewTransition: { types: ["bots-push"] },
    });
  };
  const closeDetail = (animate: boolean) =>
    navigate({
      to: "/automations",
      search: {},
      viewTransition: animate ? { types: [isMobile ? "bots-pop" : "bots-pane-pop"] } : false,
    });
  const title = phoneDetail ? automationTitle(phoneDetail) : t("Automations");
  const list =
    automations === null ? null : automations.length === 0 ? (
      <p className={EMPTY_NOTE}>{emptyNote(main)}</p>
    ) : (
      <AutomationList
        environmentId={environmentId}
        automations={automations}
        selectedId={selected?.id ?? null}
        onOpen={open}
      />
    );
  const detail = (automation: Automation) => (
    <AutomationDetail
      key={automation.id}
      environmentId={environmentId}
      automation={automation}
      onChanged={() => void refresh()}
      onDeleted={() => {
        void refresh();
        void closeDetail(isMobile);
      }}
    />
  );

  return (
    <div
      data-automations
      data-back-page
      className={cn(
        "relative flex h-full min-h-0 flex-col bg-background text-foreground",
        !isMobile && "pt-safe",
      )}
    >
      {isMobile ? (
        <EdgeSwipeBack
          onBack={() =>
            void (phoneDetail
              ? closeDetail(false)
              : navigate({ to: "/connections", viewTransition: false }))
          }
        />
      ) : null}
      <div
        data-bots-top-bar={isMobile || undefined}
        data-scrolled={isMobile || undefined}
        data-holiday-string
        className="relative"
      >
        {isMobile ? (
          <span
            aria-hidden
            data-bots-bar-title
            data-pinned
            className="pointer-events-none absolute inset-x-24 bottom-0 flex h-(--workspace-topbar-height) items-center justify-center truncate text-bot-body font-semibold"
          >
            {title}
          </span>
        ) : null}
        <WorkspacePageHeader>
          {isMobile ? null : <h1 className="truncate text-sm font-medium">{title}</h1>}
          {main && !phoneDetail ? (
            <div data-bot-header-actions className="ms-auto flex shrink-0 items-center">
              <Button
                variant="ghost"
                size={isMobile ? "icon-pill" : "icon-sm"}
                aria-label={t("New automation")}
                onClick={() => openChat(main.threadId, t("New automation: "))}
              >
                <PlusIcon />
              </Button>
            </div>
          ) : null}
        </WorkspacePageHeader>
      </div>
      {isMobile ? (
        <div
          data-bots-scroller
          className="min-h-0 flex-1 overflow-y-auto pt-(--bot-chat-header-height) pb-safe"
        >
          {phoneDetail ? detail(phoneDetail) : list}
        </div>
      ) : automations !== null && automations.length > 0 ? (
        <div className="flex min-h-0 flex-1">
          <div className="w-90 shrink-0 overflow-y-auto border-e px-3 pb-6">{list}</div>
          <div className="scrollbar-gutter-both min-w-0 flex-1 overflow-y-auto px-3 pb-6">
            <div className="mx-auto max-w-2xl">{selected ? detail(selected) : null}</div>
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">{list}</div>
      )}
    </div>
  );
}

/** A bot's own automations in its Schedule panel; a row opens its detail in place. */
export function BotAutomations({
  environmentId,
  bot,
}: {
  environmentId: EnvironmentId;
  bot: BotSummary | undefined;
}) {
  const { automations, refresh } = useAutomations(environmentId);
  const openChat = useOpenChat(environmentId);
  const [openId, setOpenId] = useState<string | null>(null);
  if (!bot || automations === null) return null;
  const mine = automations.filter((automation) => automation.botThreadId === bot.threadId);
  const opened = mine.find((automation) => automation.id === openId);
  if (opened)
    return (
      <>
        <button type="button" className={cn(ACTION_ROW, "pt-3")} onClick={() => setOpenId(null)}>
          <ChevronLeftIcon className="size-4" />
          {t("Schedules")}
        </button>
        <AutomationDetail
          environmentId={environmentId}
          automation={opened}
          onChanged={() => void refresh()}
          onDeleted={() => {
            setOpenId(null);
            void refresh();
          }}
        />
      </>
    );
  return (
    <>
      {mine.length === 0 ? (
        <p className={cn(EMPTY_NOTE, "pt-4")}>{emptyNote(bot)}</p>
      ) : (
        <AutomationList
          environmentId={environmentId}
          automations={mine}
          selectedId={null}
          onOpen={(automation) => setOpenId(automation.id)}
          showBot={false}
        />
      )}
      <ul className={cn(SHEET_LIST, "mt-5")}>
        <li>
          <button
            type="button"
            className={ACTION_ROW}
            onClick={() => openChat(bot.threadId, t("New automation: "))}
          >
            <PlusIcon className="size-4" />
            {t("New automation")}
          </button>
        </li>
      </ul>
    </>
  );
}
