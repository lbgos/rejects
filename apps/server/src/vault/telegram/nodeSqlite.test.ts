import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { LogManager } from "@mtcute/core/utils.js";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { openDatabase, sessionStorage } from "./nodeSqlite.ts";
import { vaultPlatform } from "./platform.ts";

const platform = vaultPlatform(() => undefined);
const bytes = (value: Uint8Array | null) => (value === null ? null : [...value]);

const open = (file: string) =>
  Effect.promise(async () => {
    const storage = sessionStorage(file);
    storage.driver.setup(new LogManager(undefined, platform), platform);
    await storage.driver.load();
    return storage;
  });

it.layer(NodeServices.layer)("nodeSqlite", (it) => {
  it.effect("keeps mtcute's session in a 0600 file across a reopen", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "tg-session-" });
      const file = (yield* Path.Path).join(dir, "account.db");
      const key = Uint8Array.from({ length: 256 }, (_, i) => (i * 7) & 0xff);
      // A marked channel id beyond 32 bits, and an access hash at the edge of a signed 64-bit long.
      const channelId = -1_002_147_483_648_123;

      const first = yield* open(file);
      first.authKeys.set(2, key);
      first.kv.set("state", Uint8Array.of(1, 2, 3));
      first.peers.store({
        id: channelId,
        accessHash: "-9223372036854775807",
        isMin: false,
        usernames: ["sadok"],
        updated: 1,
        complete: Uint8Array.of(9),
      });
      assert.strictEqual(first.kv.get("state"), null);
      yield* Effect.promise(async () => first.driver.save());
      assert.deepStrictEqual(bytes(first.kv.get("state")), [1, 2, 3]);
      assert.deepStrictEqual(bytes(first.authKeys.get(2)), [...key]);
      assert.strictEqual(first.peers.getByUsername("sadok")?.id, channelId);
      yield* Effect.promise(() => first.driver.destroy());
      assert.strictEqual((yield* fs.stat(file)).mode & 0o777, 0o600);

      const second = yield* open(file);
      assert.deepStrictEqual(bytes(second.authKeys.get(2)), [...key]);
      assert.deepStrictEqual(bytes(second.kv.get("state")), [1, 2, 3]);
      const peer = second.peers.getById(channelId);
      assert.strictEqual(peer?.id, channelId);
      assert.strictEqual(peer?.accessHash, "-9223372036854775807");
      yield* Effect.promise(() => second.driver.destroy());
    }),
  );
});

it("rolls back only the inner part of a nested transaction", () => {
  const db = openDatabase(":memory:");
  db.exec("create table t (n integer)");
  const insert = db.prepare<[number]>("insert into t (n) values (?)");
  const count = () => (db.prepare("select count(*) as c from t").get() as { c: number }).c;
  assert.throws(() =>
    db.transaction(() => {
      insert.run(1);
      throw new Error("outer");
    })(),
  );
  assert.strictEqual(count(), 0);
  db.transaction(() => {
    insert.run(1);
    assert.throws(() =>
      db.transaction(() => {
        insert.run(2);
        throw new Error("inner");
      })(),
    );
  })();
  assert.strictEqual(count(), 1);
  db.close();
});
