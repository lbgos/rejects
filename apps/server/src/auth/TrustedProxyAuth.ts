// @effect-diagnostics nodeBuiltinImport:off - Effect has no address block list.
import * as NodeNet from "node:net";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import type { ServerConfig } from "../config.ts";
import { readRemoteAddressFromSource } from "./utils.ts";

const parseTrustedProxyCidrs = (cidrs: ReadonlyArray<string>): NodeNet.BlockList => {
  const list = new NodeNet.BlockList();
  for (const cidr of cidrs) {
    const [address = "", prefixText] = cidr.split("/");
    const family = NodeNet.isIPv6(address) ? "ipv6" : NodeNet.isIPv4(address) ? "ipv4" : undefined;
    const prefix = prefixText === undefined ? (family === "ipv6" ? 128 : 32) : Number(prefixText);
    if (family === undefined || (prefixText !== undefined && !/^\d+$/.test(prefixText))) {
      throw new Error(`Invalid trusted proxy CIDR: ${cidr}`);
    }
    list.addSubnet(address, prefix, family);
  }
  return list;
};

/**
 * Returns the user a trusted reverse proxy vouches for, or undefined. Only the TCP peer
 * address counts; forwarded-for headers are ignored because any client can send them.
 */
export function resolveTrustedProxyAuth(config: Pick<ServerConfig["Service"], "trustedProxyAuth">) {
  const options = config.trustedProxyAuth;
  if (options === undefined || options.cidrs.length === 0) return undefined;
  const proxies = parseTrustedProxyCidrs(options.cidrs);
  const header = options.userHeader.toLowerCase();
  const allowed = new Set(options.allowedUsers);
  return (request: HttpServerRequest.HttpServerRequest): string | undefined => {
    const peer = readRemoteAddressFromSource(request.source);
    if (peer === undefined) return undefined;
    if (!proxies.check(peer, NodeNet.isIPv6(peer) ? "ipv6" : "ipv4")) return undefined;
    const user = request.headers[header]?.trim();
    if (!user) return undefined;
    if (allowed.size > 0 && !allowed.has(user)) return undefined;
    return user;
  };
}
