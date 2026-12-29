import {
  type EnvironmentId,
  TELEGRAM_DESK_ENDPOINTS as TG,
  TG_HOLDING_MAX_LENGTH,
  type TgAccount,
} from "@t3tools/contracts";
import { useState } from "react";
import { botRequest } from "../bots/http";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { t } from "../i18n";
import { ACTION_ROW, FIELD_ROW, Section, clock, failed } from "./rows";

const WAITS = [60, 180, 360] as const;
const OFF = { until: null, paused: false, holding: "", fallbackMinutes: 180 };

/** `datetime-local` wants the local wall time without a zone. */
const localInput = (iso: string) => {
  const at = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
};

/** Autopilot on a desk account: when it ends, the reply a waiting parent gets, and when. */
export function TelegramAutopilot({
  environmentId,
  account,
  onChanged,
}: {
  environmentId: EnvironmentId;
  account: TgAccount;
  onChanged: () => void;
}) {
  const pilot = account.autopilot ?? OFF;
  const [until, setUntil] = useState(pilot.until === null ? "" : localInput(pilot.until));
  const [holding, setHolding] = useState(pilot.holding);
  const [wait, setWait] = useState(pilot.fallbackMinutes);
  const [busy, setBusy] = useState(false);
  const [now] = useState(() => Date.now());
  const end = pilot.until === null ? null : Date.parse(pilot.until);
  const running = end !== null && end > now;
  const send = (fields: Omit<typeof TG.autopilot.payload.Type, "accountKey">) => {
    setBusy(true);
    botRequest(environmentId, TG.autopilot, { accountKey: account.key, ...fields })
      .then(() => undefined, failed)
      .finally(() => {
        setBusy(false);
        onChanged();
      });
  };
  const save = () => {
    const typed = Date.parse(until);
    send({
      until: Number.isNaN(typed) ? null : new Date(typed).toISOString(),
      paused: running && pilot.paused,
      holding,
      fallbackMinutes: wait,
    });
  };
  const status =
    pilot.until === null
      ? t("Off")
      : !running
        ? t("Ended {time}", { time: clock(pilot.until) })
        : pilot.paused
          ? t("Paused until {time}", { time: clock(pilot.until) })
          : t("On until {time}", { time: clock(pilot.until) });
  return (
    <Section
      title={t("Autopilot")}
      footer={t(
        "Auto chats answer routine messages from your notes until then; everything else waits for you. A parent kept waiting gets your holding reply once a day. Leave it empty to send nothing.",
      )}
    >
      <li data-tg-autopilot className={FIELD_ROW}>
        <span className="shrink-0">{t("Status")}</span>
        <span className="min-w-0 truncate text-muted-foreground">{status}</span>
      </li>
      <li className={FIELD_ROW}>
        <label htmlFor="tg-autopilot-until" className="shrink-0">
          {t("Ends")}
        </label>
        <Input
          id="tg-autopilot-until"
          type="datetime-local"
          className="w-auto min-w-0"
          value={until}
          onChange={(event) => setUntil(event.target.value)}
        />
      </li>
      <li className="flex flex-col gap-1.5 px-4 py-2.5 text-sm max-md:px-5 max-md:text-bot-body">
        <label htmlFor="tg-autopilot-holding">{t("Holding reply")}</label>
        <Textarea
          id="tg-autopilot-holding"
          value={holding}
          maxLength={TG_HOLDING_MAX_LENGTH}
          placeholder={t("Thank you! We will answer a little later.")}
          onChange={(event) => setHolding(event.target.value)}
        />
      </li>
      <li className={FIELD_ROW}>
        <span className="shrink-0">{t("Send it after")}</span>
        <ToggleGroup
          aria-label={t("Send it after")}
          className="shrink-0"
          value={[String(wait)]}
          onValueChange={(values) => {
            const next = Number(values[0]);
            if (WAITS.some((minutes) => minutes === next)) setWait(next);
          }}
        >
          {WAITS.map((minutes) => (
            <Toggle key={minutes} value={String(minutes)}>
              {t("{hours} h", { hours: minutes / 60 })}
            </Toggle>
          ))}
        </ToggleGroup>
      </li>
      <li className={ACTION_ROW}>
        <Button size="sm" disabled={busy || until === ""} onClick={save}>
          {t("Save")}
        </Button>
        {running ? (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              // The server knows whether it still runs; this screen may be out of date.
              onClick={() => send({ paused: !pilot.paused })}
            >
              {pilot.paused ? t("Resume") : t("Pause")}
            </Button>
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={busy}
              onClick={() => {
                setUntil("");
                send({ until: null, paused: false, holding, fallbackMinutes: wait });
              }}
            >
              {t("End now")}
            </Button>
          </>
        ) : null}
      </li>
    </Section>
  );
}
