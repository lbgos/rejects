import {
  type EnvironmentId,
  TELEGRAM_DESK_ENDPOINTS as TG,
  type TgAccount,
  type TgDeskState,
  type TgRole,
  type ThreadId,
} from "@t3tools/contracts";
import { useId, useState } from "react";
import { botRequest } from "../bots/http";
import { useBots } from "../bots/state";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { plural, t, type UiText } from "../i18n";
import { ACTION_ROW, clock, FIELD_ROW, failed, Row, Section, VaultDownNotice } from "./rows";
import { useTelegramLogin } from "./TelegramLoginSheet";

export const TG_ROLE_LABEL = {
  observe: "Read only",
  desk: "Desk",
} as const satisfies Record<TgRole, UiText>;

export function tgAccountStatus(account: TgAccount) {
  if (account.status === "error") return account.error ?? t("Error");
  return account.paused ? t("Paused") : t("Connected");
}

/** The Connect row's value: how many accounts, or what the first one still needs. */
export function tgDeskValue(state: TgDeskState) {
  if (!state.available) return "";
  if (state.accounts.length === 0) return state.apiSetAt ? t("No accounts") : t("Not set up");
  return plural(state.accounts.length, {
    en: ["{count} account", "{count} accounts"],
    uk: ["{count} акаунт", "{count} акаунти", "{count} акаунтів"],
    ru: ["{count} аккаунт", "{count} аккаунта", "{count} аккаунтов"],
  });
}

export function TelegramAccounts({
  environmentId,
  state,
  onChanged,
  onOpen,
}: {
  environmentId: EnvironmentId;
  state: TgDeskState;
  onChanged: () => void;
  onOpen: (accountKey: string) => void;
}) {
  const bots = useBots(environmentId).filter((bot) => bot.kind !== "music");
  const [adding, setAdding] = useState(false);
  const [role, setRole] = useState<TgRole>("observe");
  const [picked, setPicked] = useState<ThreadId | null>(null);
  const bot = bots.find((entry) => entry.threadId === picked) ?? bots[0];
  const login = useTelegramLogin(environmentId, (accountKey) => {
    setAdding(false);
    onChanged();
    if (accountKey !== null) onOpen(accountKey);
  });

  if (!state.available)
    return (
      <div data-tg-accounts className="flex flex-col pb-6 text-sm">
        <Section>
          <VaultDownNotice onRetry={onChanged} />
        </Section>
      </div>
    );
  return (
    <div data-tg-accounts className="flex flex-col pb-6 text-sm">
      <Section
        title={t("Telegram app")}
        footer={t(
          "Create an app at my.telegram.org under API development tools and paste its API ID and hash here. Both stay in the vault.",
        )}
      >
        <ApiFields
          setAt={state.apiSetAt}
          onSave={(apiId, apiHash) =>
            botRequest(environmentId, TG.api, { apiId, apiHash }).then(onChanged, failed)
          }
        />
      </Section>
      <Section
        title={t("Accounts")}
        footer={t(
          "Each chat you turn on goes to the account’s bot. A read-only account never writes to Telegram.",
        )}
      >
        {state.accounts.map((account) => (
          <li key={account.key}>
            <Row
              title={account.name}
              value={`${t(TG_ROLE_LABEL[account.role])} · ${tgAccountStatus(account)}`}
              tone={account.status === "error" ? "error" : "muted"}
              onClick={() => onOpen(account.key)}
            />
          </li>
        ))}
        {adding ? (
          <>
            <li className={FIELD_ROW}>
              <span className="shrink-0">{t("Role")}</span>
              <ToggleGroup
                aria-label={t("Role")}
                value={[role]}
                onValueChange={(values) => {
                  const next = values[0];
                  if (next === "observe" || next === "desk") setRole(next);
                }}
              >
                <Toggle value="observe">{t("Read only")}</Toggle>
                <Toggle value="desk">{t("Desk")}</Toggle>
              </ToggleGroup>
            </li>
            <li className={FIELD_ROW}>
              <span className="shrink-0">{t("Bot")}</span>
              <Select
                value={bot?.threadId ?? null}
                onValueChange={(value) =>
                  setPicked(bots.find((entry) => entry.threadId === value)?.threadId ?? null)
                }
              >
                <SelectTrigger size="sm" aria-label={t("Bot")} className="w-auto min-w-36">
                  <SelectValue>{() => bot?.name ?? t("None")}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {bots.map((entry) => (
                    <SelectItem key={entry.threadId} value={entry.threadId}>
                      {entry.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </li>
            <li className={ACTION_ROW}>
              <Button
                size="sm"
                disabled={bot === undefined}
                onClick={() => {
                  if (bot) login.start({ role, botThreadId: bot.threadId });
                }}
              >
                {t("Log in to Telegram")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
                {t("Cancel")}
              </Button>
            </li>
          </>
        ) : (
          <li className={ACTION_ROW}>
            <Button
              size="sm"
              variant="outline"
              disabled={state.apiSetAt === null}
              onClick={() => setAdding(true)}
            >
              {t("Add account")}
            </Button>
          </li>
        )}
      </Section>
      {login.sheet}
    </div>
  );
}

/** Write-only, like every secret field: both values go to the vault in one call and never come back. */
function ApiFields({
  setAt,
  onSave,
}: {
  setAt: string | null;
  onSave: (apiId: number, apiHash: string) => Promise<unknown>;
}) {
  const form = useId();
  const [apiId, setApiId] = useState("");
  const [apiHash, setApiHash] = useState("");
  const [saving, setSaving] = useState(false);
  const id = apiId.trim();
  const hash = apiHash.trim().toLowerCase();
  const ready = /^\d{1,10}$/.test(id) && /^[0-9a-f]{32}$/.test(hash);
  const placeholder = setAt ? t("Set {time}", { time: clock(setAt) }) : t("Not set");
  return (
    <>
      <li>
        <label className={FIELD_ROW}>
          <span className="shrink-0">{t("API ID")}</span>
          <Input
            form={form}
            type="password"
            autoComplete="off"
            inputMode="numeric"
            placeholder={placeholder}
            className="min-w-0 flex-1"
            value={apiId}
            onChange={(event) => setApiId(event.target.value)}
          />
        </label>
      </li>
      <li>
        <form
          id={form}
          data-secret-field
          className={FIELD_ROW}
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready) return;
            setSaving(true);
            void onSave(Number(id), hash).finally(() => {
              setSaving(false);
              setApiId("");
              setApiHash("");
            });
          }}
        >
          <label className="contents">
            <span className="shrink-0">{t("API hash")}</span>
            <Input
              type="password"
              autoComplete="off"
              placeholder={placeholder}
              className="min-w-0 flex-1"
              value={apiHash}
              onChange={(event) => setApiHash(event.target.value)}
            />
          </label>
          {id || hash ? (
            <Button size="sm" variant="outline" type="submit" disabled={!ready || saving}>
              {t("Save")}
            </Button>
          ) : null}
        </form>
      </li>
    </>
  );
}
