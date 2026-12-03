import {
  type EnvironmentId,
  TELEGRAM_DESK_ENDPOINTS as TG,
  type TgAccount,
  type TgChat,
  type TgDeskState,
  type TgDialog,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { botRequest } from "../bots/http";
import { useBots } from "../bots/state";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { plural, t, uiLanguage } from "../i18n";
import { cn } from "../lib/utils";
import { ACTION_ROW, FIELD_ROW, failed, Row, Section } from "./rows";
import { TG_ROLE_LABEL, tgAccountStatus } from "./TelegramAccounts";
import { TelegramAutopilot } from "./TelegramAutopilot";
import { useTelegramLogin, warnDeviceLeft } from "./TelegramLoginSheet";

const reason = (cause: unknown) =>
  cause instanceof Error ? cause.message : t("That did not work.");

/** "Read" as a choice, which the shared "Read" (a message was read) cannot say in uk and ru. */
const PICK = {
  off: { en: "Off", uk: "Не читати", ru: "Не читать" },
  read: { en: "Read", uk: "Читати", ru: "Читать" },
  draft: { en: "Draft", uk: "Чернетки", ru: "Черновики" },
  auto: { en: "Auto", uk: "Авто", ru: "Авто" },
} as const;
type PickMode = keyof typeof PICK;

export function TelegramAccountPage({
  environmentId,
  state,
  account,
  onChanged,
  onGone,
}: {
  environmentId: EnvironmentId;
  state: TgDeskState;
  account: TgAccount;
  onChanged: () => void;
  onGone: () => void;
}) {
  const bots = useBots(environmentId);
  const login = useTelegramLogin(environmentId, onChanged);
  const call = (promise: Promise<unknown>) => promise.then(onChanged, failed);
  const broken = account.status === "error";
  return (
    <div data-tg-account className="flex flex-col pb-6 text-sm">
      <Section>
        <li className={FIELD_ROW}>
          <span className="shrink-0">{t("Status")}</span>
          <span
            className={cn(
              "min-w-0 text-right break-words",
              broken ? "text-destructive-foreground" : "text-muted-foreground",
            )}
          >
            {`${t(TG_ROLE_LABEL[account.role])} · ${tgAccountStatus(account)}`}
          </span>
        </li>
        <li className={FIELD_ROW}>
          <span className="shrink-0">{t("Bot")}</span>
          <span className="min-w-0 truncate text-muted-foreground">
            {bots.find((bot) => bot.threadId === account.botThreadId)?.name ?? t("None")}
          </span>
        </li>
        <li className={ACTION_ROW}>
          {broken ? (
            <Button
              size="sm"
              onClick={() => login.start({ role: account.role, botThreadId: account.botThreadId })}
            >
              {t("Log in again")}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void call(
                  botRequest(environmentId, TG.pause, {
                    accountKey: account.key,
                    paused: !account.paused,
                  }),
                )
              }
            >
              {account.paused ? t("Resume") : t("Pause")}
            </Button>
          )}
          <Button
            size="sm"
            variant="destructive-outline"
            onClick={() =>
              void botRequest(environmentId, TG.disconnect, { accountKey: account.key }).then(
                ({ deviceLeft }) => {
                  if (deviceLeft) warnDeviceLeft();
                  onGone();
                },
                failed,
              )
            }
          >
            {t("Disconnect")}
          </Button>
        </li>
      </Section>
      {broken || account.role !== "desk" ? null : (
        <TelegramAutopilot environmentId={environmentId} account={account} onChanged={onChanged} />
      )}
      {broken ? null : (
        <TelegramChatPicker
          environmentId={environmentId}
          state={state}
          account={account}
          onChanged={onChanged}
        />
      )}
      {login.sheet}
    </div>
  );
}

/** Groups and channels first; people stay unloaded until asked for. */
function TelegramChatPicker({
  environmentId,
  state,
  account,
  onChanged,
}: {
  environmentId: EnvironmentId;
  state: TgDeskState;
  account: TgAccount;
  onChanged: () => void;
}) {
  const [people, setPeople] = useState(false);
  const [rows, setRows] = useState<ReadonlyArray<TgDialog> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [now] = useState(() => Date.now());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the account's chat list from the vault
  useEffect(() => {
    const controller = new AbortController();
    botRequest(
      environmentId,
      TG.dialogs,
      { accountKey: account.key, people },
      controller.signal,
    ).then(
      (next) => {
        setRows(next);
        setError(null);
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(reason(cause));
      },
    );
    return () => controller.abort();
  }, [environmentId, account.key, people]);
  const retry = () => {
    setError(null);
    botRequest(environmentId, TG.dialogs, { accountKey: account.key, people }).then(
      setRows,
      (cause: unknown) => setError(reason(cause)),
    );
  };

  const mine = new Map(
    state.chats
      .filter((chat) => chat.accountKey === account.key)
      .map((chat) => [chat.chatId, chat]),
  );
  const held = new Map(
    state.chats
      .filter((chat) => chat.accountKey !== account.key && chat.mode !== "off")
      .map((chat) => [chat.chatId, chat]),
  );
  const nameOf = (accountKey: string) =>
    state.accounts.find((entry) => entry.key === accountKey)?.name ?? "";
  const needle = query.trim().toLocaleLowerCase();
  const shown = (rows ?? []).filter(
    (row) => needle === "" || row.title.toLocaleLowerCase().includes(needle),
  );
  // A desk takes over what another account of the same bot reads, in one write per account.
  const moves = new Map<string, Array<number>>();
  for (const row of account.role === "desk" ? (rows ?? []) : []) {
    const holder = held.get(row.chatId);
    if (row.mode !== "off" || holder?.botThreadId !== account.botThreadId) continue;
    moves.set(holder.accountKey, [...(moves.get(holder.accountKey) ?? []), row.chatId]);
  }

  const apply = (chatIds: ReadonlyArray<number>, mode: TgDialog["mode"]) =>
    setRows(
      (current) =>
        current?.map((row) =>
          chatIds.includes(row.chatId)
            ? { ...row, mode, botThreadId: mode === "off" ? null : account.botThreadId }
            : row,
        ) ?? null,
    );
  const run = (promise: Promise<unknown>, after: () => void) => {
    setBusy(true);
    promise
      .then(() => {
        after();
        onChanged();
      }, failed)
      .finally(() => setBusy(false));
  };
  const setMode = (row: TgDialog, mode: PickMode) =>
    run(
      botRequest(environmentId, TG.chat, {
        accountKey: account.key,
        chatId: row.chatId,
        mode,
        botThreadId: account.botThreadId,
      }),
      () => apply([row.chatId], mode),
    );

  const group = (kind: TgDialog["kind"]) =>
    shown
      .filter((row) => row.kind === kind)
      .map((row) => (
        <ChatRow
          key={row.chatId}
          row={row}
          stored={mine.get(row.chatId)}
          holder={held.has(row.chatId) ? nameOf(held.get(row.chatId)?.accountKey ?? "") : null}
          busy={busy}
          drafts={account.role === "desk" && row.drafts}
          auto={autopilot}
          onMode={(mode) => setMode(row, mode)}
        />
      ));
  const none = (
    <li className="px-4 py-2.5 text-muted-foreground max-md:px-5 max-md:text-bot-body">
      {t("None")}
    </li>
  );
  // Auto is offered while autopilot has an end ahead; the vault refuses it otherwise.
  const until = account.autopilot?.until ?? null;
  const autopilot = until !== null && Date.parse(until) > now;
  const groups = group("group");
  const channels = group("channel");
  const dms = group("dm");

  return (
    <>
      <Section title={t("Chats")} footer={t("The bot reads only the chats set to Read.")}>
        {[...moves].map(([from, chatIds]) => (
          <li key={from}>
            <Row
              title={plural(chatIds.length, {
                en: ["Move {count} chat from {name}", "Move {count} chats from {name}"],
                uk: [
                  "Перенести {count} чат з акаунта {name}",
                  "Перенести {count} чати з акаунта {name}",
                  "Перенести {count} чатів з акаунта {name}",
                ],
                ru: [
                  "Перенести {count} чат из аккаунта {name}",
                  "Перенести {count} чата из аккаунта {name}",
                  "Перенести {count} чатов из аккаунта {name}",
                ],
              }).replace("{name}", nameOf(from))}
              value=""
              disabled={busy}
              onClick={() =>
                run(botRequest(environmentId, TG.move, { from, to: account.key, chatIds }), () =>
                  apply(chatIds, "read"),
                )
              }
            />
          </li>
        ))}
        <li className={FIELD_ROW}>
          <Input
            type="search"
            aria-label={t("Search chats")}
            placeholder={t("Search chats")}
            className="min-w-0 flex-1"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </li>
        {error ? (
          <li className={FIELD_ROW}>
            <span className="min-w-0 text-destructive-foreground">{error}</span>
            <Button size="sm" variant="outline" className="shrink-0" onClick={retry}>
              {t("Try again")}
            </Button>
          </li>
        ) : rows === null ? (
          <li className="px-4 py-2.5 text-muted-foreground max-md:px-5 max-md:text-bot-body">
            {t("Loading…")}
          </li>
        ) : null}
      </Section>
      {rows === null ? null : (
        <>
          <Section title={t("Groups")}>{groups.length > 0 ? groups : none}</Section>
          <Section title={t("Channels")}>{channels.length > 0 ? channels : none}</Section>
          <Section
            title={t("People")}
            footer={people ? undefined : t("Private chats stay hidden until you open them.")}
          >
            {people ? (
              dms.length > 0 ? (
                dms
              ) : (
                none
              )
            ) : (
              <li>
                <Row title={t("Show people")} value="" onClick={() => setPeople(true)} />
              </li>
            )}
          </Section>
        </>
      )}
    </>
  );
}

function ChatRow({
  row,
  stored,
  holder,
  busy,
  drafts,
  auto,
  onMode,
}: {
  row: TgDialog;
  stored: TgChat | undefined;
  holder: string | null;
  busy: boolean;
  drafts: boolean;
  auto: boolean;
  onMode: (mode: PickMode) => void;
}) {
  const mode: PickMode = row.mode;
  const on = row.mode !== "off";
  const messages =
    stored && on
      ? plural(stored.stored, {
          en: ["{count} message", "{count} messages"],
          uk: ["{count} повідомлення", "{count} повідомлення", "{count} повідомлень"],
          ru: ["{count} сообщение", "{count} сообщения", "{count} сообщений"],
        })
      : null;
  const detail =
    holder !== null
      ? t("{name} reads this chat", { name: holder })
      : messages !== null
        ? stored?.backfill === "running"
          ? `${t("Reading history")} · ${messages}`
          : messages
        : row.members !== null
          ? plural(row.members, {
              en: ["{count} member", "{count} members"],
              uk: ["{count} учасник", "{count} учасники", "{count} учасників"],
              ru: ["{count} участник", "{count} участника", "{count} участников"],
            })
          : null;
  return (
    <li data-tg-chat className={cn(FIELD_ROW, "py-2 max-md:py-2")}>
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{row.title}</span>
        {detail ? (
          <span className="truncate text-xs text-muted-foreground max-md:text-bot-footnote">
            {detail}
          </span>
        ) : null}
      </span>
      <ToggleGroup
        aria-label={row.title}
        className="shrink-0"
        disabled={busy || holder !== null}
        value={[mode]}
        onValueChange={(values) => {
          const next = values[0];
          if (
            (next === "off" || next === "read" || next === "draft" || next === "auto") &&
            next !== mode
          )
            onMode(next);
        }}
      >
        <Toggle value="off">{PICK.off[uiLanguage]}</Toggle>
        <Toggle value="read">{PICK.read[uiLanguage]}</Toggle>
        {drafts ? <Toggle value="draft">{PICK.draft[uiLanguage]}</Toggle> : null}
        {drafts && (auto || mode === "auto") ? (
          <Toggle value="auto">{PICK.auto[uiLanguage]}</Toggle>
        ) : null}
      </ToggleGroup>
    </li>
  );
}
