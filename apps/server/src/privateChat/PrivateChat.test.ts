// @effect-diagnostics nodeBuiltinImport:off - the fake model server needs raw control of its sockets.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthEnvironmentScopes,
  AuthSessionId,
  PRIVATE_CHAT_ENDPOINTS,
  type PrivateEvent,
  type PrivateSendRequest,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpRouter } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { BotsOffError, BotSwitch } from "../bots/BotSwitch.ts";
import { layer as routes } from "./http.ts";
import * as PrivateChat from "./PrivateChat.ts";
import { PrivateModel, type PrivateTarget, PrivateTargetError } from "./PrivateModel.ts";

const MODEL = "oak-27b";
const OTHER_MODEL = "birch-7b";
/** `MODEL` as a list may also write it. */
const OTHER_NAME = "claude-fable-5-dd-b72-kao";
const PNG = Buffer.from("\x89PNG\r\n\x1a\n", "latin1").toString("base64");

const RequestBody = Schema.fromJsonString(
  Schema.Struct({
    model: Schema.String,
    messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })),
    temperature: Schema.Number,
    top_p: Schema.optionalKey(Schema.Number),
    max_tokens: Schema.optionalKey(Schema.Unknown),
    max_completion_tokens: Schema.optionalKey(Schema.Unknown),
    chat_template_kwargs: Schema.Unknown,
  }),
);
const decodeBody = Schema.decodeUnknownSync(RequestBody);

interface Call {
  readonly host: string | undefined;
  readonly body: typeof RequestBody.Type;
  readonly response: NodeHttp.ServerResponse;
  /** The engine cut the connection, or the answer ended. */
  readonly closed: Deferred.Deferred<void>;
}

const chunk = (delta: object, finish_reason: string | null = null, model = MODEL) =>
  `data: ${JSON.stringify({ model, choices: [{ delta, finish_reason }] })}\n\n`;
const say = ({ response }: Call, ...parts: ReadonlyArray<string>) => {
  if (!response.headersSent) response.writeHead(200, { "content-type": "text/event-stream" });
  for (const part of parts) response.write(part);
};
const finished = chunk({}, "stop");

/** A model server on loopback. Every question waits in `calls` until the test answers it. */
const makeModelServer = Effect.gen(function* () {
  const calls = yield* Queue.unbounded<Call>();
  const loads = yield* Queue.unbounded<Deferred.Deferred<void>>();
  const list = { status: 200, names: [MODEL, OTHER_MODEL] };
  const server = NodeHttp.createServer((request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(list.status);
      if (list.status === 503) {
        // Left open, so it closes only when the engine is done with it.
        const closed = Deferred.makeUnsafe<void>();
        response.on("close", () => Deferred.doneUnsafe(closed, Effect.void));
        response.flushHeaders();
        Queue.offerUnsafe(loads, closed);
        return;
      }
      response.end(JSON.stringify({ data: list.names.map((id) => ({ id })) }));
      return;
    }
    const closed = Deferred.makeUnsafe<void>();
    response.on("close", () => Deferred.doneUnsafe(closed, Effect.void));
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () =>
      Queue.offerUnsafe(calls, {
        host: request.headers.host,
        body: decodeBody(Buffer.concat(parts).toString()),
        response,
        closed,
      }),
    );
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );
  const { port } = server.address() as NodeNet.AddressInfo;
  return {
    port,
    list,
    next: Queue.take(calls),
    loadingSeen: Queue.take(loads).pipe(Effect.flatMap(Deferred.await)),
    server,
  };
});

interface State {
  chosen: PrivateTarget | undefined;
  unreachable: PrivateTargetError["reason"] | undefined;
  holds: boolean;
  /** What the check of the connection waits for. */
  checking: Effect.Effect<unknown>;
  on: boolean;
}

const setup = Effect.fnUntraced(function* (overrides: Partial<PrivateTarget> = {}) {
  const model = yield* makeModelServer;
  const state: State = {
    chosen: {
      connectionId: "workshop",
      connectionName: "Workshop",
      modelName: "Oak 27B",
      model: MODEL,
      isChosen: (listed) => listed === MODEL || listed === OTHER_NAME,
      local: true,
      pictures: false,
      scheme: "http",
      // No resolver knows this name, so a request that arrives was not looked up.
      host: "workshop.invalid",
      port: model.port,
      address: "127.0.0.1",
      basePath: "/v1",
      key: undefined,
      sampling: { temperature: 0.2 },
      reasoningEffort: undefined,
      stillHolds: Effect.suspend(() => state.checking).pipe(Effect.map(() => state.holds)),
      ...overrides,
    },
    unreachable: undefined,
    holds: true,
    checking: Effect.void,
    on: true,
  };
  const changes = yield* Queue.unbounded<void>();
  const off = yield* Deferred.make<void>();
  const refuseOff = Effect.andThen(Deferred.await(off), Effect.fail(new BotsOffError()));
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const context = yield* PrivateChat.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(PrivateModel, {
          chosen: Effect.suspend(() =>
            state.unreachable === undefined
              ? Effect.succeed(state.chosen)
              : Effect.fail(
                  new PrivateTargetError({ reason: state.unreachable, connectionName: "Workshop" }),
                ),
          ),
          speakLocal: Effect.succeed(true),
          changes: Stream.fromQueue(changes),
        }),
        Layer.succeed(BotSwitch, {
          ...BotSwitch.defaultValue(),
          enabled: Effect.sync(() => state.on),
          run: (work) =>
            state.on ? Effect.raceFirst(work, refuseOff) : Effect.fail(new BotsOffError()),
          whileOn: (worker) =>
            Effect.raceFirst(worker, Effect.andThen(refuseOff, Effect.never).pipe(Effect.orDie)),
        }),
      ),
    ),
    Layer.buildWithScope(scope),
  );
  const chat = Context.get(context, PrivateChat.PrivateChat);
  return {
    chat,
    state,
    model,
    restart: Scope.close(scope, Exit.void),
    turnOff: Effect.suspend(() => {
      state.on = false;
      return Deferred.succeed(off, undefined);
    }),
    editConnection: Effect.suspend(() => {
      state.holds = false;
      return Queue.offer(changes, undefined);
    }),
  };
});

const ask = (chatId: string, messageId: string, text = "Shorter."): PrivateSendRequest => ({
  chatId,
  messageId,
  text,
});
const codeOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => ("code" in error ? error.code : error._tag)),
  );

const decodeScopes = Schema.decodeUnknownSync(AuthEnvironmentScopes);
/** The routes the hub calls, with the caller's scopes in a header. */
const serve = (chat: PrivateChat.PrivateChat["Service"]) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        routes.pipe(
          Layer.provide(Layer.succeed(PrivateChat.PrivateChat, chat)),
          Layer.provideMerge(
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({
              authenticateHttpRequest: (request) =>
                Effect.succeed({
                  sessionId: AuthSessionId.make("session-1"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes: decodeScopes([request.headers["x-scope"]]),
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
        (
          name: keyof typeof PRIVATE_CHAT_ENDPOINTS,
          body: object,
          scope = "orchestration:operate",
        ) =>
          Effect.promise(async () => {
            const response = await handler(
              new Request(`http://engine.test${PRIVATE_CHAT_ENDPOINTS[name].path}`, {
                method: "POST",
                headers: { "x-scope": scope, "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
            );
            return { status: response.status, answer: (await response.json()) as unknown };
          }),
    ),
  );
const refused = (status: number, code: string, message: string) => ({
  status,
  answer: { error: { code, message } },
});
const ok = { status: 200, answer: { ok: true } };
const gone = refused(410, "private_gone", "This private chat was erased.");

describe("PrivateChat", () => {
  it.effect("answers the hub as the contract's examples say", () =>
    Effect.gen(function* () {
      const { chat, state, model, turnOff } = yield* setup();
      const post = yield* serve(chat);

      assert.equal((yield* post("open", {}, "orchestration:read")).status, 403);
      const opened = yield* post("open", {});
      const { chatId } = opened.answer as { readonly chatId: string };
      assert.deepEqual(opened, {
        status: 200,
        answer: {
          chatId,
          connectionName: "Workshop",
          modelName: "Oak 27B",
          speakLocal: true,
          pictures: false,
        },
      });

      assert.deepEqual(yield* post("send", ask(chatId, "message-1")), ok);
      const call = yield* model.next;
      assert.deepEqual(
        yield* post("send", ask(chatId, "message-2")),
        refused(409, "turn_running", "Wait for the answer first."),
      );
      say(call, chunk({ content: "I can’t host this year, " }));
      /** Asks as the app does until it has `count` events. */
      const read = Effect.fnUntraced(function* (after: number, count: number) {
        const events: unknown[] = [];
        let next = after;
        while (events.length < count) {
          const { answer } = yield* post("events", { chatId, after: next });
          const got = answer as { events: unknown[]; next: number };
          events.push(...got.events);
          next = got.next;
        }
        return { events, next };
      });
      const thinking = (turnId: string) => ({ type: "state", turnId, state: "thinking" });
      assert.deepEqual(yield* read(0, 2), {
        events: [
          thinking("message-1"),
          { type: "text", turnId: "message-1", text: "I can’t host this year, " },
        ],
        next: 2,
      });
      say(call, chunk({ content: "but I’ll bring dessert." }), finished);
      yield* Deferred.await(call.closed);
      assert.deepEqual(yield* post("events", { chatId, after: 2 }), {
        status: 200,
        answer: {
          events: [
            { type: "text", turnId: "message-1", text: "but I’ll bring dessert." },
            { type: "done", turnId: "message-1" },
          ],
          next: 4,
        },
      });

      const file = (mimeType: string, data: string) => ({
        ...ask(chatId, "message-3"),
        attachments: [{ name: "list", mimeType, data }],
      });
      const cannotRead = refused(422, "attachment_refused", "This model can't read that file.");
      for (const [mimeType, data] of [
        ["image/png", PNG],
        ["text/plain", "/w=="],
        ["text/plain", "not base64"],
        ["text/plain", Buffer.alloc(700_001, "a").toString("base64")],
      ] as const)
        assert.deepEqual(yield* post("send", file(mimeType, data)), cannotRead);
      const invalid = refused(
        400,
        "invalid",
        "Something here is not valid. Check it and try again.",
      );
      assert.deepEqual(yield* post("send", ask(chatId, "message-3", "")), invalid);
      assert.deepEqual(yield* post("send", ask(chatId, "message-3", "🍐".repeat(16_001))), invalid);
      assert.deepEqual(yield* post("send", file("text/plain", "TWlsaw==")), ok);
      const stopped = yield* model.next;
      assert.deepEqual(stopped.body.messages, [
        { role: "user", content: "Shorter." },
        { role: "assistant", content: "I can’t host this year, but I’ll bring dessert." },
        { role: "user", content: 'File "list":\nMilk\n\nShorter.' },
      ]);
      say(stopped, chunk({ content: "A pear cake needs " }));
      const begun = yield* read(4, 2);
      assert.deepEqual(yield* post("control", { chatId, action: "stop" }), ok);
      const ended = yield* read(begun.next, 1);
      assert.deepEqual(
        [...begun.events, ...ended.events],
        [
          thinking("message-3"),
          { type: "text", turnId: "message-3", text: "A pear cake needs " },
          { type: "done", turnId: "message-3" },
        ],
      );
      assert.deepEqual(yield* post("send", ask(chatId, "message-4")), ok);
      (yield* model.next).response.writeHead(500).end();
      assert.deepEqual((yield* read(ended.next, 2)).events, [
        thinking("message-4"),
        {
          type: "failed",
          turnId: "message-4",
          code: "local_down",
          message: "Workshop is not answering.",
        },
      ]);

      assert.deepEqual(yield* post("control", { chatId, action: "close" }), ok);
      assert.deepEqual(yield* post("control", { chatId, action: "close" }), ok);
      assert.deepEqual(yield* post("control", { chatId, action: "stop" }), gone);
      assert.deepEqual(yield* post("send", ask(chatId, "message-5")), gone);
      assert.deepEqual(yield* post("events", { chatId, after: 0 }), gone);

      const target = state.chosen!;
      for (const change of [
        { local: false },
        { address: "8.8.8.8" },
        { address: "::ffff:8.8.8.8" },
        { address: "2001:4860:4860::8888" },
        { address: "localhost" },
      ]) {
        state.chosen = { ...target, ...change };
        assert.deepEqual(
          yield* post("open", {}),
          refused(409, "not_local", "Choose a model on your own hardware."),
        );
      }
      state.chosen = { ...target, key: Redacted.make("two\nlines") };
      assert.deepEqual(
        yield* post("open", {}),
        refused(503, "local_down", "Workshop is not answering."),
      );
      state.chosen = target;
      state.unreachable = "not_local";
      assert.deepEqual(
        yield* post("open", {}),
        refused(409, "not_local", "Choose a model on your own hardware."),
      );
      state.unreachable = "down";
      assert.deepEqual(
        yield* post("open", {}),
        refused(503, "local_down", "Workshop is not answering."),
      );
      state.unreachable = undefined;
      state.chosen = undefined;
      assert.deepEqual(
        yield* post("open", {}),
        refused(409, "private_not_set", "Choose a local model for private chat first."),
      );
      state.chosen = target;
      model.list.names = [OTHER_MODEL];
      assert.deepEqual(
        yield* post("open", {}),
        refused(422, "model_unavailable", "Oak 27B is not available on Workshop."),
      );
      yield* turnOff;
      assert.deepEqual(yield* post("open", {}), refused(403, "bots_off", "Bots are off."));
    }).pipe(Effect.scoped),
  );

  it.effect("loses and repeats no event, however the app asks", () =>
    Effect.gen(function* () {
      const { chat, model, state } = yield* setup();
      const checked = yield* Deferred.make<void>();
      state.checking = Effect.andThen(Deferred.succeed(checked, undefined), Effect.never);
      const hungUpOpen = yield* Effect.forkChild(chat.open);
      yield* Deferred.await(checked);
      yield* Fiber.interrupt(hungUpOpen);
      assert.isFalse(yield* chat.inUse);
      state.checking = Effect.void;
      const { chatId } = yield* chat.open;
      const empty = yield* Effect.forkChild(chat.events({ chatId, after: 0 }), {
        startImmediately: true,
      });
      yield* TestClock.adjust("20 seconds");
      assert.deepEqual(yield* Fiber.join(empty), { events: [], next: 0 });

      const [hungUp, one, two] = yield* Effect.forEach([1, 2, 3], () =>
        Effect.forkChild(chat.events({ chatId, after: 0 }), { startImmediately: true }),
      );
      yield* Fiber.interrupt(hungUp!);
      yield* chat.send(ask(chatId, "message-1"));
      const thinking = {
        events: [{ type: "state", turnId: "message-1", state: "thinking" }],
        next: 1,
      } as const;
      assert.deepEqual(yield* Fiber.join(one!), thinking);
      assert.deepEqual(yield* Fiber.join(two!), thinking);

      // As JSON each of these characters takes six bytes, so the answer is over 3 MB.
      const long = "\u0001".repeat(700_000);
      const call = yield* model.next;
      say(call, chunk({ content: long }), finished);
      yield* Deferred.await(call.closed);
      assert.deepEqual(
        yield* chat.events({ chatId, after: 0 }),
        yield* chat.events({ chatId, after: 0 }),
      );
      let text = "";
      let answers = 0;
      for (let after = 1, isDone = false; !isDone; answers++) {
        const { events, next } = yield* chat.events({ chatId, after });
        assert.isAtMost(JSON.stringify({ events, next }).length, 3_000_000);
        for (const event of events) if (event.type === "text") text += event.text;
        isDone = events.at(-1)?.type === "done";
        after = next;
      }
      assert.isTrue(text === long);
      assert.equal(answers, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("takes an answer only from the chosen model at the address fixed at open", () =>
    Effect.gen(function* () {
      const { chat, state, model } = yield* setup();
      const { chatId } = yield* chat.open;
      state.chosen = { ...state.chosen!, port: 1, model: "another" };
      const partial = chunk({ content: "Half" });
      const cases: ReadonlyArray<readonly [string, (call: Call) => void, string]> = [
        [
          "redirect",
          ({ response }) => response.writeHead(307, { location: "/v1/models" }).end(),
          "local_down",
        ],
        [
          "no stream",
          ({ response }) => response.end(JSON.stringify({ choices: [] })),
          "local_down",
        ],
        ["cut off", (call) => (say(call, partial), call.response.destroy()), "local_down"],
        ["no end", (call) => (say(call, partial), call.response.end()), "local_down"],
        [
          "another model",
          (call) => say(call, chunk({ content: "Hi" }, null, OTHER_MODEL)),
          "model_unavailable",
        ],
        [
          "another name",
          (call) => say(call, chunk({ content: "Hi" }, "stop", "Oak-27B-Q6.gguf")),
          "done",
        ],
        ["no such model", ({ response }) => response.writeHead(404).end(), "model_unavailable"],
        ["only reasoning", (call) => say(call, chunk({ reasoning: "Hm" }), finished), "local_down"],
        ["cut short", (call) => say(call, partial, chunk({}, "length")), "chat_full"],
      ];
      const question = { role: "user", content: "Shorter." };
      const kept: Array<typeof question> = [];
      let after = 0;
      for (const [name, reply, code] of cases) {
        yield* chat.send(ask(chatId, name));
        const call = yield* model.next;
        assert.equal(call.host, `workshop.invalid:${model.port}`);
        assert.equal(call.body.model, MODEL);
        assert.deepEqual(call.body.messages, [...kept, question], name);
        reply(call);
        yield* Deferred.await(call.closed);
        const seen: string[] = [];
        while (seen.at(-1) !== code) {
          const { events, next } = yield* chat.events({ chatId, after });
          for (const event of events) {
            assert.equal(event.turnId, name);
            seen.push(event.type === "failed" ? event.code : event.type);
          }
          after = next;
        }
        assert.isFalse(seen.includes("text") && code === "model_unavailable", name);
        if (code === "done") kept.push(question, { role: "assistant", content: "Hi" });
      }

      // A list that gives the chosen model its other name still has it.
      model.list.names = [OTHER_NAME, OTHER_MODEL];
      yield* chat.send(ask(chatId, "other name"));
      const named = yield* model.next;
      say(named, chunk({ content: "Hi" }), finished);
      named.response.end();
      for (let done = false; !done;) {
        const { events, next } = yield* chat.events({ chatId, after });
        assert.isFalse(events.some(({ type }) => type === "failed"));
        done = events.some(({ type }) => type === "done");
        after = next;
      }

      model.list.names = ["elm-7b"];
      yield* chat.send(ask(chatId, "swapped"));
      const swapped: PrivateEvent[] = [];
      while (swapped.length < 2) {
        const { events, next } = yield* chat.events({ chatId, after });
        swapped.push(...events);
        after = next;
      }
      assert.include(swapped[1], { type: "failed", code: "model_unavailable" });

      model.server.closeAllConnections();
      yield* Effect.callback<void>((resume) => {
        model.server.close(() => resume(Effect.void));
      });
      assert.equal(yield* codeOf(chat.send(ask(chatId, "down"))), "local_down");
      assert.equal(yield* codeOf(chat.open), "local_down");
    }).pipe(Effect.scoped),
  );

  it.effect("lets the model load and reason, without a limit, and shows only the answer", () =>
    Effect.gen(function* () {
      const sampling = { temperature: 0.2, top_p: 0.9, max_tokens: 1 };
      const { chat, model } = yield* setup({ sampling });
      model.list.status = 503;
      const { chatId } = yield* chat.open;
      yield* model.loadingSeen;
      yield* chat.send(ask(chatId, "message-1"));
      yield* model.loadingSeen;
      model.list.status = 200;
      yield* TestClock.adjust("2 seconds");
      const busy = yield* model.next;
      busy.response.writeHead(503).flushHeaders();
      yield* Deferred.await(busy.closed);
      yield* TestClock.adjust("2 seconds");
      const call = yield* model.next;
      const { model: _model, messages: _messages, ...options } = call.body;
      assert.deepEqual(options, {
        temperature: 0.6,
        top_p: 0.9,
        chat_template_kwargs: { enable_thinking: true },
      });
      say(call, chunk({ reasoning_content: "Pear?" }), chunk({ content: "Cake" }));
      const { next } = yield* chat.events({ chatId, after: 0 });
      assert.deepEqual(yield* chat.events({ chatId, after: next }), {
        events: [{ type: "text", turnId: "message-1", text: "Cake" }],
        next: 2,
      });
      yield* TestClock.adjust("5 minutes");
      assert.deepEqual(yield* chat.events({ chatId, after: 2 }), {
        events: [
          {
            type: "failed",
            turnId: "message-1",
            code: "local_down",
            message: "Workshop is not answering.",
          },
        ],
        next: 3,
      });
      yield* Deferred.await(call.closed);

      yield* chat.send(ask(chatId, "message-2"));
      const other = yield* model.next;
      say(other, chunk({ content: "Hi" }, null, OTHER_MODEL));
      yield* Deferred.await(other.closed);
      const { events } = yield* chat.events({ chatId, after: 3 });
      assert.include(events.at(-1), { type: "failed", code: "model_unavailable" });
    }).pipe(Effect.scoped),
  );

  type Test = Effect.Success<ReturnType<typeof setup>>;
  const ends: ReadonlyArray<{
    readonly how: string;
    readonly end: (
      test: Test,
      chatId: string,
    ) => Effect.Effect<unknown, PrivateChat.PrivateChatError>;
  }> = [
    {
      how: "the person closes it",
      end: ({ chat }, chatId) => chat.control({ chatId, action: "close" }),
    },
    { how: "bots are turned off", end: ({ turnOff }) => turnOff },
    { how: "its connection changes", end: ({ editConnection }) => editConnection },
    { how: "the engine stops", end: ({ restart }) => restart },
    { how: "nobody asks for 10 minutes", end: () => TestClock.adjust("10 minutes") },
  ];
  it.effect.each(ends)("is gone, with the answer cut off, when $how", ({ how, end }) =>
    Effect.gen(function* () {
      const test = yield* setup();
      const { chat, model } = test;
      const { chatId } = yield* chat.open;
      yield* chat.send(ask(chatId, "message-1"));
      const call = yield* model.next;
      say(call, chunk({ content: "Say it early" }));
      const { next } = yield* chat.events({ chatId, after: 1 });
      // Still waiting when the end comes, except where the end is that nobody waits.
      const waiting = yield* Effect.forkChild(codeOf(chat.events({ chatId, after: next })), {
        startImmediately: true,
      });
      if (how.startsWith("nobody")) yield* Fiber.interrupt(waiting);
      assert.isTrue(yield* chat.inUse);
      yield* end(test, chatId);
      yield* Deferred.await(call.closed);
      if (!how.startsWith("nobody")) assert.equal(yield* Fiber.join(waiting), "private_gone");
      assert.isFalse(yield* chat.inUse);
      assert.equal(yield* codeOf(chat.send(ask(chatId, "message-2"))), "private_gone");
      assert.equal(yield* codeOf(chat.events({ chatId, after: 0 })), "private_gone");
    }).pipe(Effect.scoped),
  );

  it.effect("stops an answer, takes a message once and keeps its memory bounded", () =>
    Effect.gen(function* () {
      const { chat, model } = yield* setup({ pictures: true });
      const { chatId } = yield* chat.open;
      const reply = Effect.fnUntraced(function* (text: string) {
        const call = yield* model.next;
        say(call, chunk({ content: text }), finished);
        yield* Deferred.await(call.closed);
        return call;
      });

      yield* chat.send(ask(chatId, "message-1", "One"));
      yield* chat.send(ask(chatId, "message-1", "One"));
      const stopped = yield* model.next;
      say(stopped, chunk({ content: "Half" }));
      yield* chat.events({ chatId, after: 1 });
      yield* chat.control({ chatId, action: "stop" });
      yield* Deferred.await(stopped.closed);
      assert.deepEqual((yield* chat.events({ chatId, after: 2 })).events, [
        { type: "done", turnId: "message-1" },
      ]);
      yield* chat.send(ask(chatId, "message-1", "One"));
      yield* chat.send({
        ...ask(chatId, "message-2", "Two"),
        attachments: [{ name: "seat.png", mimeType: "image/png", data: PNG }],
      });
      const second = yield* model.next;
      // The two halves of the pear come in two pieces.
      say(second, chunk({ content: "A \uD83C" }), chunk({ content: "\uDF50" }), finished);
      yield* Deferred.await(second.closed);
      const shown = (yield* chat.events({ chatId, after: 3 })).events;
      assert.equal(
        shown.map((event) => (event.type === "text" ? event.text : "")).join(""),
        "A 🍐",
      );
      assert.deepEqual(second.body.messages, [
        { role: "user", content: "One" },
        { role: "assistant", content: "Half" },
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
            { type: "text", text: "Two" },
          ],
        },
      ]);

      yield* chat.send(ask(chatId, "message-3"));
      const flood = yield* model.next;
      assert.deepEqual(flood.body.messages.at(-2), { role: "assistant", content: "A 🍐" });
      say(flood, chunk({ content: "a".repeat(1024 * 1024) }));
      yield* Deferred.await(flood.closed);
      assert.equal(yield* codeOf(chat.send(ask(chatId, "message-4"))), "chat_full");

      for (let open = 1; open < 8; open++) yield* chat.open;
      assert.equal(yield* codeOf(chat.open), "busy");
      yield* chat.control({ chatId, action: "close" });
      const { chatId: many } = yield* chat.open;
      for (let sent = 0; sent < 100; sent++) {
        yield* chat.send(ask(many, `message-${sent}`));
        yield* reply("Yes");
        yield* chat.events({ chatId: many, after: 0 });
      }
      assert.equal(yield* codeOf(chat.send(ask(many, "one more"))), "chat_full");
    }).pipe(Effect.scoped),
  );
});
