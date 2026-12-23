import { describe, expect, it } from "vite-plus/test";

import {
  SIGN_IN_RELOAD_WINDOW_MS,
  isSignedOut,
  needsLocalSignInLink,
  reloadToSignIn,
  retrySignIn,
} from "./signInReload";

function setup() {
  const items = new Map<string, string>();
  const navigations: Array<string> = [];
  const deps = (now: number) => ({
    storage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
    },
    now,
    navigate: (url: string) => void navigations.push(url),
  });
  return { deps, navigations };
}

describe("reloadToSignIn", () => {
  it("reloads the app root once, then falls back until the window passes", () => {
    const { deps, navigations } = setup();
    expect(reloadToSignIn(deps(1_000))).toBe("reloading");
    // The reloaded page is still signed out: it must not navigate again.
    expect(reloadToSignIn(deps(3_000))).toBe("gave-up");
    expect(reloadToSignIn(deps(1_000 + SIGN_IN_RELOAD_WINDOW_MS - 1))).toBe("gave-up");
    expect(navigations).toEqual(["/"]);

    expect(reloadToSignIn(deps(1_000 + SIGN_IN_RELOAD_WINDOW_MS))).toBe("reloading");
    expect(navigations).toEqual(["/", "/"]);
  });

  it("never navigates on its own when it cannot record the attempt", () => {
    const navigations: Array<string> = [];
    const navigate = (url: string) => void navigations.push(url);
    const throwing = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(reloadToSignIn({ storage: throwing, now: 0, navigate })).toBe("gave-up");
    expect(reloadToSignIn({ storage: null, now: 0, navigate })).toBe("gave-up");
    expect(navigations).toEqual([]);
  });

  it("the Reload button navigates even inside the window and restarts it", () => {
    const { deps, navigations } = setup();
    reloadToSignIn(deps(0));
    retrySignIn(deps(5_000));
    expect(navigations).toEqual(["/", "/"]);
    expect(reloadToSignIn(deps(5_000 + SIGN_IN_RELOAD_WINDOW_MS - 1))).toBe("gave-up");
  });
});

describe("isSignedOut", () => {
  const reply = (response: Response) => () => Promise.resolve(response);
  it.each([
    {
      label: "a proxy redirect",
      response: Object.defineProperty(new Response(null, { status: 200 }), "type", {
        value: "opaqueredirect",
      }),
      signedOut: true,
    },
    { label: "a 401", response: new Response(null, { status: 401 }), signedOut: true },
    {
      label: "authenticated false",
      response: Response.json({ authenticated: false }),
      signedOut: true,
    },
    {
      label: "authenticated true",
      response: Response.json({ authenticated: true }),
      signedOut: false,
    },
    {
      label: "a 502 during a restart",
      response: new Response(null, { status: 502 }),
      signedOut: false,
    },
    { label: "a non-JSON body", response: new Response("<html>"), signedOut: false },
  ])("reads $label as signedOut=$signedOut", async ({ response, signedOut }) => {
    expect(await isSignedOut(reply(response))).toBe(signedOut);
  });

  it("does not call a network failure signed out", async () => {
    expect(await isSignedOut(() => Promise.reject(new TypeError("Failed to fetch")))).toBe(false);
  });
});

describe("needsLocalSignInLink", () => {
  const session = (policy: string) => () =>
    Promise.resolve(Response.json({ authenticated: false, auth: { policy } }));
  it.each([
    ["localhost", "loopback-browser", true],
    ["bots.example.com", "loopback-browser", false],
    ["localhost", "remote-reachable", false],
  ])("at %s with policy %s is %s", async (hostname, policy, needed) => {
    expect(await needsLocalSignInLink(hostname, session(policy))).toBe(needed);
  });
});
