import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthEnvironmentScopes,
  AuthSessionId,
  BOT_SWITCH_ENDPOINT,
  ExecutionEnvironmentCapabilities,
  SuperlabCapability,
  ThreadId,
  type BotRecord,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as BotStore from "./BotStore.ts";
import * as BotSwitch from "./BotSwitch.ts";
import { route } from "./botSwitchHttp.ts";

const BOT = ThreadId.make("bot");
const changedAt = "2026-12-23T14:00:00Z";
const off = { enabled: false, revision: 1, changedAt };
const on = { enabled: true, revision: 2, changedAt };

const layerStore = Layer.mock(BotStore.BotStore)({
  owner: (id) => Effect.succeed(id === BOT ? ({ threadId: BOT } as BotRecord) : undefined),
});
/** Each build reads the file again, like a restart. */
const build = Layer.build(Layer.fresh(BotSwitch.layer.pipe(Layer.provide(layerStore)))).pipe(
  Effect.map(Context.get(BotSwitch.BotSwitch)),
);
const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "bot-switch-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const invalid = {
  error: { code: "invalid", message: "Something here is not valid. Check it and try again." },
};
const stale = {
  error: { code: "stale_revision", message: "Another switch setting is already in force." },
};

const decodeSuperlab = Schema.decodeSync(SuperlabCapability);
const decodeCapabilities = Schema.decodeSync(ExecutionEnvironmentCapabilities);
const decodeScopes = Schema.decodeUnknownSync(AuthEnvironmentScopes);
const serve = (botSwitch: BotSwitch.BotSwitchShape, stop: Effect.Effect<void>) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        route(botSwitch, stop).pipe(
          Layer.provideMerge(
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({
              authenticateHttpRequest: (request) =>
                Effect.succeed({
                  sessionId: AuthSessionId.make("session-1"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes: decodeScopes(
                    (request.headers["x-scopes"] ?? "").split(",").filter(Boolean),
                  ),
                }),
            }),
          ),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(() => dispose()),
  ).pipe(
    Effect.map(
      ({ handler }) =>
        (body: object, scopes = "settings:write,providers:manage") =>
          Effect.promise(async () => {
            const response = await handler(
              new Request(`http://rejects.test${BOT_SWITCH_ENDPOINT.path}`, {
                method: "POST",
                headers: { "x-scopes": scopes, "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
            );
            return { status: response.status, answer: (await response.json()) as unknown };
          }),
    ),
  );

describe("BotSwitch", () => {
  it.effect("lets only a bot's own chat go on after a restart, on and under its cap", () =>
    Effect.gen(function* () {
      let capped = false;
      const other = ThreadId.make("side");
      const botSwitch = yield* Layer.build(
        Layer.fresh(
          BotSwitch.layer.pipe(
            Layer.provide(
              Layer.mock(BotStore.BotStore)({
                // The bot owns both threads; only one is its chat.
                owner: (id) =>
                  Effect.succeed(
                    id === BOT || id === other ? ({ threadId: BOT } as BotRecord) : undefined,
                  ),
                assertBudget: () =>
                  capped
                    ? Effect.fail(new BotStore.BotStoreError({ operation: "cap" }))
                    : Effect.void,
              }),
            ),
          ),
        ),
      ).pipe(Effect.map(Context.get(BotSwitch.BotSwitch)));
      const resumes = Effect.forEach([BOT, other, ThreadId.make("deleted")], (id) =>
        botSwitch.resumesAfterRestart(id),
      );
      assert.deepEqual(yield* resumes, [true, false, false]);
      capped = true;
      assert.deepEqual(yield* resumes, [false, false, false]);
      capped = false;
      yield* botSwitch.set(off, Effect.void);
      assert.deepEqual(yield* resumes, [false, false, false]);
    }).pipe(Effect.provide(layerFiles)),
  );

  it.effect("answers the hub as the contract says, and takes no other credential", () =>
    Effect.gen(function* () {
      const botSwitch = yield* build;
      assert.deepEqual(yield* botSwitch.inForce, { enabled: true, revision: 0, changedAt: null });
      const push = yield* serve(botSwitch, Effect.void);

      for (const lacking of ["orchestration:operate", "settings:write", "providers:manage"])
        assert.equal((yield* push(off, lacking)).status, 403);
      assert.equal(yield* botSwitch.enabled, true);

      const { changedAt: _changedAt, ...noTime } = off;
      const cases = [
        [off, 200, { enabled: false, revision: 1, applied: true }],
        [off, 200, { enabled: false, revision: 1, applied: true }],
        [on, 200, { enabled: true, revision: 2, applied: true }],
        [noTime, 400, invalid],
        [{ ...off, revision: 0 }, 400, invalid],
        [{ ...off, changedAt: "yesterday" }, 400, invalid],
        [off, 409, stale],
        [{ ...off, revision: 2 }, 409, stale],
      ] as const;
      for (const [request, status, answer] of cases)
        assert.deepEqual(yield* push(request), { status, answer });
      assert.deepEqual(yield* botSwitch.inForce, { enabled: true, revision: 2, changedAt });
    }).pipe(Effect.provide(layerFiles)),
  );

  it.effect("answers applied: false after 25 seconds, then the real state", () =>
    Effect.gen(function* () {
      const botSwitch = yield* build;
      const stopped = yield* Deferred.make<void>();
      const stops = yield* Ref.make(0);
      const stopping = yield* Deferred.make<void>();
      // The first try fails, which must not cut the answer short.
      const stop = Ref.updateAndGet(stops, (n) => n + 1).pipe(
        Effect.tap(() => Deferred.succeed(stopping, undefined)),
        Effect.flatMap((n) => (n === 1 ? Effect.fail("no answer") : Deferred.await(stopped))),
      );

      const first = yield* Effect.forkChild(botSwitch.set(off, stop), {
        startImmediately: true,
      });
      yield* Deferred.await(stopping);
      yield* TestClock.adjust("25 seconds");
      const answer = yield* Fiber.join(first);
      assert.deepEqual(answer, { enabled: false, revision: 1, applied: false });
      assert.equal(yield* botSwitch.enabled, false);
      assert.equal((yield* botSwitch.inForce).revision, 0);

      const again = yield* Effect.forkChild(botSwitch.set(off, stop), {
        startImmediately: true,
      });
      yield* Deferred.succeed(stopped, undefined);
      assert.equal((yield* Fiber.join(again)).applied, true);
      assert.equal(yield* Ref.get(stops), 2);
      assert.deepEqual(yield* botSwitch.inForce, off);
    }).pipe(Effect.provide(layerFiles)),
  );

  it.effect(
    "stops things beside a start under way and again after it, and starts nothing new",
    () =>
      Effect.gen(function* () {
        const botSwitch = yield* build;
        const order = yield* Ref.make<ReadonlyArray<string>>([]);
        const note = (entry: string) => Ref.update(order, (all) => [...all, entry]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const starting = yield* botSwitch
          .hold(
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(note("started")),
            ),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        const workers = yield* Queue.unbounded<"up" | "down">();
        yield* botSwitch
          .whileOn(
            Queue.offer(workers, "up").pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Queue.offer(workers, "down")),
            ),
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(started);
        assert.equal(yield* Queue.take(workers), "up");

        const stopping = yield* Deferred.make<void>();
        const stop = note("stop").pipe(Effect.andThen(Deferred.succeed(stopping, undefined)));
        const turningOff = yield* Effect.forkChild(botSwitch.set(off, Effect.asVoid(stop)), {
          startImmediately: true,
        });
        yield* Deferred.await(stopping);
        assert.equal(yield* Queue.take(workers), "down");
        const refused = yield* Effect.flip(botSwitch.hold(note("late")));
        assert.equal(refused.message, "Bots are off.");
        yield* botSwitch.holdIf(botSwitch.isBotThread(ThreadId.make("coding")), note("coding"));
        yield* Effect.flip(botSwitch.holdIf(botSwitch.isBotThread(BOT), note("late")));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(starting);
        assert.equal((yield* Fiber.join(turningOff)).applied, true);
        assert.deepEqual(yield* Ref.get(order), ["stop", "coding", "started", "stop"]);
        assert.equal(yield* Queue.size(workers), 0);
        yield* botSwitch.set(on, Effect.void);
        assert.equal(yield* Queue.take(workers), "up");
      }).pipe(Effect.provide(layerFiles)),
  );

  it.effect("starts what it kept while off once after On, over restarts", () =>
    Effect.gen(function* () {
      const task = (id: string) => ({
        id,
        botThreadId: BOT,
        title: "Saved secret",
        line: "Use it.",
        writes: true,
      });
      const started = yield* Queue.unbounded<string>();
      const start = ({ id }: { readonly id: string }) => Queue.offer(started, id);
      const starting = (botSwitch: BotSwitch.BotSwitchShape) =>
        Effect.forkScoped(botSwitch.startKept((kept) => Effect.asVoid(start(kept))));

      const before = yield* build;
      yield* before.set(off, Effect.void);
      yield* before.keep(task("first"));

      const after = yield* build;
      yield* starting(after);
      assert.equal(yield* Queue.size(started), 0);
      yield* after.set(on, Effect.void);
      assert.equal(yield* Queue.take(started), "first");
      // One that was refused just before On and saved just after it.
      yield* after.keep(task("second"));
      assert.equal(yield* Queue.take(started), "second");
      yield* after.keep(task("third"));
      assert.equal(yield* Queue.take(started), "third");

      const again = yield* build;
      yield* again.keep(task("fourth"));
      yield* starting(again);
      const next = yield* Queue.take(started);
      assert.notInclude(["first", "second"], next);
    }).pipe(Effect.scoped, Effect.provide(layerFiles)),
  );

  it.effect("keeps Off over a restart, and reads an unreadable file as off", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = (yield* Path.Path).join(
        (yield* ServerConfig.ServerConfig).stateDir,
        "bot-switch.json",
      );
      const before = yield* build;
      const superseded = yield* before
        .set(off, Effect.never)
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.equal((yield* before.set(on, Effect.void)).applied, true);
      assert.equal((yield* Fiber.join(superseded)).applied, false);
      yield* before.set({ ...off, revision: 3 }, Effect.void);

      const after = yield* build;
      assert.equal(yield* after.enabled, false);
      assert.deepEqual(yield* after.inForce, { ...off, revision: 3 });

      yield* TestClock.setTime(5_000);
      yield* after.set({ ...on, revision: 4 }, Effect.void);
      assert.equal(yield* (yield* build).onSince, 5_000);

      yield* fs.writeFileString(file, '{"enabled": tr');
      const broken = yield* build;
      assert.deepEqual(yield* broken.inForce, { enabled: false, revision: 0, changedAt: null });
      yield* Effect.flip(broken.hold(Effect.void));
      assert.equal((yield* broken.set({ ...on, revision: 1 }, Effect.void)).applied, true);
      yield* broken.hold(Effect.void);
    }).pipe(Effect.provide(layerFiles)),
  );
});

describe("Superlab capability", () => {
  it("reads every state in the contract, and what later slices add", () => {
    const base = { contract: 1, features: ["switch"] };
    const states = [
      { ...base, switchRevision: 0, switchEnabled: true, switchChangedAt: null },
      {
        contract: 1,
        features: ["switch", "ai", "complete"],
        switchRevision: 1,
        switchEnabled: false,
        switchChangedAt: changedAt,
        aiRevision: 7,
      },
      {
        contract: 1,
        features: [
          "switch",
          "ai",
          "limits",
          "fallback",
          "private",
          "voice",
          "voiceRealtime",
          "complete",
        ],
        switchRevision: 2,
        switchEnabled: true,
        switchChangedAt: changedAt,
        aiRevision: 41,
      },
      { ...base, switchRevision: 0, switchEnabled: false, switchChangedAt: null },
    ];
    for (const superlab of states) {
      assert.deepEqual(decodeSuperlab(superlab), superlab);
      assert.deepEqual(
        decodeCapabilities({
          repositoryIdentity: true,
          superlab,
        }).superlab,
        superlab,
      );
    }
  });
});
