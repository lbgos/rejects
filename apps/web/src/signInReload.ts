import { isLoopbackHostname } from "./environments/primary/target";

// A top-level load of the app root passes the sign-in proxy, which mints a session. If the page
// comes back still signed out, a second load would loop, so one reload per window is the limit.
const STORAGE_KEY = "t3code:sign-in-reload-at";
export const SIGN_IN_RELOAD_WINDOW_MS = 30_000;

interface SignInReloadDeps {
  readonly storage: Pick<Storage, "getItem" | "setItem"> | null;
  readonly now: number;
  readonly navigate: (url: string) => void;
}

function browserDeps(): SignInReloadDeps {
  let storage: Storage | null = null;
  try {
    storage = window.sessionStorage;
  } catch {
    storage = null;
  }
  return {
    storage,
    now: Date.now(),
    navigate: (url) => window.location.replace(url),
  };
}

// Without a record the guard couldn't stop a loop, so it doesn't navigate.
function record(deps: SignInReloadDeps): boolean {
  if (deps.storage === null) return false;
  try {
    deps.storage.setItem(STORAGE_KEY, String(deps.now));
    return true;
  } catch {
    return false;
  }
}

/** Navigates to the app root unless that was already tried within the window. */
export function reloadToSignIn(deps: SignInReloadDeps = browserDeps()): "reloading" | "gave-up" {
  let last = Number.NaN;
  try {
    last = Number(deps.storage?.getItem(STORAGE_KEY) ?? Number.NaN);
  } catch {
    return "gave-up";
  }
  if (Number.isFinite(last) && deps.now - last >= 0 && deps.now - last < SIGN_IN_RELOAD_WINDOW_MS) {
    return "gave-up";
  }
  if (!record(deps)) return "gave-up";
  deps.navigate("/");
  return "reloading";
}

/** The fallback's Reload button: the person asked, so the window doesn't apply. */
export function retrySignIn(deps: SignInReloadDeps = browserDeps()): void {
  record(deps);
  deps.navigate("/");
}

/**
 * Whether this browser is on the server's own machine, at a server that only answers there. Once
 * that server has bots it signs in no browser by itself, and no reload changes that.
 */
export async function needsLocalSignInLink(
  hostname: string = window.location.hostname,
  fetchSession: SessionFetch = fetch,
): Promise<boolean> {
  if (!isLoopbackHostname(hostname)) return false;
  try {
    const response = await fetchSession("/api/auth/session", {
      cache: "no-store",
      credentials: "same-origin",
    });
    const body: unknown = await response.json();
    return (
      typeof body === "object" &&
      body !== null &&
      "auth" in body &&
      typeof body.auth === "object" &&
      body.auth !== null &&
      "policy" in body.auth &&
      body.auth.policy === "loopback-browser"
    );
  } catch {
    return false;
  }
}

type SessionFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Asks the page's own server whether this browser has a session. A redirect is the sign-in proxy
 * asking for a login, which a script can't follow but a top-level load can.
 * Network failures say nothing about the session, so they count as signed in.
 */
export async function isSignedOut(fetchSession: SessionFetch = fetch): Promise<boolean> {
  let response: Response;
  try {
    response = await fetchSession("/api/auth/session", {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "manual",
    });
  } catch {
    return false;
  }
  if (response.type === "opaqueredirect" || response.status === 401) return true;
  if (!response.ok) return false;
  try {
    const body: unknown = await response.json();
    return (
      typeof body === "object" &&
      body !== null &&
      "authenticated" in body &&
      body.authenticated === false
    );
  } catch {
    return false;
  }
}
