import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CallPolicy } from "../policy/CallPolicy.ts";
import { layer, type Questions, SYSTEM_ONE_KEY, SystemOne } from "./SystemOne.ts";

const QUESTIONS = {
  important: { type: "noul", instructions: "Important?" },
  category: {
    type: "choice",
    instructions: "What kind?",
    criteria: { person: "A person.", bulk: "Bulk mail." },
  },
  urgency: { type: "score", instructions: "How urgent?", criteria: ["Not urgent.", "Urgent."] },
} satisfies Questions;

const ANSWERS = {
  important: { type: "noul", noul: 0.93 },
  category: {
    type: "choice",
    choice: "person",
    confidence: 0.88,
    probabilities: { person: 0.88, bulk: 0.12 },
  },
  urgency: {
    type: "score",
    score: 0.7,
    confidence: 0.7,
    legend: { "0": "Not urgent.", "1": "Urgent." },
    probabilities: { "0": 0.3, "1": 0.7 },
  },
};

const LAN = "http://10.0.0.5:8000/v1/systemone";
const settings = (url: string, mode = "shadow") =>
  JSON.stringify({ url, model: "clef-flash", mode });

interface Sent {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

const gate = (input: {
  readonly settings?: string;
  readonly key?: string;
  readonly reply?: Effect.Effect<Response>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(config.stateDir, { recursive: true });
    if (input.settings !== undefined)
      yield* fs.writeFileString(path.join(config.stateDir, "system-one.json"), input.settings);
    const sent: Array<Sent> = [];
    const http = HttpClient.make((request) => {
      sent.push({
        url: request.url,
        authorization: request.headers.authorization,
        body:
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : undefined,
      });
      return (input.reply ?? Effect.succeed(Response.json({ answers: ANSWERS }))).pipe(
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      );
    });
    const systemOne = yield* SystemOne.pipe(
      Effect.provide(
        layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient.HttpClient, http),
              Layer.mock(ServerSecretStore.ServerSecretStore)({
                get: (name) =>
                  Effect.succeed(
                    name === SYSTEM_ONE_KEY && input.key !== undefined
                      ? Option.some(new TextEncoder().encode(input.key))
                      : Option.none(),
                  ),
              }),
            ),
          ),
        ),
      ),
    );
    return { systemOne, sent };
  });

const decide = {
  state: "From: Dana\nSubject: Lunch?",
  questions: QUESTIONS,
  operation: "test.gate",
};

const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-system-one-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const provided = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(testLayer));

describe("SystemOne", () => {
  it.effect.each([
    { case: "without a key", key: undefined, authorization: undefined },
    { case: "with a key", key: "k-123\n", authorization: "Bearer k-123" },
  ])("answers noul, choice and score $case", ({ key, authorization }) =>
    provided(
      Effect.gen(function* () {
        const { systemOne, sent } = yield* gate({
          settings: settings(LAN),
          ...(key === undefined ? {} : { key }),
        });
        assert.strictEqual(yield* systemOne.mode, "shadow");
        const answers = yield* systemOne.decide(decide);
        assert.deepStrictEqual(Option.getOrUndefined(answers), {
          important: 0.93,
          category: { choice: "person", probabilities: { person: 0.88, bulk: 0.12 } },
          urgency: { score: 0.7, probabilities: { "0": 0.3, "1": 0.7 } },
        });
        assert.deepStrictEqual(sent, [
          {
            url: LAN,
            authorization,
            body: { model: "clef-flash", state: decide.state, questions: QUESTIONS },
          },
        ]);
      }),
    ),
  );

  it.effect.each([
    { case: "a non-200 reply", reply: new Response("GPU memory exhausted.", { status: 503 }) },
    {
      case: "a missing answer",
      reply: Response.json({
        answers: { important: ANSWERS.important, category: ANSWERS.category },
      }),
    },
    {
      case: "a probability above 1",
      reply: Response.json({ answers: { ...ANSWERS, important: { type: "noul", noul: 1.2 } } }),
    },
    {
      case: "a choice outside the options",
      reply: Response.json({
        answers: { ...ANSWERS, category: { ...ANSWERS.category, choice: "spam" } },
      }),
    },
    {
      case: "an answer of another type",
      reply: Response.json({ answers: { ...ANSWERS, category: ANSWERS.important } }),
    },
    { case: "a body that is not JSON", reply: new Response("<html>502</html>") },
  ])("gives none on $case", ({ reply }) =>
    provided(
      Effect.gen(function* () {
        const { systemOne } = yield* gate({
          settings: settings(LAN),
          reply: Effect.succeed(reply),
        });
        assert.isTrue(Option.isNone(yield* systemOne.decide(decide)));
      }),
    ),
  );

  it.effect("gives none when the endpoint does not answer in time", () =>
    provided(
      Effect.gen(function* () {
        const { systemOne } = yield* gate({ settings: settings(LAN), reply: Effect.never });
        const fiber = yield* Effect.forkChild(systemOne.decide(decide));
        yield* TestClock.adjust("20 seconds");
        assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
      }),
    ),
  );

  it.effect.each([
    { case: "a public name", url: "https://gate.example/v1/systemone", asked: true },
    { case: "a private address", url: LAN, asked: false },
    { case: "loopback", url: "http://127.0.0.1:8000/v1/systemone", asked: false },
  ])("asks the call policy only for $case", ({ url, asked }) =>
    provided(
      Effect.gen(function* () {
        const { systemOne, sent } = yield* gate({ settings: settings(url) });
        const consulted: Array<string> = [];
        const answers = yield* systemOne.decide(decide).pipe(
          Effect.provideService(CallPolicy, {
            ...CallPolicy.defaultValue(),
            outside: (service) =>
              Effect.sync(() => consulted.push(service)).pipe(
                Effect.as(Option.some("Zero data retention is on.")),
              ),
          }),
        );
        assert.deepStrictEqual(consulted, asked ? ["system-one"] : []);
        assert.strictEqual(Option.isSome(answers), !asked);
        assert.strictEqual(sent.length, asked ? 0 : 1);
      }),
    ),
  );

  it.effect.each([
    { case: "no file", settings: undefined },
    { case: "an invalid file", settings: "{" },
    { case: "mode off", settings: settings(LAN, "off") },
  ])("is off with $case", ({ settings: file }) =>
    provided(
      Effect.gen(function* () {
        const { systemOne, sent } = yield* gate(file === undefined ? {} : { settings: file });
        assert.strictEqual(yield* systemOne.mode, "off");
        assert.isTrue(Option.isNone(yield* systemOne.decide(decide)));
        assert.strictEqual(sent.length, 0);
      }),
    ),
  );
});
