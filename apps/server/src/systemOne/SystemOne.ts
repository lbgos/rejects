/** A local decision model answers questions about a state in one forward pass, with no text output. */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CallPolicy } from "../policy/CallPolicy.ts";
import { isLoopbackHost, isPrivateNetworkAddress } from "../startupAccess.ts";

export const SYSTEM_ONE_KEY = "system-one-key";
const DEFAULT_TIMEOUT = Duration.seconds(20);

export const SystemOneMode = Schema.Literals(["off", "shadow", "on"]);
export type SystemOneMode = typeof SystemOneMode.Type;

export const SystemOneSettings = Schema.Struct({
  url: Schema.String.check(Schema.isPattern(/^https?:\/\/\S+$/)),
  model: Schema.String.check(Schema.isMinLength(1)),
  mode: SystemOneMode,
});
export type SystemOneSettings = typeof SystemOneSettings.Type;
const decodeSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(SystemOneSettings));

export type Question =
  | {
      readonly type: "noul";
      readonly instructions: string;
      readonly criteria?: { readonly true?: string; readonly false?: string };
    }
  | {
      readonly type: "choice";
      readonly instructions: string;
      readonly criteria: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "score";
      readonly instructions: string;
      readonly criteria: ReadonlyArray<string>;
    };

export type Questions = Readonly<Record<string, Question>>;

export type Answer<Q extends Question> = Q extends { readonly type: "noul" }
  ? number
  : Q extends { readonly type: "choice"; readonly criteria: infer C }
    ? {
        readonly choice: keyof C & string;
        readonly probabilities: Readonly<Record<keyof C & string, number>>;
      }
    : { readonly score: number; readonly probabilities: Readonly<Record<string, number>> };

export type Answers<Q extends Questions> = { readonly [K in keyof Q]: Answer<Q[K]> };

const Reply = Schema.Struct({ answers: Schema.Record(Schema.String, Schema.Unknown) });

const isProbability = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

/** Every key must carry a probability; extra keys in the answer are ignored. */
const probabilitiesOf = (value: unknown, keys: ReadonlyArray<string>) => {
  const read: Record<string, number> = {};
  for (const key of keys) {
    const probability = field(value, key);
    if (!isProbability(probability)) return undefined;
    read[key] = probability;
  }
  return read;
};

const answerOf = (question: Question, raw: unknown): unknown => {
  if (field(raw, "type") !== question.type) return undefined;
  switch (question.type) {
    case "noul": {
      const noul = field(raw, "noul");
      return isProbability(noul) ? noul : undefined;
    }
    case "choice": {
      const options = Object.keys(question.criteria);
      const choice = field(raw, "choice");
      const probabilities = probabilitiesOf(field(raw, "probabilities"), options);
      return typeof choice === "string" && options.includes(choice) && probabilities
        ? { choice, probabilities }
        : undefined;
    }
    case "score": {
      const score = field(raw, "score");
      const probabilities = probabilitiesOf(
        field(raw, "probabilities"),
        question.criteria.map((_, level) => String(level)),
      );
      return typeof score === "number" && Number.isFinite(score) && probabilities
        ? { score, probabilities }
        : undefined;
    }
  }
};

/** None unless every asked id is answered with its own type and every probability lies in [0, 1]. */
const decodeAnswers = <Q extends Questions>(
  questions: Q,
  answers: Readonly<Record<string, unknown>>,
): Option.Option<Answers<Q>> => {
  const decoded: Record<string, unknown> = {};
  for (const [id, question] of Object.entries(questions)) {
    const answer = answerOf(question, answers[id]);
    if (answer === undefined) return Option.none();
    decoded[id] = answer;
  }
  // Each entry above was checked against its own question's type.
  return Option.some(decoded as Answers<Q>);
};

/** A literal loopback or private address stays on this network; a DNS name can resolve anywhere. */
const isLocalEndpoint = (url: string) => {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return host.length > 0 && (isLoopbackHost(host) || isPrivateNetworkAddress(host));
};

export class SystemOne extends Context.Service<
  SystemOne,
  {
    readonly mode: Effect.Effect<SystemOneMode>;
    /** None when off, refused by policy, unreachable, slow, or the answer does not match the questions. */
    readonly decide: <Q extends Questions>(input: {
      readonly state: string;
      readonly questions: Q;
      readonly operation: string;
      readonly timeout?: Duration.Input;
    }) => Effect.Effect<Option.Option<Answers<Q>>>;
  }
>()("t3/systemOne/SystemOne") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;
  const file = path.join(config.stateDir, "system-one.json");

  const settings = fs.readFileString(file).pipe(
    Effect.flatMap(decodeSettings),
    Effect.asSome,
    Effect.catch((cause) =>
      cause._tag === "PlatformError" && cause.reason._tag === "NotFound"
        ? Effect.succeedNone
        : Effect.logWarning("system-one.json on the server is invalid; the gate is off.").pipe(
            Effect.as(Option.none<SystemOneSettings>()),
          ),
    ),
  );

  const skip = (operation: string, reason: string) =>
    Effect.logWarning("System One gave no answer", { operation, reason }).pipe(
      Effect.as(Option.none<never>()),
    );

  /** The answers by question id as the endpoint sent them, or none. */
  const ask = Effect.fn("SystemOne.ask")(function* (input: {
    readonly state: string;
    readonly questions: Questions;
    readonly operation: string;
    readonly timeout: Duration.Input;
  }) {
    const current = yield* settings;
    if (Option.isNone(current) || current.value.mode === "off")
      return Option.none<Readonly<Record<string, unknown>>>();
    const { url, model } = current.value;
    if (!isLocalEndpoint(url)) {
      const refused = yield* (yield* CallPolicy).outside("system-one");
      if (Option.isSome(refused)) return yield* skip(input.operation, refused.value);
    }
    const key = yield* secrets.get(SYSTEM_ONE_KEY).pipe(Effect.option, Effect.map(Option.flatten));
    const post = HttpClientRequest.post(url);
    return yield* (
      Option.isSome(key)
        ? post.pipe(HttpClientRequest.bearerToken(new TextDecoder().decode(key.value).trim()))
        : post
    ).pipe(
      HttpClientRequest.bodyJson({ model, state: input.state, questions: input.questions }),
      Effect.flatMap((request) => http.execute(request)),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Reply)),
      Effect.timeout(input.timeout),
      Effect.map((reply) => Option.some(reply.answers)),
      Effect.catch((cause) => skip(input.operation, cause.message)),
    );
  });

  const decide = <Q extends Questions>(input: {
    readonly state: string;
    readonly questions: Q;
    readonly operation: string;
    readonly timeout?: Duration.Input;
  }): Effect.Effect<Option.Option<Answers<Q>>> =>
    ask({ ...input, timeout: input.timeout ?? DEFAULT_TIMEOUT }).pipe(
      Effect.flatMap((answers): Effect.Effect<Option.Option<Answers<Q>>> => {
        if (Option.isNone(answers)) return Effect.succeedNone;
        const decoded = decodeAnswers(input.questions, answers.value);
        return Option.isSome(decoded)
          ? Effect.succeed(decoded)
          : skip(input.operation, "The answer does not match the questions.");
      }),
      Effect.withSpan(input.operation),
    );

  return SystemOne.of({
    mode: settings.pipe(
      Effect.map((current) => (Option.isSome(current) ? current.value.mode : "off")),
    ),
    decide,
  });
});

export const layer = Layer.effect(SystemOne, make);
