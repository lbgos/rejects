/**
 * Live messages from bound chats: bursts wait out a quiet spell, rules and the wake gate decide
 * which reach the model, and the model's records are checked and stored. In Draft and Auto chats a
 * reply becomes a card; in an Auto chat autopilot may send it when `policy.ts` and the veto both
 * pass. Once a day the bot posts who is absent or late and what autopilot did.
 */
import { type BotRecord, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { AiPresets } from "../ai/AiPresets.ts";
import * as Memory from "../bots/BotMemoryStore.ts";
import * as Notifications from "../bots/BotNotifications.ts";
import * as BotStore from "../bots/BotStore.ts";
import { BotSwitch } from "../bots/BotSwitch.ts";
import { chatLanguageOf } from "../bots/language.ts";
import * as Records from "../bots/Records.ts";
import { STEWARD_MODEL } from "../bots/steward.ts";
import * as ServerConfig from "../config.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as SystemOne from "../systemOne/SystemOne.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type { TgMessageRow } from "../vault/telegram/wire.ts";
import {
  checkDraft,
  checkRecords,
  type DraftNotes,
  InboundOutput,
  inboundPrompt,
} from "./extract.ts";
import { autopilotPolicy } from "./policy.ts";
import { autopilotButton, autopilotDigest, type NewReply, Replies } from "./Replies.ts";
import {
  type ChatRow,
  chatKey,
  type StoredMessage,
  TelegramDeskStore,
} from "./TelegramDeskStore.ts";
import {
  cardAllowed,
  type WakeAnswers,
  wakeOutcome,
  wakeQuestions,
  wakeRule,
  wakeShadowLine,
  wakeState,
} from "./wake.ts";
import {
  DM_VETO_QUESTIONS,
  GROUP_VETO_QUESTIONS,
  VETO_TIMEOUT_MS,
  type VetoAnswers,
  vetoState,
  vetoVerdict,
} from "./veto.ts";

const QUIET_MS = 60_000;
const BURST_MAX_MS = 4 * 60_000;
const RECENT = 12;
/** The morning digest goes out between 07:00 and noon in the user's zone, once a day. */
const DIGEST_HOUR = 7;
const DIGEST_UNTIL_HOUR = 12;

/**
 * `telegram-desk.json` in the state directory. `wakeGate` is `shadow` unless the owner sets it:
 * `on` drops what the gate calls chatter, `off` asks the gate nothing.
 */
const DeskSettings = Schema.Struct({ wakeGate: Schema.Literals(["off", "shadow", "on"]) });
const decodeDeskSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(DeskSettings));

interface Burst {
  readonly chat: ChatRow;
  readonly callNames: ReadonlyArray<string>;
  readonly firstAt: number;
  lastAt: number;
  readonly messages: Array<TgMessageRow>;
}

export class Inbound extends Context.Service<
  Inbound,
  {
    /** A live message from someone else in a bound chat. */
    readonly heard: (
      chat: ChatRow,
      message: TgMessageRow,
      callNames: ReadonlyArray<string>,
    ) => Effect.Effect<void>;
    /** Runs bursts that are due, then the morning digest. */
    readonly tick: Effect.Effect<void>;
  }
>()("t3/telegramDesk/Inbound") {}

/** The day and hour in an IANA zone. */
export const localTime = (ms: number, zone: string) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(ms);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return { day: `${part("year")}-${part("month")}-${part("day")}`, hour: Number(part("hour")) };
};

/**
 * The message has an answer: the owner wrote after it (ids only grow within a chat), or a desk
 * reply answered this very message.
 */
export const answeredSince = (recent: ReadonlyArray<StoredMessage>, messageId: number) =>
  recent.some(
    (message) =>
      (message.from === "owner" && message.messageId > messageId) ||
      (message.from === "desk" && message.replyTo === messageId),
  );

/**
 * The owner's notes in the bot's and its group's memory, the only source a draft may take a link,
 * mention or number from.
 */
export const ownerNotes = Effect.fn("Inbound.ownerNotes")(function* (
  memory: Option.Option<Memory.BotMemoryStore["Service"]>,
  bot: Pick<BotRecord, "threadId" | "sharedMemory">,
) {
  if (Option.isNone(memory)) return { style: null, notes: [] } satisfies DraftNotes;
  const scopes = [
    bot.threadId,
    ...(bot.sharedMemory === undefined ? [] : [Memory.groupScope(bot.sharedMemory)]),
  ];
  const notes = (yield* Effect.forEach(scopes, (scope) =>
    memory.value.notes(scope).pipe(Effect.orElseSucceed(() => [])),
  ))
    .flat()
    .filter((note) => note.status === "fresh" && note.source.by === "user");
  const style = notes.find((note) => note.pinned === "user");
  return {
    style: style?.text ?? null,
    notes: notes.filter((note) => note !== style).map((note) => ({ id: note.id, text: note.text })),
  } satisfies DraftNotes;
});

const make = Effect.gen(function* () {
  const botSwitch = yield* BotSwitch;
  const store = yield* TelegramDeskStore;
  const records = yield* Records.Records;
  const systemOne = yield* SystemOne.SystemOne;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const bots = yield* BotStore.BotStore;
  const notifications = yield* Notifications.BotNotifications;
  const threads = yield* Threads.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const shadowFile = path.join(config.stateDir, "system-one-shadow.jsonl");
  const wakeGate = fs.readFileString(path.join(config.stateDir, "telegram-desk.json")).pipe(
    Effect.flatMap(decodeDeskSettings),
    Effect.map((settings) => settings.wakeGate),
    Effect.orElseSucceed(() => "shadow" as const),
  );
  const memory = yield* Effect.serviceOption(Memory.BotMemoryStore);
  const replies = yield* Effect.serviceOption(Replies);
  const presets = yield* AiPresets;
  const bursts = new Map<string, Burst>();
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

  /** Null when autopilot may send: every rule passed and the veto answered and agreed. */
  const autopilotHeld = Effect.fn("Inbound.autopilotHeld")(function* (input: {
    readonly burst: Burst;
    readonly output: InboundOutput;
    readonly draft: string;
    readonly notes: DraftNotes["notes"];
    readonly messageAt: number;
    readonly now: number;
  }) {
    const { burst, output } = input;
    const facts = yield* Option.getOrThrow(replies).chatFacts(
      burst.chat.botThreadId,
      burst.chat.chatId,
    );
    const decision = autopilotPolicy({
      topic: output.topic,
      draft: input.draft,
      basis: output.basis,
      noteIds: input.notes.map((note) => note.id),
      ...facts,
      messageAt: input.messageAt,
      now: input.now,
    });
    if (decision.act === "card") return decision.held;
    const kind = burst.chat.kind === "group" ? "group" : "dm";
    const ask = {
      state: vetoState({
        kind,
        staff: burst.callNames,
        notes: input.notes.filter((note) => output.basis.includes(note.id)),
        burst: burst.messages,
        reply: input.draft,
      }),
      operation: "telegram.veto",
      timeout: Duration.millis(VETO_TIMEOUT_MS),
    };
    const answers: Option.Option<VetoAnswers> =
      kind === "group"
        ? yield* systemOne.decide({ ...ask, questions: GROUP_VETO_QUESTIONS })
        : yield* systemOne.decide({ ...ask, questions: DM_VETO_QUESTIONS });
    const verdict = vetoVerdict(answers, output.topic);
    return verdict === "send" ? null : verdict;
  });

  const extract = Effect.fn("Inbound.extract")(function* (
    burst: Burst,
    today: string,
    now: string,
    card: boolean,
  ) {
    const recent = yield* store.recent(burst.chat, RECENT);
    const fresh = new Set(burst.messages.map((message) => message.messageId));
    const botThreadId = ThreadId.make(burst.chat.botThreadId);
    const drafting =
      card && Option.isSome(replies) && (burst.chat.mode === "draft" || burst.chat.mode === "auto");
    const notes = drafting
      ? yield* ownerNotes(memory, (yield* bots.get(botThreadId)) ?? { threadId: botThreadId })
      : undefined;
    const output = yield* textGeneration.generateStructured({
      modelSelection:
        (yield* presets.chosenFor("sorting"))?.selection ??
        (yield* BotStore.standingBot(bots))?.modelSelection ??
        STEWARD_MODEL,
      prompt: inboundPrompt({ title: burst.chat.title, today, recent, fresh, draft: notes }),
      outputSchema: InboundOutput,
      cwd: config.stateDir,
      operation: "telegram.inbound",
    });
    const checked = checkRecords({
      output,
      burst: recent.filter((message) => fresh.has(message.messageId)),
      chatId: burst.chat.chatId,
    });
    let stored = 0;
    for (const record of checked.records)
      yield* records.add(botThreadId, record, today, now).pipe(
        Effect.map(() => {
          stored += 1;
        }),
        Effect.catch((error) =>
          Effect.logInfo("telegram record refused", {
            chatId: burst.chat.chatId,
            why: error.message,
          }),
        ),
      );
    if (checked.refused.length > 0)
      yield* Effect.logInfo("telegram records refused", {
        chatId: burst.chat.chatId,
        refused: checked.refused,
      });
    const answered = burst.messages.findLast((message) => message.from === "them");
    if (
      drafting &&
      notes !== undefined &&
      output.needsReply &&
      answered !== undefined &&
      !answeredSince(recent, answered.messageId)
    ) {
      const texts = burst.messages.map((message) => message.text);
      const checked = checkDraft({
        reply: output.reply,
        notes: [notes.style ?? "", ...notes.notes.map((note) => note.text)],
        burst: [...texts, ...burst.messages.map((message) => message.senderName)],
      });
      const desk = Option.getOrThrow(replies);
      const reply: NewReply = {
        botThreadId,
        accountKey: burst.chat.accountKey,
        chatId: burst.chat.chatId,
        chatTitle: burst.chat.title,
        chatKind: burst.chat.kind,
        replyTo: answered.messageId,
        excerpt: texts.join("\n"),
        draft: checked.draft,
        topic: output.topic,
        why:
          checked.dropped === undefined
            ? output.why
            : `No draft: ${checked.dropped}. Write the reply yourself.`,
        at: answered.at,
      };
      const pilot =
        burst.chat.mode === "auto" ? yield* desk.autopilot(burst.chat.accountKey) : Option.none();
      if (Option.isNone(pilot) || !pilot.value.on) {
        yield* desk
          .create(reply)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("telegram reply card failed", { error: error.message }),
            ),
          );
        return "card";
      }
      const held = yield* autopilotHeld({
        burst,
        output,
        draft: checked.draft,
        notes: notes.notes,
        messageAt: Date.parse(answered.at),
        now: Date.parse(now),
      });
      const fallbackAt = iso(Date.parse(now) + pilot.value.fallbackMinutes * 60_000);
      yield* (
        held === null
          ? desk.auto({ ...reply, fallbackAt })
          : desk.create({ ...reply, held, fallbackAt })
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("telegram autopilot reply failed", { error: error.message }),
        ),
      );
      return held === null ? "auto" : "card";
    }
    return output.needsReply ? "reply" : stored > 0 ? "records" : "nothing";
  });

  const run = Effect.fn("Inbound.run")(function* (burst: Burst, at: number) {
    const zone = yield* bots.timeZone;
    const today = localTime(at, zone).day;
    const recent = yield* store.recent(burst.chat, RECENT);
    const ownIds = new Set(
      recent.filter((m) => m.from !== "them").map((message) => message.messageId),
    );
    const rule = wakeRule({
      kind: burst.chat.kind,
      burst: burst.messages,
      repliesToOwner: burst.messages.some((m) => m.replyTo !== null && ownIds.has(m.replyTo)),
      callNames: burst.callNames,
    });
    const gate = rule === "gate" ? yield* wakeGate : "off";
    const mode = gate === "off" ? "off" : yield* systemOne.mode;
    const answers: Option.Option<WakeAnswers> =
      gate === "off"
        ? Option.none()
        : yield* systemOne.decide({
            state: wakeState(burst.chat.title, recent.slice(-6)),
            questions: wakeQuestions,
            operation: "telegram.wake",
          });
    const outcome = wakeOutcome(rule, answers, gate === "on" ? "on" : "shadow");
    const card = cardAllowed(burst.chat.kind, rule, answers);
    const model =
      outcome.act === "wake"
        ? yield* extract(burst, today, iso(at), card).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("telegram inbound call failed", { cause }).pipe(
                Effect.as("failed" as const),
              ),
            ),
          )
        : ("nothing" as const);
    if (rule === "gate" && mode !== "off")
      yield* fs
        .writeFileString(
          shadowFile,
          // @effect-diagnostics-next-line globalJsonInEffect:off - a log line of ids and numbers.
          `${JSON.stringify(
            wakeShadowLine({
              time: iso(at),
              chatId: burst.chat.chatId,
              messageId: burst.messages.at(-1)!.messageId,
              answers,
              model,
            }),
          )}\n`,
          { flag: "a" },
        )
        .pipe(Effect.ignore({ log: true }));
  });

  /** What autopilot did on each of the bot's accounts in the last day, and a Pause per account. */
  const autopilotLines = Effect.fn("Inbound.autopilotLines")(function* (
    botThreadId: string,
    at: number,
    language: Parameters<typeof autopilotDigest>[1],
  ) {
    const lines: Array<string> = [];
    const buttons: Array<ReturnType<typeof autopilotButton>> = [];
    if (Option.isNone(replies)) return { lines, buttons };
    const accounts = new Set(
      (yield* store.chats)
        .filter((row) => row.botThreadId === botThreadId)
        .map((row) => row.accountKey),
    );
    for (const accountKey of accounts) {
      const pilot = yield* replies.value.autopilot(accountKey);
      if (Option.isNone(pilot)) continue;
      const day = yield* replies.value
        .autopilotDay(accountKey, iso(at - 86_400_000))
        .pipe(Effect.orElseSucceed(() => ({ sent: 0, held: 0, offline: 0, heldCards: [] })));
      if (!pilot.value.on && day.sent + day.held === 0) continue;
      lines.push(autopilotDigest(day, language));
      if (pilot.value.on) buttons.push(autopilotButton(accountKey, language));
    }
    return { lines, buttons };
  });

  const digest = Effect.fn("Inbound.digest")(function* (at: number) {
    const zone = yield* bots.timeZone;
    const { day, hour } = localTime(at, zone);
    if (hour < DIGEST_HOUR || hour >= DIGEST_UNTIL_HOUR) return;
    const on = localTime((yield* botSwitch.onSince) ?? 0, zone);
    // It was due while bots were off.
    if (on.day === day && on.hour >= DIGEST_HOUR) return;
    const bound = [
      ...new Set(
        (yield* store.chats).filter((row) => row.mode !== "off").map((row) => row.botThreadId),
      ),
    ];
    for (const botThreadId of bound) {
      const sent = yield* sql<{ readonly day: string | null }>`
        SELECT digest_day AS day FROM tg_learn WHERE bot_thread_id = ${botThreadId}
      `;
      if (sent[0]?.day === day) continue;
      yield* sql`
        INSERT INTO tg_learn (bot_thread_id, digest_day) VALUES (${botThreadId}, ${day})
        ON CONFLICT (bot_thread_id) DO UPDATE SET digest_day = excluded.digest_day
      `;
      const id = ThreadId.make(botThreadId);
      const language = yield* chatLanguageOf(threads, id);
      const absent = Records.digestText(
        yield* records.list(id, { from: day, to: day }),
        day,
        language,
      );
      const pilot = yield* autopilotLines(botThreadId, at, language);
      const text = [absent, ...pilot.lines].filter((part) => part !== undefined).join("\n\n");
      if (text !== "") yield* notifications.notify(id, text);
      if (pilot.buttons.length > 0 && Option.isSome(replies))
        yield* replies.value.notice(pilot.lines.join("\n\n"), pilot.buttons);
    }
  });

  return Inbound.of({
    heard: Effect.fn("Inbound.heard")((chat, message, callNames) =>
      Effect.all([Clock.currentTimeMillis, botSwitch.onSince]).pipe(
        Effect.map(([at, onSince]) => {
          if (chat.mode === "off" || message.edited || message.from !== "them") return;
          // Written while bots were off: kept in the chat's history, not answered later.
          if (onSince !== null && Date.parse(message.at) < onSince) return;
          const key = chatKey(chat.botThreadId, chat.chatId);
          const burst = bursts.get(key);
          if (burst === undefined)
            bursts.set(key, { chat, callNames, firstAt: at, lastAt: at, messages: [message] });
          else {
            burst.lastAt = at;
            burst.messages.push(message);
          }
        }),
      ),
    ),
    tick: Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      const onSince = (yield* botSwitch.onSince) ?? 0;
      for (const [key, burst] of bursts) {
        if (burst.lastAt < onSince) {
          bursts.delete(key);
          continue;
        }
        if (at - burst.lastAt < QUIET_MS && at - burst.firstAt < BURST_MAX_MS) continue;
        bursts.delete(key);
        yield* run(burst, at).pipe(
          Effect.catchCause((cause) => Effect.logWarning("telegram burst failed", { cause })),
        );
      }
      yield* digest(at).pipe(
        Effect.catchCause((cause) => Effect.logWarning("telegram digest failed", { cause })),
      );
    }),
  });
});

export const layer = Layer.effect(Inbound, make);
