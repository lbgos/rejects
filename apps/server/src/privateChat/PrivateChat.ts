// @effect-diagnostics nodeBuiltinImport:off - the id is a capability, so it needs real randomness.
import * as NodeCrypto from "node:crypto";
import {
  type PrivateAttachment,
  type PrivateControlRequest,
  type PrivateEvent,
  type PrivateEventsAnswer,
  type PrivateEventsRequest,
  type PrivateOpenAnswer,
  type PrivateSendRequest,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type BotsOffError, BotSwitch } from "../bots/BotSwitch.ts";
import {
  answer,
  checkModel,
  isPrivateAddress,
  type PrivateMessage,
  type PrivateModelError,
} from "./modelServer.ts";
import { PrivateModel, type PrivateTarget } from "./PrivateModel.ts";

const CHATS_MAX = 8;
const MESSAGES_MAX = 200;
const TEXT_MAX_BYTES = 1024 * 1024;
/** The contract limits only text, but pictures are what fills the memory. */
const PICTURES_MAX_CHARS = 8 * 1024 * 1024;
const ATTACHMENTS_MAX_BYTES = 700_000;
const EVENTS_MAX = 200;
/** The whole answer stays under 3 MB, with what is around the events. */
const EVENTS_MAX_BYTES = 2_999_000;
const EVENT_TEXT_MAX = 16_000;
const EVENT_MESSAGE_MAX = 200;
const HOLD_EVENTS = "20 seconds";
const IDLE_MS = 10 * 60_000;

export class PrivateChatError extends Schema.TaggedError<PrivateChatError>()("PrivateChatError", {
  code: Schema.Literals([
    "private_not_set",
    "not_local",
    "local_down",
    "busy",
    "private_gone",
    "turn_running",
    "attachment_refused",
    "chat_full",
    "model_unavailable",
  ]),
  connectionName: Schema.optionalKey(Schema.String),
  modelName: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    const text = {
      private_not_set: "Choose a local model for private chat first.",
      not_local: "Choose a model on your own hardware.",
      local_down: `${this.connectionName} is not answering.`,
      busy: "Busy right now. Try again in a moment.",
      private_gone: "This private chat was erased.",
      turn_running: "Wait for the answer first.",
      attachment_refused: "This model can't read that file.",
      chat_full: "This private chat is full. Start a new one.",
      model_unavailable: `${this.modelName} is not available on ${this.connectionName}.`,
    }[this.code];
    return Array.from(text).slice(0, EVENT_MESSAGE_MAX).join("");
  }
}
const refuse = (code: PrivateChatError["code"]) => new PrivateChatError({ code });
const isDown = ({ connectionName }: Pick<PrivateTarget, "connectionName">) =>
  new PrivateChatError({ code: "local_down", connectionName });

export class PrivateChat extends Context.Service<
  PrivateChat,
  {
    readonly open: Effect.Effect<PrivateOpenAnswer, PrivateChatError | BotsOffError>;
    /** Returns once the model's server took the message; the answer comes as events. */
    readonly send: (request: PrivateSendRequest) => Effect.Effect<void, PrivateChatError>;
    /** Waits for something newer than `after`, at most 20 seconds. */
    readonly events: (
      request: PrivateEventsRequest,
    ) => Effect.Effect<PrivateEventsAnswer, PrivateChatError>;
    readonly control: (request: PrivateControlRequest) => Effect.Effect<void, PrivateChatError>;
    /** A chat is in memory now, so nothing may write this process's memory to disk. */
    readonly inUse: Effect.Effect<boolean>;
  }
>()("t3/privateChat/PrivateChat") {}

interface Turn {
  readonly id: string;
  readonly message: PrivateMessage & { readonly role: "user" };
  readonly bytes: number;
  /** Done once the model's server has the connection; fails if the message was not taken. */
  readonly taken: Deferred.Deferred<void, PrivateChatError>;
  accepted: boolean;
  answer: string;
  /** The first half of a character whose second half comes with the next piece. */
  half: string;
  fiber: Fiber.Fiber<void> | undefined;
}

interface Chat {
  readonly id: string;
  readonly target: PrivateTarget;
  readonly history: PrivateMessage[];
  readonly messageIds: Set<string>;
  readonly events: Array<{ readonly at: number; event: PrivateEvent }>;
  /** Number of the newest event, and of the newest one an answer carried. */
  last: number;
  handedOut: number;
  messages: number;
  textBytes: number;
  pictureChars: number;
  askedAt: number;
  changed: Deferred.Deferred<void>;
  turn: Turn | undefined;
  expiry: Fiber.Fiber<void> | undefined;
  gone: boolean;
}

const IMAGE_SIGNATURES = {
  "image/png": (bytes: Buffer) => bytes.toString("latin1", 0, 8) === "\x89PNG\r\n\x1a\n",
  "image/jpeg": (bytes: Buffer) => bytes.toString("latin1", 0, 3) === "\xff\xd8\xff",
  "image/webp": (bytes: Buffer) =>
    bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP",
};

/** The message as the model gets it, or undefined if it can't read one of the files. */
const readMessage = (
  text: string,
  attachments: ReadonlyArray<PrivateAttachment>,
  readsPictures: boolean,
): Turn["message"] | undefined => {
  const parts: string[] = [];
  const pictures: string[] = [];
  let total = 0;
  for (const { name, mimeType, data } of attachments) {
    const bytes = Buffer.from(data, "base64");
    total += bytes.length;
    if (bytes.toString("base64") !== data || total > ATTACHMENTS_MAX_BYTES) return undefined;
    if (mimeType === "text/plain") {
      const content = Result.try(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (Result.isFailure(content)) return undefined;
      parts.push(`File "${name}":\n${content.success}`);
    } else {
      if (!readsPictures || !IMAGE_SIGNATURES[mimeType](bytes)) return undefined;
      pictures.push(`data:${mimeType};base64,${data}`);
    }
  }
  if (text !== "") parts.push(text);
  return { role: "user", text: parts.join("\n\n"), pictures };
};

const wake = (chat: Chat) => {
  const { changed } = chat;
  chat.changed = Deferred.makeUnsafe();
  Deferred.doneUnsafe(changed, Effect.void);
};

const push = (chat: Chat, event: PrivateEvent) => {
  chat.events.push({ at: ++chat.last, event });
  wake(chat);
};

const pushText = (chat: Chat, turnId: string, text: string) => {
  const tail = chat.events.at(-1);
  // Joined only while nobody has the last event: the same `after` must get the same events.
  if (
    tail?.event.type === "text" &&
    tail.event.turnId === turnId &&
    tail.at > chat.handedOut &&
    tail.event.text.length + text.length <= EVENT_TEXT_MAX
  ) {
    tail.event = { ...tail.event, text: tail.event.text + text };
    return;
  }
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + EVENT_TEXT_MAX, text.length);
    const isPairCut = end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1));
    if (isPairCut) end--;
    push(chat, { type: "text", turnId, text: text.slice(start, end) });
    start = end;
  }
};

/** As many events after `from` as one answer may carry, at least one. */
const takeEvents = (chat: Chat, from: number): PrivateEventsAnswer => {
  const events: PrivateEvent[] = [];
  let next = from;
  let bytes = 0;
  for (const { at, event } of chat.events) {
    if (at <= from) continue;
    bytes += Buffer.byteLength(JSON.stringify(event)) + 1;
    if (events.length === EVENTS_MAX || (events.length > 0 && bytes > EVENTS_MAX_BYTES)) break;
    events.push(event);
    next = at;
  }
  chat.handedOut = Math.max(chat.handedOut, next);
  return { events, next };
};

const accept = (chat: Chat, turn: Turn) => {
  if (turn.accepted || chat.gone) return;
  turn.accepted = true;
  chat.messageIds.add(turn.id);
  // The answer's place is taken with the message.
  chat.messages += 2;
  chat.textBytes += turn.bytes;
  for (const picture of turn.message.pictures) chat.pictureChars += picture.length;
  push(chat, { type: "state", turnId: turn.id, state: "thinking" });
  Deferred.doneUnsafe(turn.taken, Effect.void);
};

/** A failed turn is left out, so "Try again" does not show the model the message twice. */
const finish = (chat: Chat, turn: Turn, event: PrivateEvent) => {
  if (chat.gone || chat.turn !== turn) return;
  chat.turn = undefined;
  if (event.type !== "failed" && turn.answer !== "")
    chat.history.push(turn.message, { role: "assistant", text: turn.answer });
  push(chat, event);
};

const chatError = (target: PrivateTarget, { reason }: PrivateModelError) =>
  reason === "full"
    ? refuse("chat_full")
    : reason === "wrong_model"
      ? new PrivateChatError({
          code: "model_unavailable",
          connectionName: target.connectionName,
          modelName: target.modelName,
        })
      : isDown(target);

/**
 * Private chats, in memory only. This folder imports nothing that stores, logs, traces or sends,
 * and `vite.config.ts` keeps it so. Nothing here has a span: even its time would tell of a chat.
 */
const make = Effect.gen(function* () {
  const botSwitch = yield* BotSwitch;
  const privateModel = yield* PrivateModel;
  const scope = yield* Effect.scope;
  // Not the caller's fiber: that one ends with its request and holds the request's text.
  const run = Effect.runForkWith(yield* Effect.context<never>());
  const fork = (effect: Effect.Effect<void>) => Fiber.runIn(run(effect), scope);
  const chats = new Map<string, Chat>();
  let opening = 0;

  /** Everything is gone at once; returns when the model's server is cut off too. */
  const erase = (chat: Chat) =>
    Effect.suspend(() => {
      if (chat.gone) return Effect.void;
      const { turn } = chat;
      chat.gone = true;
      chats.delete(chat.id);
      chat.turn = undefined;
      chat.history.length = 0;
      chat.events.length = 0;
      chat.messageIds.clear();
      if (turn !== undefined) Deferred.doneUnsafe(turn.taken, Effect.fail(refuse("private_gone")));
      wake(chat);
      chat.expiry?.interruptUnsafe();
      return turn?.fiber === undefined ? Effect.void : Fiber.interrupt(turn.fiber);
    }).pipe(Effect.uninterruptible);
  const eraseWhere = (isOver: (chat: Chat) => Effect.Effect<boolean>) =>
    Effect.suspend(() =>
      Effect.forEach(
        [...chats.values()],
        (chat) => isOver(chat).pipe(Effect.flatMap((over) => (over ? erase(chat) : Effect.void))),
        { concurrency: "unbounded", discard: true },
      ),
    );
  const eraseAll = eraseWhere(() => Effect.succeed(true));
  const isChanged = ({ target }: Chat) => target.stillHolds.pipe(Effect.map((holds) => !holds));

  const expire = (chat: Chat): Effect.Effect<void> =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => {
        const left = chat.askedAt + IDLE_MS - now;
        return left <= 0
          ? erase(chat)
          : Effect.andThen(
              Effect.sleep(left),
              Effect.suspend(() => expire(chat)),
            );
      }),
    );

  const find = (chatId: string) =>
    Effect.suspend(() => {
      const chat = chats.get(chatId);
      return chat === undefined ? Effect.fail(refuse("private_gone")) : Effect.succeed(chat);
    });

  const start = Effect.fnUntraced(function* (onListed: (chat: Chat) => void) {
    const target = yield* privateModel.chosen.pipe(
      Effect.mapError(({ reason, connectionName }) =>
        reason === "down" ? isDown({ connectionName }) : refuse("not_local"),
      ),
    );
    if (target === undefined) return yield* refuse("private_not_set");
    if (!target.local || !isPrivateAddress(target.address)) return yield* refuse("not_local");
    if (chats.size + opening >= CHATS_MAX) return yield* refuse("busy");
    opening++;
    return yield* Effect.gen(function* () {
      yield* checkModel(target).pipe(Effect.mapError((error) => chatError(target, error)));
      const speakLocal = yield* privateModel.speakLocal;
      const chat: Chat = {
        id: NodeCrypto.randomUUID(),
        target,
        history: [],
        messageIds: new Set(),
        events: [],
        last: 0,
        handedOut: 0,
        messages: 0,
        textBytes: 0,
        pictureChars: 0,
        askedAt: yield* Clock.currentTimeMillis,
        changed: Deferred.makeUnsafe(),
        turn: undefined,
        expiry: undefined,
        gone: false,
      };
      chats.set(chat.id, chat);
      onListed(chat);
      chat.expiry = fork(expire(chat));
      // Off or an edit can come between the check above and this chat being in the list.
      if ((yield* isChanged(chat)) || !(yield* botSwitch.enabled)) return yield* refuse("busy");
      return {
        chatId: chat.id,
        connectionName: target.connectionName,
        modelName: target.modelName,
        speakLocal,
        pictures: target.pictures,
      };
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          opening--;
        }),
      ),
    );
  });

  const open = Effect.suspend(() => {
    let listed: Chat | undefined;
    return botSwitch
      .run(
        start((chat) => {
          listed = chat;
        }),
      )
      .pipe(
        // Also when the caller hangs up: nobody else learns the id, so nobody could close it.
        Effect.onError(() => (listed === undefined ? Effect.void : erase(listed))),
      );
  });

  const answerTurn = (chat: Chat, turn: Turn) =>
    answer(
      chat.target,
      [...chat.history, turn.message],
      Effect.sync(() => accept(chat, turn)),
    ).pipe(
      Stream.runForEach(({ text: raw }) =>
        Effect.suspend(() => {
          if (raw === "" || chat.gone) return Effect.void;
          const whole = turn.half + raw;
          const last = whole.charAt(whole.length - 1);
          turn.half = last >= "\uD800" && last <= "\uDBFF" ? last : "";
          // Half of a character is not valid in the answer to the hub.
          const text = whole.slice(0, whole.length - turn.half.length).toWellFormed();
          if (text === "") return Effect.void;
          chat.textBytes += Buffer.byteLength(text);
          if (chat.textBytes > TEXT_MAX_BYTES) return Effect.fail(refuse("chat_full"));
          turn.answer += text;
          pushText(chat, turn.id, text);
          return Effect.void;
        }),
      ),
      Effect.andThen(
        Effect.suspend(() => (turn.answer === "" ? Effect.fail(isDown(chat.target)) : Effect.void)),
      ),
      Effect.mapError((error) =>
        error._tag === "PrivateModelError" ? chatError(chat.target, error) : error,
      ),
      Effect.catchDefect(() => Effect.fail(isDown(chat.target))),
      Effect.result,
      Effect.map((result) => {
        if (Result.isSuccess(result)) return finish(chat, turn, { type: "done", turnId: turn.id });
        const { code, message } = result.failure;
        if (turn.accepted)
          return finish(chat, turn, { type: "failed", turnId: turn.id, code, message });
        if (chat.turn === turn) chat.turn = undefined;
        Deferred.doneUnsafe(turn.taken, Effect.fail(result.failure));
      }),
    );

  const send: PrivateChat["Service"]["send"] = Effect.fnUntraced(function* (request) {
    const chat = yield* find(request.chatId);
    if (yield* isChanged(chat)) yield* erase(chat);
    if (chat.gone) return yield* refuse("private_gone");
    if (chat.messageIds.has(request.messageId)) return;
    if (chat.turn !== undefined) {
      if (chat.turn.id !== request.messageId) return yield* refuse("turn_running");
      return yield* Deferred.await(chat.turn.taken);
    }
    const message = readMessage(request.text, request.attachments ?? [], chat.target.pictures);
    if (message === undefined) return yield* refuse("attachment_refused");
    const bytes = Buffer.byteLength(message.text);
    const pictureChars = message.pictures.reduce((sum, { length }) => sum + length, 0);
    if (
      chat.messages + 2 > MESSAGES_MAX ||
      chat.textBytes + bytes > TEXT_MAX_BYTES ||
      chat.pictureChars + pictureChars > PICTURES_MAX_CHARS
    )
      return yield* refuse("chat_full");
    const turn: Turn = {
      id: request.messageId,
      message,
      bytes,
      taken: Deferred.makeUnsafe(),
      accepted: false,
      answer: "",
      half: "",
      fiber: undefined,
    };
    chat.turn = turn;
    turn.fiber = fork(answerTurn(chat, turn));
    yield* Deferred.await(turn.taken);
  });

  const events: PrivateChat["Service"]["events"] = Effect.fnUntraced(function* (request) {
    const chat = yield* find(request.chatId);
    chat.askedAt = yield* Clock.currentTimeMillis;
    const from = Math.min(request.after, chat.last);
    const isKept = chat.events.findIndex(({ at }) => at > from);
    chat.events.splice(0, isKept === -1 ? chat.events.length : isKept);
    const next: Effect.Effect<PrivateEventsAnswer, PrivateChatError> = Effect.suspend(() => {
      if (chat.gone) return Effect.fail(refuse("private_gone"));
      if (chat.last > from) return Effect.succeed(takeEvents(chat, from));
      return Effect.andThen(Deferred.await(chat.changed), next);
    });
    return yield* next.pipe(
      Effect.timeoutOrElse({
        duration: HOLD_EVENTS,
        orElse: () => Effect.succeed({ events: [], next: from }),
      }),
    );
  });

  const stop = (chat: Chat) =>
    Effect.suspend(() => {
      const { turn } = chat;
      if (turn?.fiber === undefined) return Effect.void;
      return Fiber.interrupt(turn.fiber).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (chat.turn !== turn) return;
            accept(chat, turn);
            finish(chat, turn, { type: "done", turnId: turn.id });
          }),
        ),
      );
    }).pipe(Effect.uninterruptible);

  const control: PrivateChat["Service"]["control"] = Effect.fnUntraced(function* ({
    chatId,
    action,
  }) {
    if (action === "stop") return yield* stop(yield* find(chatId));
    const chat = chats.get(chatId);
    if (chat !== undefined) yield* erase(chat);
  });

  yield* privateModel.changes.pipe(
    Stream.runForEach(() => eraseWhere(isChanged)),
    Effect.forkScoped,
  );
  // Ends with Off and with the server. Off waits for it, so it is in force once all is erased.
  yield* botSwitch
    .whileOn(Effect.never.pipe(Effect.onInterrupt(() => eraseAll)))
    .pipe(Effect.forkScoped);

  return PrivateChat.of({
    open,
    send,
    events,
    control,
    inUse: Effect.sync(() => chats.size > 0),
  });
});

export const layer = Layer.effect(PrivateChat, make);
