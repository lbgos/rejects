// @effect-diagnostics nodeBuiltinImport:off - runs on raw Node requests before Effect sees them.
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as Redacted from "effect/Redacted";

import type { ServerConfig } from "../config.ts";

const TRUSTED_PROXY_SECRET_HEADER = "x-proxy-secret";

type TrustedProxyOptions = NonNullable<ServerConfig["Service"]["trustedProxyAuth"]>;
type RawRequest = Pick<NodeHttp.IncomingMessage, "headers" | "rawHeaders"> & {
  readonly socket?: { readonly remoteAddress?: string | undefined } | undefined;
};

const verifiedUsers = new WeakMap<object, string>();

const parseCidrs = (cidrs: ReadonlyArray<string>): NodeNet.BlockList => {
  const list = new NodeNet.BlockList();
  for (const cidr of cidrs) {
    const [address = "", prefixText] = cidr.split("/");
    const family = NodeNet.isIPv6(address) ? "ipv6" : NodeNet.isIPv4(address) ? "ipv4" : undefined;
    if (family === undefined || (prefixText !== undefined && !/^\d+$/.test(prefixText))) {
      throw new Error(`Invalid trusted proxy CIDR: ${cidr}`);
    }
    const prefix = prefixText === undefined ? (family === "ipv6" ? 128 : 32) : Number(prefixText);
    list.addSubnet(address, prefix, family);
  }
  return list;
};

const LOOPBACK = parseCidrs(["127.0.0.0/8", "::1/128"]);

/**
 * What an install whose proxy runs on this machine has to set. Bots reach this server over
 * loopback, so a proxy header from there counts only when the CIDR list names it.
 */
export const trustedProxyLoopbackNotice = (options: TrustedProxyOptions): string | undefined =>
  options.cidrs.length > 0
    ? undefined
    : "Sign-in proxy headers from this machine's loopback are refused. If the proxy runs on this machine, set T3CODE_TRUSTED_PROXY_CIDRS=127.0.0.1/32,::1/128 and restart.";

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest();

const removeHeaders = (request: RawRequest, names: ReadonlySet<string>) => {
  for (const name of names) delete request.headers[name];
  const raw = request.rawHeaders;
  for (let index = raw.length - 2; index >= 0; index -= 2) {
    if (names.has(raw[index]?.toLowerCase() ?? "")) raw.splice(index, 2);
  }
};

/**
 * Checks a raw request for the proxy's shared secret and identity header, then removes both
 * headers so nothing downstream logs or forwards them. Returns the vouched-for user, or
 * undefined. The secret is the gate; the CIDR list narrows who may present it, and without one
 * every peer but loopback may.
 */
function makeTrustedProxyGate(options: TrustedProxyOptions) {
  const proxies = options.cidrs.length === 0 ? undefined : parseCidrs(options.cidrs);
  const userHeader = options.userHeader.toLowerCase();
  const stripped = new Set([TRUSTED_PROXY_SECRET_HEADER, userHeader]);
  const expected = sha256(Redacted.value(options.secret));
  const allowed = new Set(options.allowedUsers);
  return (request: RawRequest): string | undefined => {
    const presented = request.headers[TRUSTED_PROXY_SECRET_HEADER];
    const user = request.headers[userHeader];
    removeHeaders(request, stripped);
    if (typeof presented !== "string" || typeof user !== "string") return undefined;
    if (!NodeCrypto.timingSafeEqual(sha256(presented), expected)) return undefined;
    const peer = request.socket?.remoteAddress?.replace(/^::ffff:/, "");
    if (!peer) return undefined;
    const from = (list: NodeNet.BlockList) =>
      list.check(peer, NodeNet.isIPv6(peer) ? "ipv6" : "ipv4");
    if (proxies === undefined ? from(LOOPBACK) : !from(proxies)) return undefined;
    const name = user.trim();
    if (!name || (allowed.size > 0 && !allowed.has(name))) return undefined;
    return name;
  };
}

/** Runs the gate on every request and upgrade before Effect's handlers read them. */
export function installTrustedProxyGate<T extends NodeHttp.Server>(
  server: T,
  options: TrustedProxyOptions | undefined,
): T {
  if (options === undefined) return server;
  const gate = makeTrustedProxyGate(options);
  const admit = (request: NodeHttp.IncomingMessage) => {
    const user = gate(request);
    if (user !== undefined) markTrustedProxy(request, user);
  };
  server.on("request", admit);
  // Node emits `checkContinue` instead of `request` for `Expect: 100-continue`.
  server.on("checkContinue", admit);
  server.on("upgrade", admit);
  return server;
}

/** Records the user the gate verified for a raw request (`HttpServerRequest.source`). */
export const markTrustedProxy = (source: object, user: string) => {
  verifiedUsers.set(source, user);
};

/** The user the gate verified for this raw request (`HttpServerRequest.source`). */
export const trustedProxyUser = (source: unknown): string | undefined =>
  typeof source === "object" && source !== null ? verifiedUsers.get(source) : undefined;
