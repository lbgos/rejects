// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's HTTP server cannot break off an answer.
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Vault from "./VaultClient.ts";

it.live("a vault that dies inside its answer is one that is not answering", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const socket = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "vault-" }), "s");
    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const server = NodeHttp.createServer((request, response) => {
          request.resume();
          request.on("end", () => {
            response.writeHead(200, { "content-length": "100" });
            response.write("{", () => response.destroy());
          });
        });
        await new Promise<void>((resolve) => server.listen(socket, resolve));
        return server;
      }),
      (server) => Effect.sync(() => server.close()),
    );
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubEnv("REJECTS_VAULT_SOCKET", socket)),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    const error = yield* Vault.VaultClient.pipe(
      Effect.flatMap((vault) => vault.call("/state", {}, Schema.Struct({}))),
      Effect.flip,
      Effect.provide(Vault.layer),
    );
    assert.deepInclude(error, { message: "The vault is not answering.", unavailable: true });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
