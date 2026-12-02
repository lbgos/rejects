import {
  type EnvironmentId,
  TELEGRAM_DESK_ENDPOINTS as TG,
  type ThreadId,
  type TgLoginStep,
  type TgLoginWait,
  type TgRole,
} from "@t3tools/contracts";
import { type FormEvent, useEffect, useState } from "react";
import { botRequest } from "../bots/http";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { QRCodeSvg } from "../components/ui/qr-code";
import { toastManager } from "../components/ui/toast";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useStableCallback } from "../hooks/useStableCallback";
import { t } from "../i18n";
import { failed } from "./rows";

interface LoginTarget {
  readonly role: TgRole;
  readonly botThreadId: ThreadId;
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : t("That did not work.");

/** Telegram did not take a logout, so the session may stay in the owner's Devices list. */
export const warnDeviceLeft = () =>
  toastManager.add({
    type: "warning",
    title: t("Telegram may still list this login"),
    description: t("Remove it in Telegram: Settings, Devices."),
  });

/**
 * Opens the login sheet. A wide screen starts on the QR code, so the login starts in the tap; a
 * phone cannot scan its own screen and starts on the phone number.
 */
export function useTelegramLogin(
  environmentId: EnvironmentId,
  onDone: (accountKey: string | null) => void,
) {
  const phoneScreen = useMediaQuery("max-md");
  const [open, setOpen] = useState<(LoginTarget & { readonly loginId: string | null }) | null>(
    null,
  );
  const start = (target: LoginTarget) => {
    if (phoneScreen) {
      setOpen({ ...target, loginId: null });
      return;
    }
    botRequest(environmentId, TG.loginStart, { ...target, method: "qr" }).then(
      ({ loginId }) => setOpen({ ...target, loginId }),
      failed,
    );
  };
  const sheet = open ? (
    <TelegramLoginSheet
      environmentId={environmentId}
      role={open.role}
      botThreadId={open.botThreadId}
      initialLoginId={open.loginId}
      onClose={(accountKey) => {
        setOpen(null);
        onDone(accountKey);
      }}
    />
  ) : null;
  return { start, sheet };
}

/** The vault runs the login; this sheet shows its steps and posts each typed value once. */
export function TelegramLoginSheet({
  environmentId,
  role,
  botThreadId,
  initialLoginId,
  onClose,
}: LoginTarget & {
  environmentId: EnvironmentId;
  /** A QR login already started; null opens on the phone number. */
  initialLoginId: string | null;
  onClose: (accountKey: string | null) => void;
}) {
  const phoneScreen = useMediaQuery("max-md");
  const [loginId, setLoginId] = useState(initialLoginId);
  const [qr, setQr] = useState(initialLoginId !== null);
  const [wait, setWait] = useState<TgLoginWait | null>(null);
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const step: TgLoginStep | null = wait?.step ?? (loginId === null ? null : { step: "starting" });
  const finished = step?.step === "done" || step?.step === "failed";
  const done = useStableCallback(onClose);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- long-polls the vault's login steps while a login runs
  useEffect(() => {
    if (loginId === null) return;
    const controller = new AbortController();
    void (async () => {
      let after = 0;
      while (!controller.signal.aborted) {
        try {
          const next = await botRequest(
            environmentId,
            TG.loginWait,
            { loginId, after },
            controller.signal,
          );
          if (controller.signal.aborted) return;
          after = next.seq;
          setWait(next);
          if (next.step.step === "done" || next.step.step === "failed") {
            if (next.step.deviceLeft) warnDeviceLeft();
            if (next.step.step === "done") done(next.step.accountKey);
            return;
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          setWait({
            seq: after,
            step: { step: "failed", message: message(error), deviceLeft: false },
          });
          return;
        }
      }
    })();
    return () => controller.abort();
  }, [environmentId, loginId, done]);

  const cancelRunning = () => {
    if (loginId !== null && !finished)
      void botRequest(environmentId, TG.loginCancel, { loginId }).then(
        ({ deviceLeft }) => deviceLeft && warnDeviceLeft(),
        () => undefined,
      );
  };
  const close = () => {
    cancelRunning();
    onClose(null);
  };
  const begin = (input: { method: "qr" } | { method: "phone"; phone: string }) => {
    setBusy(true);
    botRequest(environmentId, TG.loginStart, { role, botThreadId, ...input })
      .then(({ loginId: next }) => {
        setWait(null);
        setQr(input.method === "qr");
        setLoginId(next);
      }, failed)
      .finally(() => setBusy(false));
  };
  const switchTo = (method: "qr" | "phone") => {
    cancelRunning();
    setWait(null);
    setLoginId(null);
    setQr(false);
    if (method === "qr") begin({ method: "qr" });
  };
  /** Typed values go straight to the vault; the field empties whether the call worked or not. */
  const submit =
    (send: () => Promise<unknown>, clear: () => void) => (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setBusy(true);
      void send()
        .catch(failed)
        .finally(() => {
          clear();
          setBusy(false);
        });
    };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup data-tg-login className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("Log in to Telegram")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {step === null ? (
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                const number = phone.replaceAll(/[^\d+]/g, "");
                if (number.length < 5) return;
                begin({ method: "phone", phone: number });
              }}
            >
              <label className="flex flex-col gap-1.5 text-sm">
                <span>{t("Phone number")}</span>
                <Input
                  type="tel"
                  autoComplete="tel"
                  placeholder="+380 …"
                  value={phone}
                  onChange={(event) => setPhone(event.target.value)}
                />
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" size="sm" disabled={busy || phone.trim() === ""}>
                  {t("Send code")}
                </Button>
                {phoneScreen ? null : (
                  <Button size="sm" variant="ghost" onClick={() => switchTo("qr")}>
                    {t("Use a QR code instead")}
                  </Button>
                )}
              </div>
            </form>
          ) : step.step === "starting" ? (
            <p className="text-sm text-muted-foreground">{t("Starting…")}</p>
          ) : step.step === "qr" ? (
            <div className="flex flex-col items-center gap-3 text-center">
              <QRCodeSvg
                value={step.url}
                size={200}
                level="M"
                marginSize={2}
                title={t("Telegram login code")}
              />
              <p className="text-sm">
                {t(
                  "In Telegram on your phone open Settings, Devices, Link Desktop Device and scan this code.",
                )}
              </p>
              <Button size="sm" variant="ghost" onClick={() => switchTo("phone")}>
                {t("Log in with a phone number instead")}
              </Button>
            </div>
          ) : step.step === "code" ? (
            <form
              className="flex flex-col gap-3"
              onSubmit={submit(
                () =>
                  botRequest(environmentId, TG.loginCode, {
                    loginId: loginId ?? "",
                    code: code.replaceAll(/\D/g, ""),
                  }),
                () => setCode(""),
              )}
            >
              <p className="text-sm">
                {step.wrong
                  ? t("That code did not work. Try again.")
                  : step.via === "app"
                    ? t("Telegram sent a code to your Telegram app.")
                    : step.via === "sms"
                      ? t("Telegram sent a code by SMS.")
                      : t("Telegram sent a code.")}
              </p>
              <label className="flex flex-col gap-1.5 text-sm">
                <span>{t("Code")}</span>
                <Input
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={step.length + 4}
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                />
              </label>
              <Button
                type="submit"
                size="sm"
                className="self-start"
                disabled={busy || !code.trim()}
              >
                {t("Next")}
              </Button>
            </form>
          ) : step.step === "password" ? (
            <form
              className="flex flex-col gap-3"
              onSubmit={submit(
                () =>
                  botRequest(environmentId, TG.loginPassword, {
                    loginId: loginId ?? "",
                    password,
                  }),
                () => setPassword(""),
              )}
            >
              <p className="text-sm">
                {step.wrong
                  ? t("That password did not work. Try again.")
                  : t("This account has a two-step verification password.")}
              </p>
              <label className="flex flex-col gap-1.5 text-sm">
                <span>{t("Password")}</span>
                <Input
                  type="password"
                  autoComplete="off"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </label>
              <Button type="submit" size="sm" className="self-start" disabled={busy || !password}>
                {t("Next")}
              </Button>
            </form>
          ) : step.step === "confirm" ? (
            <p className="text-sm">{t("Connect as {who}?", { who: confirmWho(step) })}</p>
          ) : step.step === "done" ? (
            <p className="text-sm text-muted-foreground">{t("Connected")}</p>
          ) : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {step.message}
            </p>
          )}
        </DialogPanel>
        {step?.step === "confirm" || step?.step === "failed" ? (
          <DialogFooter>
            <Button variant="outline" onClick={close}>
              {t("Cancel")}
            </Button>
            {step.step === "confirm" ? (
              <Button
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  botRequest(environmentId, TG.loginConfirm, { loginId: loginId ?? "" })
                    .catch(failed)
                    .finally(() => setBusy(false));
                }}
              >
                {t("Connect")}
              </Button>
            ) : (
              <Button onClick={() => switchTo(qr ? "qr" : "phone")}>{t("Try again")}</Button>
            )}
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function confirmWho(step: Extract<TgLoginStep, { step: "confirm" }>) {
  return [
    step.name,
    step.username === null ? null : `@${step.username}`,
    step.phoneTail === null ? null : t("number ending {tail}", { tail: step.phoneTail }),
  ]
    .filter((part) => part !== null)
    .join(", ");
}
