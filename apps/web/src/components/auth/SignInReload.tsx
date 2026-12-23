import { useEffect, useRef, useState } from "react";

import { t } from "../../i18n";
import { isSignedOut, needsLocalSignInLink, reloadToSignIn, retrySignIn } from "../../signInReload";
import { usePrimaryEnvironment } from "../../state/environments";
import { Button } from "../ui/button";

/** Shown when the page has no session: one load of the app root signs in through the proxy. */
export function SignInReload() {
  const [gaveUp, setGaveUp] = useState(false);
  const [local, setLocal] = useState(false);
  const attemptedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigates the window once on mount; the guard's record lives in sessionStorage
  useEffect(() => {
    if (attemptedRef.current) return;
    attemptedRef.current = true;
    if (reloadToSignIn() === "gave-up")
      void needsLocalSignInLink().then((needed) => {
        setLocal(needed);
        setGaveUp(true);
      });
  }, []);
  if (!gaveUp) return null;
  return (
    <main className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-background p-4 text-center">
      <p className="text-sm text-foreground max-md:text-bot-callout">
        {local
          ? t("To sign in, run “rejects pair” on this computer and open the link it prints.")
          : t("Can’t sign in.")}
      </p>
      <Button size="pill" variant="secondary" onClick={() => retrySignIn()}>
        {t("Reload")}
      </Button>
    </main>
  );
}

const SESSION_PROBE_INTERVAL_MS = 15_000;

/** While the server's socket is down, checks whether the session is gone rather than the network. */
export function PrimarySessionWatch() {
  const phase = usePrimaryEnvironment()?.connection.phase;
  const disconnected = phase === "reconnecting" || phase === "error";
  const [signedOut, setSignedOut] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server's session endpoint while the socket is down
  useEffect(() => {
    // The desktop app's backend is on another origin and signs in with its own token.
    if (!disconnected || window.desktopBridge !== undefined) return;
    let cancelled = false;
    const check = () =>
      void isSignedOut().then((out) => {
        if (out && !cancelled) setSignedOut(true);
      });
    check();
    const interval = window.setInterval(check, SESSION_PROBE_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [disconnected]);
  return signedOut ? <SignInReload /> : null;
}
