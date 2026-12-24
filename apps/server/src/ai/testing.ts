// @effect-diagnostics nodeBuiltinImport:off - a fake model server on loopback.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as Effect from "effect/Effect";

export interface FakeRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

interface FakeServerOptions {
  /** The only key it takes; undefined: it asks for none. */
  readonly key: string | undefined;
  /** It shows its model list to anybody; only the rest wants the key. */
  readonly isListOpen?: boolean;
  readonly models?: ReadonlyArray<object>;
  /** The POST routes it has, such as `/v1/messages`. */
  readonly routes?: ReadonlyArray<string>;
  /** The model's text, or the status it refuses with. */
  readonly answer?: () => string | number;
  readonly redirectTo?: string;
  /** What llama.cpp says at `/props`. */
  readonly props?: object;
  /** Holds every answer back while this returns a promise. */
  readonly holds?: () => Promise<void> | undefined;
  /** Cuts the line on every POST, or says 503 instead. */
  readonly isBusy?: (path: string) => "cut" | "503" | undefined;
}

/** A model server that keeps every request it gets, headers included. */
export const fakeServer = Effect.fn("ai.testing.fakeServer")(function* (
  options: FakeServerOptions,
) {
  const requests: Array<FakeRequest> = [];
  const reply = (request: FakeRequest): readonly [number, unknown] => {
    const { key, models = [{ id: "oak-27b" }], routes = ["/v1/messages"] } = options;
    const path = request.url?.split("?")[0] ?? "";
    const given = request.headers.authorization ?? request.headers["x-api-key"];
    const isOpen = options.isListOpen === true && path === "/v1/models";
    if (key !== undefined && !isOpen && given !== `Bearer ${key}` && given !== key)
      return [401, { error: { message: `bad key ${String(given)}` } }];
    if (options.props !== undefined && path === "/props") return [200, options.props];
    if (request.method === "GET")
      return path === "/v1/models" ? [200, { data: models }] : [404, { error: {} }];
    if (options.isBusy?.(path) === "503") return [503, { error: {} }];
    if (!routes.includes(path)) return [404, { error: {} }];
    if (request.body === "{}") return [400, { error: { message: "model is missing" } }];
    const content = options.answer?.() ?? "The one named tank.";
    if (typeof content === "number") return [content, { error: {} }];
    return path === "/v1/messages"
      ? [200, { content: [{ type: "text", text: content }] }]
      : [200, { choices: [{ message: { content } }] }];
  };
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const created = NodeHttp.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
        request.on("end", () => {
          const { method, url, headers } = request;
          const received = { method, url, headers, body };
          requests.push(received);
          if (options.redirectTo !== undefined) {
            response.writeHead(307, { location: `${options.redirectTo}${url ?? ""}` }).end();
            return;
          }
          if (method === "POST" && options.isBusy?.(url ?? "") === "cut") {
            request.socket.destroy();
            return;
          }
          const answer = () => {
            const [status, content] = reply(received);
            response.writeHead(status, { "content-type": "application/json" });
            response.end(JSON.stringify(content));
          };
          const held = options.holds?.();
          if (held === undefined) answer();
          else void held.then(answer);
        });
      });
      created.listen(0, "127.0.0.1", () => resume(Effect.succeed(created)));
    }),
    (created) =>
      Effect.callback<void>((resume) => {
        created.closeAllConnections();
        created.close(() => resume(Effect.void));
      }),
  );
  const { port } = server.address() as NodeNet.AddressInfo;
  return { requests, port, at: (host: string) => `http://${host}:${port}` };
});
