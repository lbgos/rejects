/**
 * Telegram accounts from the server's side: owner routes pass through to the vault, a pump stores
 * what the vault delivers, and the scheduler tick backfills and heals gaps from Telegram's history.
 * The vault decides every mode; nothing here can send.
 */
import {
  type TgChat,
  type TgDeskState,
  type TgDialog,
  TgLoginWait,
  type TgLoginMethod,
  TgSessionEnd,
  type TgMode,
  type TgRole,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { ConnectionStore } from "../connections/ConnectionStore.ts";
import * as Vault from "../connections/VaultClient.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { BotSwitch } from "../bots/BotSwitch.ts";
import { type ChatLanguage, chatLanguageOf } from "../bots/language.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { Telegram } from "../telegram/Telegram.ts";
import {
  TgHistoryPage,
  TgVaultDialog,
  TgVaultState,
  TgWaitResult,
} from "../vault/telegram/wire.ts";
import { Inbound } from "./Inbound.ts";
import { AUTOPILOT_PREFIX, Replies } from "./Replies.ts";
import {
  type ChatRow,
  chatKey,
  RETENTION_DAYS,
  sharedMessageIds,
  TelegramDeskStore,
} from "./TelegramDeskStore.ts";

interface AutopilotInput {
  readonly accountKey: string;
  readonly until?: string | null | undefined;
  readonly paused: boolean;
  readonly holding?: string | undefined;
  readonly fallbackMinutes?: number | undefined;
}
export const AUTOPILOT_ENDED = "Autopilot has already ended. Open the screen again.";

export class TelegramDeskError extends Schema.TaggedError<TelegramDeskError>()(
  "TelegramDeskError",
  { message: Schema.String },
) {}

const DAY_MS = 86_400_000;
const PAGE = 100;
/** Groups and private chats keep 2,000 messages or 90 days; channels 300 posts or 180 days. */
const BACKFILL = {
  group: { rows: 2_000, days: 90 },
  channel: { rows: 300, days: 180 },
} as const;
const WAIT_MS = 25_000;
const WAIT_TIMEOUT_MS = 35_000;
const SWEEP_MS = 30 * 60_000;
const PRUNE_MS = DAY_MS;
const PARK_ON_ERROR_MS = 60_000;
const Ok = Schema.Unknown;
const LoginStarted = Schema.Struct({ loginId: Schema.String });

const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

export class TelegramDesk extends Context.Service<
  TelegramDesk,
  {
    readonly state: Effect.Effect<TgDeskState>;
    readonly setApi: (input: {
      readonly apiId: number;
      readonly apiHash: string;
    }) => Effect.Effect<void, TelegramDeskError>;
    readonly loginStart: (input: {
      readonly role: TgRole;
      readonly botThreadId: ThreadId;
      readonly method: TgLoginMethod;
      readonly phone?: string | undefined;
    }) => Effect.Effect<{ readonly loginId: string }, TelegramDeskError>;
    readonly loginWait: (input: {
      readonly loginId: string;
      readonly after: number;
    }) => Effect.Effect<TgLoginWait, TelegramDeskError>;
    readonly loginCode: (input: {
      readonly loginId: string;
      readonly code: string;
    }) => Effect.Effect<void, TelegramDeskError>;
    readonly loginPassword: (input: {
      readonly loginId: string;
      readonly password: string;
    }) => Effect.Effect<void, TelegramDeskError>;
    readonly loginConfirm: (loginId: string) => Effect.Effect<void, TelegramDeskError>;
    readonly loginCancel: (loginId: string) => Effect.Effect<TgSessionEnd, TelegramDeskError>;
    readonly dialogs: (input: {
      readonly accountKey: string;
      readonly people: boolean;
    }) => Effect.Effect<ReadonlyArray<TgDialog>, TelegramDeskError>;
    readonly setChat: (input: {
      readonly accountKey: string;
      readonly chatId: number;
      readonly mode: TgMode;
      readonly botThreadId: ThreadId;
    }) => Effect.Effect<void, TelegramDeskError>;
    readonly move: (input: {
      readonly from: string;
      readonly to: string;
      readonly chatIds: ReadonlyArray<number>;
    }) => Effect.Effect<void, TelegramDeskError>;
    readonly pause: (input: {
      readonly accountKey: string;
      readonly paused: boolean;
    }) => Effect.Effect<void, TelegramDeskError>;
    /**
     * `until` is an ISO time, or null to end autopilot now. Without it only `paused` changes, and
     * an autopilot that has ended stays ended.
     */
    readonly autopilot: (input: AutopilotInput) => Effect.Effect<void, TelegramDeskError>;
    readonly disconnect: (accountKey: string) => Effect.Effect<TgSessionEnd, TelegramDeskError>;
    /** One `/tg/wait` round: the only caller of it. */
    readonly pumpOnce: Effect.Effect<void, TelegramDeskError>;
    /** One page per account: a gap first, else backfill; plus the sweep and the daily prune. */
    readonly tick: Effect.Effect<void, TelegramDeskError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope | Scheduler.Scheduler>;
  }
>()("t3/telegramDesk/TelegramDesk") {}

export const make = Effect.gen(function* () {
  const botSwitch = yield* BotSwitch;
  const vault = yield* Vault.VaultClient;
  const store = yield* TelegramDeskStore;
  const connections = yield* ConnectionStore;
  // Absent in tests of the pump alone; the server always provides it.
  const inbound = yield* Effect.serviceOption(Inbound);
  const replies = yield* Effect.serviceOption(Replies);
  const fail = (error: { readonly message: string }) =>
    new TelegramDeskError({ message: error.message });
  const saved = Effect.mapError(() => fail({ message: "Could not save Telegram messages." }));
  const call = <S extends Schema.Top>(path: string, body: object, success: S, timeoutMs?: number) =>
    vault
      .call(path, body, success, timeoutMs === undefined ? undefined : { timeoutMs })
      .pipe(Effect.mapError(fail));
  const now = Clock.currentTimeMillis;

  /** Accounts waiting out a flood wait or an error, until the given time. */
  const parked = new Map<string, number>();
  /** Chats with a live message since the last sweep. */
  const spoke = new Set<string>();
  let lastSweep: number | undefined;
  let lastPrune: number | undefined;
  /** Each bot's call names: the first names of the accounts bound to it. */
  let callNames = new Map<string, ReadonlyArray<string>>();

  const sync = Effect.gen(function* () {
    const remote = yield* call("/tg/state", {}, TgVaultState);
    yield* store.syncChats(remote.chats, isoOf(yield* now)).pipe(saved);
    callNames = new Map();
    for (const account of remote.accounts) {
      const first = account.name.trim().split(/\s+/u)[0];
      if (first)
        callNames.set(account.botThreadId, [...(callNames.get(account.botThreadId) ?? []), first]);
    }
    // A bot bound to a chat runs sealed: `ConnectionStore.held` reads this list.
    const desk = [
      ...new Set(
        remote.chats.filter((chat) => chat.mode !== "off").map((chat) => chat.botThreadId),
      ),
    ].toSorted();
    if ((yield* connections.read).desk.join() !== desk.join())
      yield* connections
        .mutate((file) => ({ ...file, desk }))
        .pipe(Effect.mapError(() => fail({ message: "Could not save which bots read Telegram." })));
    return remote;
  });

  const state: Effect.Effect<TgDeskState> = Effect.gen(function* () {
    const remote = yield* sync;
    const rows = yield* store.chats.pipe(saved);
    const stats = yield* store.stats.pipe(saved);
    return {
      available: true,
      apiSetAt: remote.apiSetAt,
      accounts: remote.accounts,
      chats: remote.chats.map((chat): TgChat => {
        const key = chatKey(chat.botThreadId, chat.chatId);
        const row = rows.find((r) => chatKey(r.botThreadId, r.chatId) === key);
        const stat = stats.get(key);
        return {
          ...chat,
          stored: stat?.stored ?? 0,
          oldestAt: stat?.oldestAt ?? null,
          syncedAt: row?.syncedAt ?? null,
          backfill: row?.backfillDone === 1 ? "done" : "running",
        };
      }),
    };
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("telegram desk state unavailable", { error: error.message }).pipe(
        Effect.as({ available: false, apiSetAt: null, accounts: [], chats: [] }),
      ),
    ),
  );

  const history = (chat: ChatRow, query: { readonly before?: number; readonly minId?: number }) =>
    call(
      "/tg/history",
      { accountKey: chat.accountKey, chatId: chat.chatId, limit: PAGE, ...query },
      TgHistoryPage,
    );

  const park = (accountKey: string, until: number) =>
    Effect.sync(() => parked.set(accountKey, Math.max(parked.get(accountKey) ?? 0, until)));

  /** Pages forward from the cursor until a page comes back empty. */
  const reconcilePage = Effect.fn("TelegramDesk.reconcilePage")(function* (
    chat: ChatRow,
    at: number,
  ) {
    // No cursor yet: the backfill's first page starts at the newest message anyway.
    if (chat.lastMessageId === 0) return yield* store.setReconcile([chat], false).pipe(saved);
    const page = yield* history(chat, { minId: chat.lastMessageId });
    if (page.retryAfter !== null) return yield* park(chat.accountKey, at + page.retryAfter * 1000);
    if (page.messages.length === 0) return yield* store.setReconcile([chat], false).pipe(saved);
    yield* store.storePage(chat, page.messages, isoOf(at)).pipe(saved);
  });

  /** Pages back from the oldest stored message until a bound is reached; the cursor survives a restart. */
  const backfillPage = Effect.fn("TelegramDesk.backfillPage")(function* (
    chat: ChatRow,
    at: number,
  ) {
    const limit = chat.kind === "channel" ? BACKFILL.channel : BACKFILL.group;
    const before = chat.backfillBefore === null ? undefined : Number(chat.backfillBefore);
    const page = yield* history(chat, before === undefined ? {} : { before });
    if (page.retryAfter !== null) return yield* park(chat.accountKey, at + page.retryAfter * 1000);
    const cutoff = isoOf(at - limit.days * DAY_MS);
    // After a move the old account already stored what came before.
    const floor = yield* store.floorAt(chat).pipe(saved);
    const kept = page.messages.filter(
      (message) => message.at >= cutoff && (floor === null || message.at > floor),
    );
    yield* store.storePage(chat, kept, isoOf(at)).pipe(saved);
    const oldest = page.messages.at(-1);
    const stored = yield* store.count(chat).pipe(saved);
    const done =
      oldest === undefined ||
      stored >= limit.rows ||
      oldest.at < cutoff ||
      (floor !== null && oldest.at <= floor);
    yield* store.setBackfill(chat, oldest?.messageId ?? before ?? null, done).pipe(saved);
  });

  /** Telegram may skip pushing channel updates, so quiet supergroups and channels get a reconcile. */
  const sweep = Effect.fn("TelegramDesk.sweep")(function* (rows: ReadonlyArray<ChatRow>) {
    const quiet = rows.filter(
      (row) =>
        row.backfillDone === 1 &&
        (row.kind === "channel" || sharedMessageIds(row.chatId)) &&
        !spoke.has(chatKey(row.botThreadId, row.chatId)),
    );
    spoke.clear();
    yield* store.setReconcile(quiet, true).pipe(saved);
  });

  const tick = Effect.gen(function* () {
    if (Option.isSome(inbound)) yield* inbound.value.tick;
    if (Option.isSome(replies)) yield* replies.value.tick;
    // The vault hands Auto chats back to Draft when autopilot ends; this picks the change up.
    if ((yield* store.chats.pipe(saved)).some((row) => row.mode === "auto")) yield* sync;
    const at = yield* now;
    lastSweep ??= at;
    lastPrune ??= at;
    const bound = (yield* store.chats.pipe(saved)).filter((row) => row.mode !== "off");
    if (at - lastSweep >= SWEEP_MS) {
      lastSweep = at;
      yield* sweep(bound);
    }
    if (at - lastPrune >= PRUNE_MS) {
      lastPrune = at;
      yield* store.prune(isoOf(at - RETENTION_DAYS * DAY_MS)).pipe(saved);
    }
    const rows = (yield* store.chats.pipe(saved)).filter((row) => row.mode !== "off");
    const due = [
      ...new Set(
        rows
          .filter((row) => row.reconcile === 1 || row.backfillDone === 0)
          .map((row) => row.accountKey),
      ),
    ].filter((accountKey) => (parked.get(accountKey) ?? 0) <= at);
    if (due.length === 0) return;
    // A paused or errored account refuses reads; its chats keep their marks until it reads again.
    const remote = yield* call("/tg/state", {}, TgVaultState).pipe(Effect.option);
    if (Option.isNone(remote)) return;
    const reading = new Set(
      remote.value.accounts
        .filter((account) => account.status === "connected" && !account.paused)
        .map((account) => account.key),
    );
    yield* Effect.forEach(
      due,
      (accountKey) => {
        if (!reading.has(accountKey)) return park(accountKey, at + PARK_ON_ERROR_MS);
        const mine = rows.filter((row) => row.accountKey === accountKey);
        const gap = mine.find((row) => row.reconcile === 1);
        const behind = mine.find((row) => row.backfillDone === 0);
        const page =
          gap !== undefined
            ? reconcilePage(gap, at)
            : behind !== undefined
              ? backfillPage(behind, at)
              : Effect.void;
        return page.pipe(
          Effect.catch((error) =>
            Effect.logWarning("telegram history page failed", {
              accountKey,
              error: error.message,
            }).pipe(Effect.andThen(park(accountKey, at + PARK_ON_ERROR_MS))),
          ),
        );
      },
      { discard: true },
    );
  });

  const pumpOnce = Effect.gen(function* () {
    const previous = yield* store.cursor.pipe(saved);
    const result = yield* call(
      "/tg/wait",
      {
        stream: Option.isSome(previous) ? previous.value.stream : null,
        after: Option.isSome(previous) ? previous.value.next : 0,
        waitMs: WAIT_MS,
      },
      TgWaitResult,
      WAIT_TIMEOUT_MS,
    );
    // A restarted vault: take its bindings before storing what it says.
    if (Option.isNone(previous) || previous.value.stream !== result.stream) yield* sync;
    const at = yield* now;
    const chats = yield* store.applyWait(result, previous, isoOf(at)).pipe(saved);
    for (const chat of chats) spoke.add(chatKey(chat.botThreadId, chat.chatId));
    if (chats.length > 0) {
      const rows = yield* store.chats.pipe(saved);
      for (const event of result.events) {
        if (event.type !== "message") continue;
        const chat = rows.find(
          (row) =>
            row.accountKey === event.accountKey &&
            row.chatId === event.chatId &&
            row.mode !== "off",
        );
        if (chat === undefined) continue;
        // The owner answered in Telegram herself: the chat's open card is moot.
        if (Option.isSome(replies) && event.from === "owner" && !event.edited)
          yield* replies.value
            .supersede(chat.botThreadId, [chat.chatId])
            .pipe(Effect.ignore({ log: true }));
        if (Option.isSome(inbound))
          yield* inbound.value.heard(chat, event, callNames.get(chat.botThreadId) ?? []);
      }
    }
  });

  /** A move hands the chats to another account: cards drafted for the old one never send. */
  const move = Effect.fn("TelegramDesk.move")(function* (input: {
    readonly from: string;
    readonly to: string;
    readonly chatIds: ReadonlyArray<number>;
  }) {
    const before = (yield* store.chats.pipe(saved)).filter(
      (row) => row.accountKey === input.from && input.chatIds.includes(row.chatId),
    );
    yield* thenSync("/tg/move", input);
    if (Option.isNone(replies)) return;
    for (const botThreadId of new Set(before.map((row) => row.botThreadId)))
      yield* replies.value
        .supersede(
          botThreadId,
          before.filter((row) => row.botThreadId === botThreadId).map((row) => row.chatId),
        )
        .pipe(Effect.mapError(fail));
  });

  const passThrough = (path: string, body: object) => call(path, body, Ok).pipe(Effect.asVoid);
  /** Owner changes to bindings land in the vault first; the rows follow at once. */
  const thenSync = (path: string, body: object) =>
    passThrough(path, body).pipe(Effect.andThen(sync), Effect.asVoid);

  /** One change at a time: an end between another's read and write would be written over. */
  const autopilotLock = yield* Semaphore.make(1);
  const autopilot = Effect.fn("TelegramDesk.autopilot")(function* (input: AutopilotInput) {
    const { accountKey, paused } = input;
    const stored = (yield* sync).accounts.find((account) => account.key === accountKey)?.autopilot;
    if (input.until === undefined && !stored)
      return yield* fail({ message: "This account has no autopilot." });
    const ended = !stored?.until || Date.parse(stored.until) <= (yield* now);
    // A screen starts a new one with `paused` as it is stored, so this one pauses an old one.
    const stale = paused && input.until !== null && stored?.paused !== true;
    if (ended && (input.until === undefined || (stored && stale)))
      return yield* fail({ message: AUTOPILOT_ENDED });
    const wanted = input.until === undefined ? (stored?.until ?? null) : input.until;
    const until = wanted === null ? null : Date.parse(wanted);
    if (until !== null && Number.isNaN(until))
      return yield* fail({ message: "That end time is not a date." });
    yield* thenSync("/tg/autopilot", {
      accountKey,
      paused,
      until,
      holding: input.holding ?? stored?.holding ?? "",
      fallbackMinutes: input.fallbackMinutes ?? stored?.fallbackMinutes ?? 180,
    });
  }, autopilotLock.withPermit);

  return TelegramDesk.of({
    state,
    setApi: Effect.fn("TelegramDesk.setApi")((input) => passThrough("/tg/api", input)),
    loginStart: Effect.fn("TelegramDesk.loginStart")((input) =>
      call("/tg/login/start", input, LoginStarted),
    ),
    loginWait: Effect.fn("TelegramDesk.loginWait")(({ loginId, after }) =>
      call("/tg/login/wait", { loginId, after, waitMs: WAIT_MS }, TgLoginWait, WAIT_TIMEOUT_MS),
    ),
    loginCode: Effect.fn("TelegramDesk.loginCode")((input) => passThrough("/tg/login/code", input)),
    loginPassword: Effect.fn("TelegramDesk.loginPassword")((input) =>
      passThrough("/tg/login/password", input),
    ),
    loginConfirm: Effect.fn("TelegramDesk.loginConfirm")((loginId) =>
      passThrough("/tg/login/confirm", { loginId }),
    ),
    loginCancel: Effect.fn("TelegramDesk.loginCancel")((loginId) =>
      call("/tg/login/cancel", { loginId }, TgSessionEnd),
    ),
    dialogs: Effect.fn("TelegramDesk.dialogs")(function* (input) {
      const rows = yield* call("/tg/dialogs", input, Schema.Array(TgVaultDialog));
      const remote = yield* sync;
      const bot = remote.accounts.find((account) => account.key === input.accountKey)?.botThreadId;
      const known = new Set(
        (yield* store.chats.pipe(saved))
          .filter((row) => row.botThreadId === bot)
          .map((row) => row.chatId),
      );
      return rows.map((row): TgDialog => ({ ...row, known: known.has(row.chatId) }));
    }),
    setChat: Effect.fn("TelegramDesk.setChat")((input) => thenSync("/tg/chat", input)),
    move,
    pause: Effect.fn("TelegramDesk.pause")((input) => passThrough("/tg/pause", input)),
    autopilot,
    disconnect: Effect.fn("TelegramDesk.disconnect")((accountKey) =>
      call("/tg/disconnect", { accountKey }, TgSessionEnd).pipe(Effect.tap(() => sync)),
    ),
    pumpOnce,
    tick,
    start: Effect.fn("TelegramDesk.start")(function* () {
      yield* forkParked(
        Effect.forever(
          pumpOnce.pipe(
            Effect.catch((error) =>
              Effect.logDebug("telegram pump waiting for the vault", { error: error.message }).pipe(
                Effect.andThen(Effect.sleep(Duration.seconds(5))),
              ),
            ),
          ),
        ).pipe(botSwitch.whileOn),
      );
      const scheduler = yield* Scheduler.Scheduler;
      yield* scheduler.register(
        "telegram-desk",
        botSwitch.run(tick).pipe(Effect.catchTags({ BotsOffError: () => Effect.void })),
      );
    }),
  });
});

export const layer = Layer.effect(TelegramDesk, make);

const ENDED = {
  en: "Autopilot has already ended.",
  uk: "Автопілот уже завершився.",
  ru: "Автопилот уже завершился.",
} as const;
const PAUSED = {
  en: "Autopilot paused. Replies wait for you.",
  uk: "Автопілот на паузі. Відповіді чекають на вас.",
  ru: "Автопилот на паузе. Ответы ждут вас.",
} as const;

export const autopilotCards = Layer.effectDiscard(
  Effect.gen(function* () {
    const telegram = yield* Telegram;
    const desk = yield* TelegramDesk;
    const threads = yield* Effect.serviceOption(Threads.ThreadManagementService);
    const languageOf = Effect.fn("TelegramDesk.autopilotLanguage")(function* (accountKey: string) {
      const bot = (yield* desk.state).accounts.find((account) => account.key === accountKey);
      if (bot === undefined || Option.isNone(threads)) return "en" as const;
      return yield* chatLanguageOf(threads.value, bot.botThreadId).pipe(
        Effect.orElseSucceed((): ChatLanguage => "en"),
      );
    });
    yield* telegram.onCards({
      prefix: AUTOPILOT_PREFIX,
      tap: (data) => {
        const accountKey = data.slice(AUTOPILOT_PREFIX.length);
        return desk.autopilot({ accountKey, paused: true }).pipe(
          Effect.as(PAUSED),
          Effect.catchIf(
            (error) => error.message === AUTOPILOT_ENDED,
            () => Effect.succeed(ENDED),
          ),
          Effect.flatMap((said) =>
            Effect.map(languageOf(accountKey), (language): string => said[language]),
          ),
          Effect.catch((error) => Effect.succeed(error.message)),
        );
      },
      replied: () => Effect.succeed(false),
    });
  }),
);
