// @effect-diagnostics nodeBuiltinImport:off - Effect has no DNS lookup, block list or agent with one.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientError, type HttpClientRequest } from "effect/http";
import { AiError } from "./AiError.ts";

/**
 * Scheme, host and port of an address, with the usual port filled in. It reads what every client
 * here reads: they all parse with `URL`, which also takes `http:/host` and `http:\\host`.
 */
export const serverOf = (address: string): string | undefined => {
  const url = URL.parse(address);
  if (url === null || !/^https?:$/.test(url.protocol) || url.hostname === "") return undefined;
  return `${url.protocol}//${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
};

export interface AiAddress {
  /** Without a slash at the end. */
  readonly base: string;
  readonly server: string;
  readonly host: string;
}

export const parseAddress = (address: string): AiAddress | undefined => {
  const server = serverOf(address);
  const url = URL.parse(address.trim());
  if (server === undefined || url === null || !/^\s*https?:\/\//i.test(address)) return undefined;
  if (url.username || url.password || /[?#]/.test(address)) return undefined;
  return {
    base: url.href.replace(/\/+$/, ""),
    server,
    host: url.hostname.replace(/^\[|\]$/g, ""),
  };
};

// Without 198.18.0.0/15: proxies that answer DNS themselves hand it out for public names.
const PRIVATE = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["10.0.0.0", 8], // leak-scan: allow
  ["100.64.0.0", 10], // leak-scan: allow
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12], // leak-scan: allow
  ["192.168.0.0", 16], // leak-scan: allow
] as const)
  PRIVATE.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const)
  PRIVATE.addSubnet(network, prefix, "ipv6");

export const isPrivateAddress = (address: string): boolean => {
  const bare = address.split("%", 1)[0]!;
  const family = NodeNet.isIP(bare);
  return family !== 0 && PRIVATE.check(bare, family === 4 ? "ipv4" : "ipv6");
};

/** Every address behind a host name; none when it has no answer. */
export const HostLookup = Context.Reference<(host: string) => Effect.Effect<ReadonlyArray<string>>>(
  "t3/ai/HostLookup",
  {
    defaultValue: () => (host) =>
      Effect.promise(() =>
        NodeDnsPromises.lookup(host, { all: true, verbatim: true }).then(
          (found) => found.map(({ address }) => address),
          () => [],
        ),
      ).pipe(
        Effect.timeout("3 seconds"),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      ),
  },
);

/** Whether any address behind the host is public; undefined when the name has no answer. */
export const lookUp = Effect.fn("AiAddress.lookUp")(function* (host: string) {
  const addresses = NodeNet.isIP(host) ? [host] : yield* (yield* HostLookup)(host);
  return addresses.length === 0
    ? undefined
    : { addresses, public: !addresses.every(isPrivateAddress) };
});
export type HostAddresses = NonNullable<Effect.Success<ReturnType<typeof lookUp>>>;

/** Plain http is for this machine and private networks only. */
export const isInsecure = ({ server }: AiAddress, found: HostAddresses) =>
  found.public && server.startsWith("http:");

/** Connects to the checked addresses only. Its own agents read no proxy, and no redirect is followed. */
const pinnedTo = (addresses: ReadonlyArray<string>) => {
  const all = addresses.map((address) => ({ address, family: NodeNet.isIP(address) }));
  const lookup: NodeNet.LookupFunction = (_host, options, callback) =>
    options.all ? callback(null, all) : callback(null, all[0]!.address, all[0]!.family);
  return NodeHttpClient.makeNodeHttp.pipe(
    Effect.provideService(NodeHttpClient.HttpAgent, {
      http: new NodeHttp.Agent({ lookup }),
      https: new NodeHttps.Agent({ lookup }),
    }),
  );
};

const NOT_HTTP = /^(HPE_|EPROTO|ERR_SSL|ERR_TLS|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO|ECONNRESET)/;

const failureOf = (address: AiAddress, error: HttpClientError.HttpClientError) => {
  const cause = "cause" in error.reason ? error.reason.cause : undefined;
  const first = cause instanceof AggregateError ? cause.errors[0] : cause;
  const code =
    typeof first === "object" && first !== null && "code" in first ? String(first.code) : "";
  if (code === "ECONNREFUSED")
    return new AiError({ code: "connection_refused", subject: address.server.split(":").at(-1) });
  if (NOT_HTTP.test(code)) return new AiError({ code: "wrong_api" });
  return new AiError({ code: "connection_timeout", subject: address.host });
};

/** An AiError never carries the request, which holds the key. */
const sendPinned = Effect.fnUntraced(function* (
  address: AiAddress,
  found: HostAddresses,
  request: HttpClientRequest.HttpClientRequest,
) {
  const client = yield* pinnedTo(found.addresses);
  const response = yield* client.execute(request).pipe(
    // A failed client span records the error, which holds the request.
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError((error) => failureOf(address, error)),
  );
  if (response.status >= 300 && response.status < 400)
    return yield* new AiError({ code: "wrong_api" });
  return response;
});

/** Sends to the addresses in `found`, and to a public one only over https. */
export const sendTo = Effect.fnUntraced(function* (
  address: AiAddress,
  found: HostAddresses,
  request: HttpClientRequest.HttpClientRequest,
) {
  if (isInsecure(address, found)) return yield* new AiError({ code: "address_insecure" });
  return yield* sendPinned(address, found, request);
});

/**
 * With a fresh lookup, for what bots and text generators already use. Plain http to a public
 * address stays possible there: refusing it would stop bots that work today.
 */
export const send = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
  const address = parseAddress(new URL(request.url).origin);
  if (address === undefined) return yield* new AiError({ code: "address_invalid" });
  const found = yield* lookUp(address.host);
  if (found === undefined)
    return yield* new AiError({ code: "connection_timeout", subject: address.host });
  return yield* sendPinned(address, found, request);
});

/** An HttpClient with the rules of `send`, for callers that bring their own requests. */
export const layerHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    send(request).pipe(
      Effect.mapError(
        (error) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: error.message }),
          }),
      ),
    ),
  ),
);
