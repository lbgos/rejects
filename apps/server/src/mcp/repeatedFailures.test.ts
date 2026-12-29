import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as BotStore from "../bots/BotStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";

const bot = ThreadId.make("bot");
const coder = ThreadId.make("coder");

// Failures travel as they do from the bridge and web tools: the result text is the message alone.
const Flaky = Toolkit.make(
  Tool.make("flaky", {
    parameters: Schema.Struct({ page: Schema.String, error: Schema.String }),
    success: Schema.String,
    failure: OrchestratorMcpFailure,
  }),
);

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

type Args = { readonly page: string; readonly error: string };
/** An empty `error` succeeds; "denied" is a refusal. */
const at = (page: string, error = "timeout"): Args => ({ page, error });
const refusedAt = (page: string) => at(page, "denied");

/** A bot's server with the one tool. Pages named `slow…` wait at the gate until it opens. */
const world = Effect.gen(function* () {
  let run = RunId.make("run-1");
  const ran: Array<string> = [];
  const arrived = yield* Queue.unbounded<string>();
  const gate = yield* Latch.make();
  const layer = McpHttpServer.toolkitRegistration(
    Flaky,
    McpToolAccess.toLayer(Flaky, {
      flaky: McpToolAccess.reads(({ page, error }) =>
        Effect.gen(function* () {
          ran.push(page);
          if (page.startsWith("slow")) {
            yield* Queue.offer(arrived, page);
            yield* gate.await;
          }
          if (!error) return "ok";
          return yield* new OrchestratorMcpFailure({
            code: error === "denied" ? "capability_denied" : "orchestration_error",
            message: error,
          });
        }),
      ),
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(BotStore.BotStore)({
          owner: (id) => Effect.succeed(id === bot ? ({ threadId: bot } as never) : undefined),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          // Yields like the real read, so that calls ending together can interleave.
          getThreadShell: () =>
            Effect.andThen(
              Effect.yieldNow,
              Effect.sync(() => ({ activeRunId: run }) as OrchestrationV2ThreadShell),
            ),
        }),
      ),
    ),
  );
  const server = Context.get(yield* Layer.build(layer), McpServer.McpServer);
  /** True when the call was refused without being run. */
  const call = (args: Args, threadId = bot) =>
    Effect.suspend(() => {
      const before = ran.length;
      return server.callTool({ name: "flaky", arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment"),
          requestNamespace: "session",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.map(() => ran.length === before),
      );
    });
  const refused = (calls: ReadonlyArray<Args>) => Effect.forEach(calls, (args) => call(args));
  return {
    call,
    refused,
    arrived,
    gate,
    nextRun: () => {
      run = RunId.make("run-2");
    },
  };
});

it.effect.each([
  {
    case: "two different pages failing alike do not block a third",
    calls: [at("a"), at("b"), at("c")],
    refused: [false, false, false],
  },
  {
    case: "the same page is not asked a third time, another still is",
    calls: [at("a"), { error: "timeout", page: "a" }, at("a"), at("b")],
    refused: [false, false, true, false],
  },
  {
    case: "five pages failing alike are stopped at the fifth",
    calls: [at("a"), at("b"), at("c"), at("d"), at("e")],
    refused: [false, false, false, false, true],
  },
  {
    case: "two refused calls do not take the tool away from a third that may pass",
    calls: [refusedAt("x"), refusedAt("y"), at("z", "")],
    refused: [false, false, false],
  },
  {
    case: "a success counts anew",
    calls: [at("a"), at("a"), at("b", ""), at("a")],
    refused: [false, false, false, false],
  },
  {
    case: "another error counts anew",
    calls: [at("a"), at("a"), at("b", "offline"), at("a")],
    refused: [false, false, false, false],
  },
])("$case", ({ calls, refused }) =>
  Effect.gen(function* () {
    const tool = yield* world;
    assert.deepEqual(yield* tool.refused(calls), refused);
  }),
);

it.effect("counts only the run that failed, and only bots", () =>
  Effect.gen(function* () {
    const tool = yield* world;
    yield* tool.refused([at("a"), at("a")]);
    tool.nextRun();
    assert.isFalse(yield* tool.call(at("a")));
    for (let n = 0; n < 3; n++) assert.isFalse(yield* tool.call(at("c"), coder));
  }),
);

it.effect("lets a refused tool try again a minute after it last failed", () =>
  Effect.gen(function* () {
    const tool = yield* world;
    yield* tool.refused([at("a"), at("b"), at("c"), at("d")]);
    yield* TestClock.adjust("59 seconds");
    // A refused call is no failure, so asking on does not put the minute off.
    assert.isTrue(yield* tool.call(at("a", "")));
    yield* TestClock.adjust("1 second");
    assert.isFalse(yield* tool.call(at("a", "")));
  }),
);

it.effect("counts failures that each take longer than a minute", () =>
  Effect.gen(function* () {
    const tool = yield* world;
    for (let n = 0; n < 2; n++) {
      const slow = yield* Effect.forkChild(tool.call(at("slow-a")));
      yield* Queue.take(tool.arrived);
      yield* TestClock.adjust("90 seconds");
      yield* tool.gate.open;
      yield* Fiber.join(slow);
      yield* tool.gate.close;
    }
    assert.isTrue(yield* tool.call(at("slow-a")));
  }),
);

it.effect("counts every failure of calls under way at the same time", () =>
  Effect.gen(function* () {
    const tool = yield* world;
    const together = yield* Effect.forEach([at("slow-a"), at("slow-a")], (args) =>
      Effect.forkChild(tool.call(args)),
    );
    yield* Queue.take(tool.arrived);
    yield* Queue.take(tool.arrived);
    yield* tool.gate.open;
    for (const call of together) yield* Fiber.join(call);
    // Twice this page, and twice of the four the tool gets.
    assert.deepEqual(yield* tool.refused([at("slow-a"), at("b"), at("c"), at("d")]), [
      true,
      false,
      false,
      true,
    ]);
  }),
);
