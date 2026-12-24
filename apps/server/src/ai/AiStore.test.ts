import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import * as AiStore from "./AiStore.ts";

/** Each build reads the file again, like a restart. */
const build = Layer.build(Layer.fresh(AiStore.layer)).pipe(
  Effect.map(Context.get(AiStore.AiStore)),
);
const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "ai-store-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const aiFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join((yield* ServerConfig.ServerConfig).stateDir, "ai.json");
});
const workshop = {
  id: "workshop",
  statement: { server: "http://192.0.2.20:8000", ownHardware: true },
};

describe("AiStore", () => {
  it.effect("saves under the next revision, keeps unknown fields and refuses a stale one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* aiFile;
      const store = yield* build;
      yield* store.change(0, (current) =>
        Effect.succeed([undefined, { ...current, connections: [workshop], later: { kept: 1 } }]),
      );
      assert.strictEqual((yield* fs.stat(file)).mode & 0o777, 0o600);

      const restarted = yield* build;
      const stale = yield* restarted
        .change(0, (current) => Effect.succeed([undefined, { ...current, connections: [] }]))
        .pipe(Effect.flip);
      assert.strictEqual(stale._tag, "AiChangedElsewhereError");
      yield* restarted.change(1, (current) => Effect.succeed([undefined, current]));
      const after = yield* restarted.file;
      assert.strictEqual(after.revision, 1);
      assert.deepStrictEqual(after.connections, [workshop]);
      assert.deepStrictEqual(after.later, { kept: 1 });
    }).pipe(Effect.scoped, Effect.provide(layerFiles)),
  );

  it.effect("a change only the engine tells of raises the revision and ends no open form", () =>
    Effect.gen(function* () {
      const store = yield* build;
      const save = (basedOn: number) =>
        store
          .change(basedOn, (file) => Effect.succeed([undefined, { ...file, step: basedOn }]))
          .pipe(
            Effect.result,
            Effect.map(({ _tag }) => _tag),
          );
      assert.strictEqual(yield* save(0), "Success");
      for (const step of ["a", "b"])
        yield* store.announce((file) => Effect.succeed({ ...file, step }));
      assert.strictEqual((yield* store.file).revision, 3);
      assert.deepStrictEqual(
        [yield* save(0), yield* save(4), yield* save(1), yield* save(3)],
        ["Failure", "Failure", "Success", "Failure"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerFiles)),
  );

  it.effect("leaves a file it can't read alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* aiFile;
      yield* fs.writeFileString(file, "{ half a file");
      const store = yield* build;
      const refused = yield* store
        .change(null, (current) => Effect.succeed([undefined, { ...current, connections: [] }]))
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "AiStoreUnreadableError");
      assert.deepStrictEqual((yield* store.file).connections, []);
      assert.strictEqual(yield* fs.readFileString(file), "{ half a file");
    }).pipe(Effect.scoped, Effect.provide(layerFiles)),
  );
});
