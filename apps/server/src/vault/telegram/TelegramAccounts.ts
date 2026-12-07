/**
 * Telegram accounts in the vault: logins, the chat allowlist, read limits, the event buffer and
 * replies. Nothing leaves here for a chat that is not bound, and only a `desk` account sends, in a
 * chat whose mode allows the actor, within the ceilings in `limits.ts`.
 */
import type {
  TgAccount,
  TgLoginMethod,
  TgLoginStep,
  TgLoginWait,
  TgMode,
  TgRole,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { TelegramAccount, TelegramFile, VaultStore } from "../VaultStore.ts";
import type {
  TgClient,
  TgClientFactory,
  TgDialogInfo,
  TgMessage,
  TgUpdate,
  TgUser,
} from "./client.ts";
import {
  AUTOPILOT_MAX_MS,
  allowedModes,
  autopilotOn,
  BUFFER_EVENTS,
  BUFFER_MS,
  CODE_TRIES,
  DIALOGS_CACHE_MS,
  DIALOGS_EVERY_MS,
  dayOf,
  HISTORY_PAGE_MAX,
  HISTORY_PER_DAY,
  HISTORY_PER_MINUTE,
  HOLD_EVERY_MS,
  isoOf,
  LOGIN_LIMIT_MS,
  NO_AUTOPILOT,
  NO_SENDS,
  OWNER_QUIET_MS,
  PASSWORD_TRIES,
  PEER_FLOOD_MS,
  phoneTail,
  REPLY_AGE_MS,
  SENT_IDS_KEPT,
  sendDelay,
  sendTextRefusal,
  TEXT_CHARS,
  type TgActor,
  takeDay,
  takeMinute,
  takeSend,
  takeSendCode,
  isTgFault,
  type TgFault,
  tgFault,
  unbindable,
} from "./limits.ts";
import type {
  TgEvent,
  TgHistoryPage,
  TgMessageRow,
  TgSendResult,
  TgVaultDialog,
  TgVaultState,
  TgWaitResult,
} from "./wire.ts";

export class TelegramError extends Schema.TaggedError<TelegramError>()("TelegramError", {
  message: Schema.String,
}) {}

type Store = Pick<
  VaultStore,
  "telegramDir" | "telegram" | "saveTelegram" | "getTelegramApi" | "setTelegramApi" | "newId"
>;

const REVOKED = "Telegram ended this session. Log in again.";
const WAIT_MAX_MS = 30_000;
const LOGOUT_MS = 15_000;
const RECONNECT_WAIT_MS = 15_000;

interface Login {
  readonly id: string;
  readonly role: TgRole;
  readonly botThreadId: ThreadId;
  readonly method: TgLoginMethod;
  readonly phone: string | undefined;
  readonly file: string;
  readonly confirmed: Deferred.Deferred<void>;
  seq: number;
  step: TgLoginStep;
  changed: Deferred.Deferred<void>;
  answer: Deferred.Deferred<string> | undefined;
  client: TgClient | undefined;
  /**
   * Set before the first sign-in call: Telegram may take it even when its answer is lost, so from
   * then on the session may be in the owner's Devices list.
   */
  authorized: boolean;
  deviceLeft: boolean;
  finished: boolean;
  fiber: Fiber.Fiber<void> | undefined;
}

/** `desk` is a message the vault sent; `owner` one the owner wrote, here or from another device. */
const messageRow = (
  message: TgMessage,
  owners: ReadonlyArray<number>,
  sent: (message: TgMessage) => boolean,
): TgMessageRow => ({
  chatId: message.chatId,
  messageId: message.messageId,
  at: isoOf(message.at),
  from: sent(message)
    ? "desk"
    : message.outgoing || owners.includes(message.senderId)
      ? "owner"
      : "them",
  senderId: message.senderId,
  senderName: message.senderName,
  text: message.text.slice(0, TEXT_CHARS),
  media: message.media,
  replyTo: message.replyTo,
  mentioned: message.mentioned,
  edited: message.edited,
  forwarded: message.forwarded,
});

const accountView = (key: string, account: TelegramFile["accounts"][string]): TgAccount => ({
  key,
  role: account.role,
  userId: account.userId,
  name: account.name,
  username: account.username,
  phoneTail: account.phoneTail,
  status: account.status,
  error: account.error,
  paused: account.paused,
  connectedAt: account.connectedAt,
  botThreadId: account.botThreadId,
  autopilot:
    account.role === "desk"
      ? {
          until: account.autopilot.until === null ? null : isoOf(account.autopilot.until),
          paused: account.autopilot.paused,
          holding: account.autopilot.holding,
          fallbackMinutes: account.autopilot.fallbackMinutes,
        }
      : null,
});

/** Auto chats answer by the owner's tap again. */
const draftChats = (chats: TelegramAccount["chats"]): TelegramAccount["chats"] =>
  Object.fromEntries(
    Object.entries(chats).map(([id, chat]) => [
      id,
      chat.mode === "auto" ? { ...chat, mode: "draft" as const } : chat,
    ]),
  );

export const make = Effect.fn("TelegramAccounts.make")(function* (options: {
  readonly store: Store;
  /** Loaded on first use, so a vault without Telegram accounts never loads mtcute. */
  readonly loadFactory: () => Promise<TgClientFactory>;
  readonly appVersion: string;
}) {
  const { store } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  // mtcute calls back from its own promises; these enter Effect with the vault's services.
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);
  const lock = yield* Semaphore.make(1);
  const fail = (message: string) => new TelegramError({ message });
  const asError = Effect.mapError((error: { readonly message: string }) => fail(error.message));

  const clients = new Map<string, TgClient>();
  const opening = new Set<string>();
  const minutes = new Map<string, ReadonlyArray<number>>();
  const dialogCache = new Map<
    string,
    { readonly at: number; readonly rows: ReadonlyArray<TgDialogInfo> }
  >();
  const dialogFetchedAt = new Map<string, number>();
  let sentCodes: ReadonlyArray<{ readonly phone: string; readonly at: number }> = [];
  const sendLocks = new Map<string, Semaphore.Semaphore>();
  const lastSendAt = new Map<string, number>();
  const chatSendAt = new Map<string, number>();
  /** The text a send is putting out, so its own update arriving first reads as `desk`. */
  const inFlight = new Map<string, string>();
  const sentBy = (key: string) => (message: TgMessage) => {
    const account = store.telegram().accounts[key];
    return (
      (account?.sent[String(message.chatId)] ?? []).some(
        (entry) => entry.id === message.messageId,
      ) ||
      (message.outgoing && inFlight.get(`${key}:${message.chatId}`) === message.text)
    );
  };
  let login: Login | undefined;
  let factory: Promise<TgClientFactory> | undefined;

  const stream = yield* store.newId.pipe(asError);
  let seq = 0;
  let buffer: ReadonlyArray<{ readonly event: TgEvent; readonly at: number }> = [];
  let wake = Deferred.makeUnsafe<void>();

  const log = (line: string) => void runFork(Effect.logWarning(line));
  const sessionFile = (name: string) => path.join(store.telegramDir, `${name}.db`);
  const SESSION_SUFFIXES = ["", "-wal", "-shm", "-journal"];
  const removeSession = (file: string) =>
    Effect.forEach(SESSION_SUFFIXES, (suffix) => fs.remove(`${file}${suffix}`, { force: true }), {
      discard: true,
    }).pipe(Effect.ignore({ log: true }));
  const moveSession = (from: string, to: string) =>
    Effect.forEach(
      SESSION_SUFFIXES,
      (suffix) =>
        fs
          .exists(`${from}${suffix}`)
          .pipe(
            Effect.flatMap((present) =>
              present ? fs.rename(`${from}${suffix}`, `${to}${suffix}`) : Effect.void,
            ),
          ),
      { discard: true },
    ).pipe(Effect.mapError(() => tgFault("failed", "Could not keep the new session.")));

  const call = <A>(run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (error) =>
        isTgFault(error)
          ? error
          : tgFault("failed", error instanceof Error ? error.message : String(error)),
    });

  const newClient = Effect.fn("TelegramAccounts.newClient")(function* (file: string) {
    const api = yield* store.getTelegramApi.pipe(
      Effect.mapError((error) => tgFault("failed", error.message)),
    );
    if (Option.isNone(api)) return yield* tgFault("failed", "Save the API ID and hash first.");
    const load = (factory ??= options.loadFactory().catch((error: unknown) => {
      factory = undefined;
      throw error;
    }));
    const create = yield* call(() => load);
    return yield* call(() =>
      create({
        sessionFile: file,
        apiId: api.value.apiId,
        apiHash: api.value.apiHash,
        appVersion: options.appVersion,
        log,
      }),
    );
  });

  /** Every write to telegram.json goes through here; a string from `change` refuses the edit. */
  const edit = Effect.fn("TelegramAccounts.edit")(function* (
    change: (file: TelegramFile) => TelegramFile | string,
  ) {
    yield* lock.withPermit(
      Effect.gen(function* () {
        const next = change(store.telegram());
        if (typeof next === "string") return yield* fail(next);
        yield* store.saveTelegram(next).pipe(Effect.mapError((error) => fail(error.message)));
      }),
    );
  });

  const editAccount = (
    key: string,
    change: (account: TelegramFile["accounts"][string]) => TelegramFile["accounts"][string],
  ) =>
    edit((file) => {
      const account = file.accounts[key];
      return account === undefined
        ? "That account is gone."
        : { ...file, accounts: { ...file.accounts, [key]: change(account) } };
    });

  const push = Effect.fn("TelegramAccounts.push")(function* (event: (seq: number) => TgEvent) {
    const now = yield* Clock.currentTimeMillis;
    seq += 1;
    buffer = [
      ...buffer.filter((held) => now - held.at < BUFFER_MS),
      { event: event(seq), at: now },
    ].slice(-BUFFER_EVENTS);
    const woken = wake;
    wake = Deferred.makeUnsafe<void>();
    yield* Deferred.succeed(woken, undefined);
  });

  const closeClient = (key: string) =>
    Effect.suspend(() => {
      const client = clients.get(key);
      clients.delete(key);
      return client === undefined ? Effect.void : call(() => client.close()).pipe(Effect.ignore);
    });

  const markError = Effect.fn("TelegramAccounts.markError")(function* (
    key: string,
    message: string,
  ) {
    yield* editAccount(key, (account) => ({ ...account, status: "error", error: message })).pipe(
      Effect.ignore({ log: true }),
    );
    yield* closeClient(key);
    yield* push((seq) => ({
      type: "account",
      seq,
      accountKey: key,
      status: "error",
      error: message,
    }));
  });

  // Per update, so untraced: only bound chats of a connected, unpaused account reach the buffer.
  const onUpdate = Effect.fnUntraced(function* (key: string, update: TgUpdate) {
    const file = store.telegram();
    const account = file.accounts[key];
    if (account === undefined || account.status !== "connected" || account.paused) return;
    if (update.type === "message") {
      const chat = account.chats[String(update.message.chatId)];
      if (chat === undefined || chat.mode === "off") return;
      const row = messageRow(update.message, file.owners, sentBy(key));
      // A new owner message answers what came before it and keeps autopilot quiet for a while.
      if (row.from === "owner" && !row.edited) {
        const id = String(row.chatId);
        yield* editAccount(key, (current) => ({
          ...current,
          ownerAt: { ...current.ownerAt, [id]: update.message.at },
          answeredId: {
            ...current.answeredId,
            [id]: Math.max(current.answeredId[id] ?? 0, row.messageId),
          },
        })).pipe(Effect.ignore({ log: true }));
      }
      yield* push((seq) => ({ type: "message", seq, accountKey: key, ...row }));
      return;
    }
    const bound = Object.entries(account.chats).some(
      ([chatId, chat]) =>
        chat.mode !== "off" &&
        (update.chatId === null ? chat.kind !== "channel" : chatId === String(update.chatId)),
    );
    if (!bound) return;
    yield* push((seq) => ({
      type: "deleted",
      seq,
      accountKey: key,
      chatId: update.chatId,
      messageIds: [...update.messageIds],
    }));
  });

  const onFault = (key: string, fault: TgFault) =>
    fault.kind === "revoked"
      ? markError(key, REVOKED)
      : Effect.logWarning("telegram account fault", { key, error: fault.message });

  /** Starts an account's client; a session Telegram revoked marks the account and stops. */
  const openClient = Effect.fn("TelegramAccounts.openClient")(function* (key: string) {
    if (opening.has(key) || clients.has(key)) return;
    opening.add(key);
    yield* Effect.gen(function* () {
      const account = store.telegram().accounts[key];
      if (account === undefined || account.status !== "connected" || account.paused) return;
      const client = yield* newClient(sessionFile(key));
      clients.set(key, client);
      yield* call(() =>
        client.listen(
          (update) => void runFork(onUpdate(key, update)),
          (fault) => void runFork(onFault(key, fault)),
        ),
      ).pipe(Effect.tapError(() => closeClient(key)));
    }).pipe(
      Effect.retry({
        while: (fault: TgFault) => fault.kind !== "revoked",
        schedule: Schedule.spaced(Duration.minutes(1)),
      }),
      Effect.catch((fault) => onFault(key, fault)),
      Effect.ensuring(Effect.sync(() => opening.delete(key))),
    );
  });
  const startClient = (key: string) => openClient(key).pipe(Effect.forkIn(scope), Effect.asVoid);

  /**
   * False when Telegram did not take the logout in time. A timed-out call stays pending until the
   * caller closes the client.
   */
  const logOutClient = Effect.fn("TelegramAccounts.logOutClient")((client: TgClient) =>
    call(() => client.logOut()).pipe(
      Effect.catchIf(
        (fault) => fault.kind === "revoked",
        () => Effect.void,
      ),
      Effect.timeoutOption(Duration.millis(LOGOUT_MS)),
      Effect.map(Option.isSome),
      Effect.catch((fault) =>
        Effect.logWarning("telegram logout failed", { error: fault.message }).pipe(
          Effect.as(false),
        ),
      ),
    ),
  );

  /**
   * Logs a session out of Telegram before its file goes, so no device stays in the owner's list.
   * With no running client it opens the file. False when Telegram may still list the session.
   */
  const endSession = Effect.fn("TelegramAccounts.endSession")(function* (
    file: string,
    running: TgClient | undefined,
  ) {
    if (running !== undefined) return yield* logOutClient(running);
    if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return true;
    const opened = yield* newClient(file).pipe(
      Effect.tapError((fault) =>
        Effect.logWarning("telegram logout could not open the session", { error: fault.message }),
      ),
      Effect.option,
    );
    if (Option.isNone(opened)) return false;
    const ended = yield* logOutClient(opened.value);
    yield* call(() => opened.value.close()).pipe(Effect.ignore);
    return ended;
  });

  /** An account back from a pause or a new login: the server reads what it missed from history. */
  const pushConnected = (key: string) =>
    push((seq) => ({ type: "account", seq, accountKey: key, status: "connected", error: null }));

  /** Refusals and flood waits for one account's reads. */
  const readable = Effect.fn("TelegramAccounts.readable")(function* (key: string) {
    const account = store.telegram().accounts[key];
    if (account === undefined) return yield* fail("That account is gone.");
    if (account.status !== "connected") return yield* fail(account.error ?? REVOKED);
    if (account.paused) return yield* fail("This account is paused.");
    return account;
  });

  const floodWait = Effect.fn("TelegramAccounts.floodWait")(function* (
    key: string,
    fault: TgFault,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* editAccount(key, (account) => ({ ...account, floodUntil: now + fault.seconds * 1000 }));
    return fault.seconds;
  });

  const faultError = (key: string, fault: TgFault) =>
    fault.kind === "revoked"
      ? markError(key, REVOKED).pipe(Effect.andThen(Effect.fail(fail(REVOKED))))
      : Effect.fail(fail(fault.message));

  /** The account's dialogs: cached 60 s, fetched at most once per 30 s. */
  const dialogsOf = Effect.fn("TelegramAccounts.dialogsOf")(function* (
    key: string,
    fresh: boolean,
  ) {
    const account = yield* readable(key);
    const now = yield* Clock.currentTimeMillis;
    const cached = dialogCache.get(key);
    if (cached !== undefined && !fresh && now - cached.at < DIALOGS_CACHE_MS) return cached.rows;
    const last = dialogFetchedAt.get(key);
    if (last !== undefined && now - last < DIALOGS_EVERY_MS) {
      if (cached !== undefined) return cached.rows;
      return yield* fail("Telegram's chat list was just read. Try again in half a minute.");
    }
    if (account.floodUntil !== null && account.floodUntil > now)
      return yield* fail(
        `Telegram asked to wait. Try again in ${Math.ceil((account.floodUntil - now) / 1000)} s.`,
      );
    const client = clients.get(key);
    if (client === undefined) return yield* fail("This account is still connecting.");
    dialogFetchedAt.set(key, now);
    const rows = yield* call(() => client.dialogs()).pipe(
      Effect.catch((fault) =>
        fault.kind === "flood"
          ? floodWait(key, fault).pipe(
              Effect.andThen((seconds) =>
                Effect.fail(fail(`Telegram asked to wait. Try again in ${seconds} s.`)),
              ),
            )
          : faultError(key, fault),
      ),
    );
    dialogCache.set(key, { at: now, rows });
    return rows;
  });

  const setStep = Effect.fn("TelegramAccounts.setStep")(function* (
    current: Login,
    step: TgLoginStep,
  ) {
    current.seq += 1;
    current.step = step;
    const woken = current.changed;
    current.changed = Deferred.makeUnsafe<void>();
    yield* Deferred.succeed(woken, undefined);
  });

  /** Shows a step that needs a typed value and waits for it. The value is never kept. */
  const ask = Effect.fn("TelegramAccounts.ask")(function* (current: Login, step: TgLoginStep) {
    const answer = yield* Deferred.make<string>();
    current.answer = answer;
    yield* setStep(current, step);
    return yield* Deferred.await(answer);
  });

  const qrFlow = (current: Login, client: TgClient) => {
    let wrong = 0;
    return call((signal) => {
      current.authorized = true;
      return client.signInQr({
        onUrl: (url, expiresAt) =>
          void runFork(setStep(current, { step: "qr", url, expiresAt: isoOf(expiresAt) })),
        password: () =>
          wrong >= PASSWORD_TRIES
            ? Promise.reject(tgFault("failed", "Too many wrong passwords."))
            : runPromise(ask(current, { step: "password", wrong: wrong > 0 })),
        onWrongPassword: () => {
          wrong += 1;
        },
        signal,
      });
    });
  };

  const passwordFlow = Effect.fn("TelegramAccounts.passwordFlow")(function* (
    current: Login,
    client: TgClient,
  ) {
    for (let tries = 0; ; tries += 1) {
      if (tries >= PASSWORD_TRIES) return yield* tgFault("failed", "Too many wrong passwords.");
      const password = yield* ask(current, { step: "password", wrong: tries > 0 });
      const result = yield* call((signal) => client.checkPassword(password, signal)).pipe(
        Effect.result,
      );
      if (result._tag === "Success") return result.success;
      if (result.failure.kind !== "password_invalid") return yield* result.failure;
    }
  });

  const phoneFlow = Effect.fn("TelegramAccounts.phoneFlow")(function* (
    current: Login,
    client: TgClient,
    phone: string,
  ) {
    const sent = yield* call((signal) => client.sendCode(phone, signal));
    for (let tries = 0; ; tries += 1) {
      if (tries >= CODE_TRIES) return yield* tgFault("failed", "Too many wrong codes.");
      const code = yield* ask(current, {
        step: "code",
        via: sent.via,
        length: sent.length,
        wrong: tries > 0,
      });
      current.authorized = true;
      const result = yield* call((signal) =>
        client.signIn({ phone, hash: sent.hash, code, signal }),
      ).pipe(Effect.result);
      if (result._tag === "Success") return result.success;
      if (result.failure.kind === "password_needed") return yield* passwordFlow(current, client);
      if (result.failure.kind !== "code_invalid") return yield* result.failure;
    }
  });

  /** Cancel, a failed step and the time limit all log the new session out and delete its file. */
  const endLogin = Effect.fn("TelegramAccounts.endLogin")(function* (
    current: Login,
    message: string,
  ) {
    if (current.finished) return;
    current.finished = true;
    if (current.answer !== undefined) yield* Deferred.interrupt(current.answer);
    const client = current.client;
    if (client !== undefined) {
      if (current.authorized) current.deviceLeft = !(yield* endSession(current.file, client));
      yield* call(() => client.close()).pipe(Effect.ignore);
    }
    yield* removeSession(current.file);
    yield* setStep(current, { step: "failed", message, deviceLeft: current.deviceLeft });
  });

  /** Confirmed: the session file becomes the account's, keeping a known account's role and chats. */
  const finishLogin = Effect.fn("TelegramAccounts.finishLogin")(function* (
    current: Login,
    client: TgClient,
    user: TgUser,
    key: string,
  ) {
    yield* call(() => client.close()).pipe(Effect.ignore);
    current.deviceLeft = !(yield* endSession(sessionFile(key), clients.get(key)));
    yield* closeClient(key);
    yield* removeSession(sessionFile(key));
    yield* moveSession(current.file, sessionFile(key));
    const now = yield* Clock.currentTimeMillis;
    yield* edit((file) => {
      const known = file.accounts[key];
      const fields = {
        name: user.name,
        username: user.username,
        phoneTail: phoneTail(user.phone),
        status: "connected" as const,
        error: null,
        connectedAt: isoOf(now),
      };
      return {
        owners: file.owners.includes(user.id) ? file.owners : [...file.owners, user.id],
        accounts: {
          ...file.accounts,
          [key]:
            known === undefined
              ? {
                  ...fields,
                  role: current.role,
                  userId: user.id,
                  paused: false,
                  botThreadId: current.botThreadId,
                  chats: {},
                  day: { date: dayOf(now), historyPages: 0 },
                  floodUntil: null,
                  sendDay: NO_SENDS,
                  sendBlockedUntil: null,
                  sent: {},
                  ownerAt: {},
                  answeredId: {},
                  autopilot: NO_AUTOPILOT,
                }
              : { ...known, ...fields },
        },
      };
    }).pipe(Effect.mapError((error) => tgFault("failed", error.message)));
    current.finished = true;
    yield* setStep(current, { step: "done", accountKey: key, deviceLeft: current.deviceLeft });
    yield* pushConnected(key);
    yield* startClient(key);
  }, Effect.uninterruptible);

  const runLogin = Effect.fn("TelegramAccounts.runLogin")(
    function* (current: Login) {
      const client = yield* newClient(current.file);
      current.client = client;
      const user =
        current.method === "qr" || current.phone === undefined
          ? yield* qrFlow(current, client)
          : yield* phoneFlow(current, client, current.phone);
      const known = Object.entries(store.telegram().accounts).find(
        ([, account]) => account.userId === user.id,
      );
      if (known !== undefined && known[1].role !== current.role)
        return yield* tgFault(
          "failed",
          known[1].role === "observe"
            ? "This Telegram account is already connected as read only."
            : "This Telegram account is already connected as a desk.",
        );
      yield* setStep(current, {
        step: "confirm",
        name: user.name,
        username: user.username,
        phoneTail: phoneTail(user.phone),
      });
      yield* Deferred.await(current.confirmed);
      const key =
        known?.[0] ??
        (yield* store.newId.pipe(Effect.mapError((error) => tgFault("failed", error.message))));
      yield* finishLogin(current, client, user, key);
    },
    (effect, current) =>
      effect.pipe(
        Effect.timeoutOption(Duration.millis(LOGIN_LIMIT_MS)),
        Effect.flatMap((done) =>
          Option.isSome(done)
            ? Effect.void
            : endLogin(current, "The login took over five minutes."),
        ),
        Effect.catch((fault) => endLogin(current, fault.message)),
        Effect.onInterrupt(() => endLogin(current, "Cancelled.")),
      ),
  );

  const loginNamed = (loginId: string) =>
    login !== undefined && login.id === loginId
      ? Effect.succeed(login)
      : Effect.fail(fail("That login is over. Start again."));

  const answer = Effect.fn("TelegramAccounts.answer")(function* (
    loginId: string,
    step: TgLoginStep["step"],
    value: string,
  ) {
    const current = yield* loginNamed(loginId);
    if (current.step.step !== step || current.answer === undefined)
      return yield* fail("The login is not waiting for that.");
    const pending = current.answer;
    current.answer = undefined;
    yield* Deferred.succeed(pending, value);
  });

  /** An account whose autopilot ended gets its Auto chats back in Draft, once. */
  const lapse = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const ended = (account: TelegramAccount) =>
      account.autopilot.until !== null &&
      now >= account.autopilot.until &&
      Object.values(account.chats).some((chat) => chat.mode === "auto");
    if (!Object.values(store.telegram().accounts).some(ended)) return;
    yield* edit((file) => ({
      ...file,
      accounts: Object.fromEntries(
        Object.entries(file.accounts).map(([key, account]) => [
          key,
          ended(account) ? { ...account, chats: draftChats(account.chats) } : account,
        ]),
      ),
    }));
  });

  const state = Effect.gen(function* () {
    yield* lapse;
    const api = yield* store.getTelegramApi.pipe(asError);
    const file = store.telegram();
    return {
      apiSetAt: Option.isSome(api) ? api.value.setAt : null,
      accounts: Object.entries(file.accounts).map(([key, account]) => accountView(key, account)),
      chats: Object.entries(file.accounts).flatMap(([accountKey, account]) =>
        Object.entries(account.chats).map(([chatId, chat]) => ({
          accountKey,
          chatId: Number(chatId),
          kind: chat.kind,
          title: chat.title,
          mode: chat.mode,
          botThreadId: chat.botThreadId,
        })),
      ),
    } satisfies TgVaultState;
  });

  /** A crash during a login leaves its session, which nothing can resume: it ends like Cancel. */
  const dropLeftLogins = fs.readDirectory(store.telegramDir).pipe(
    Effect.map((names) => [
      ...new Set(
        names
          .filter((name) => name.startsWith("login-"))
          .map((name) => path.join(store.telegramDir, name.replace(/-(wal|shm|journal)$/, ""))),
      ),
    ]),
    Effect.flatMap((files) =>
      Effect.forEach(
        files,
        (file) =>
          endSession(file, undefined).pipe(
            Effect.tap((ended) =>
              ended
                ? Effect.void
                : Effect.logWarning("a login left by a crash may stay in Telegram's Devices list"),
            ),
            Effect.andThen(removeSession(file)),
          ),
        { discard: true },
      ),
    ),
    Effect.ignore({ log: true }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (login?.fiber !== undefined) yield* Fiber.interrupt(login.fiber);
      yield* Effect.forEach([...clients.keys()], closeClient, { discard: true });
    }),
  );

  return {
    /** Ends logins a crash left, then connects every account that was connected before. */
    start: dropLeftLogins.pipe(
      Effect.andThen(
        Effect.suspend(() =>
          Effect.forEach(Object.keys(store.telegram().accounts), startClient, { discard: true }),
        ),
      ),
    ),
    state,
    setApi: Effect.fn("TelegramAccounts.setApi")(function* (apiId: number, apiHash: string) {
      if (!Number.isInteger(apiId) || apiId < 1) return yield* fail("The API ID is a number.");
      if (!/^[0-9a-f]{32}$/.test(apiHash))
        return yield* fail("The API hash is 32 characters of 0-9 and a-f.");
      const now = yield* Clock.currentTimeMillis;
      yield* store.setTelegramApi({ apiId, apiHash, setAt: isoOf(now) }).pipe(asError);
    }),
    loginStart: Effect.fn("TelegramAccounts.loginStart")(function* (input: {
      readonly role: TgRole;
      readonly botThreadId: ThreadId;
      readonly method: TgLoginMethod;
      readonly phone?: string | undefined;
    }) {
      if (login !== undefined && !login.finished)
        return yield* fail("Another login is in progress. Cancel it first.");
      const api = yield* store.getTelegramApi.pipe(asError);
      if (Option.isNone(api)) return yield* fail("Save the API ID and hash first.");
      const phone = input.phone?.replaceAll(/[^\d+]/g, "");
      if (input.method === "phone") {
        if (phone === undefined || !/^\+?\d{5,15}$/.test(phone))
          return yield* fail("Type the phone number with its country code.");
        const now = yield* Clock.currentTimeMillis;
        const taken = takeSendCode(sentCodes, phone, now);
        if (!taken.ok)
          return yield* fail(
            `Telegram codes are limited. Try again in ${Math.ceil(taken.retryAfterMs / 60_000)} min.`,
          );
        sentCodes = taken.state;
      }
      const id = yield* store.newId.pipe(asError);
      const current: Login = {
        id,
        role: input.role,
        botThreadId: input.botThreadId,
        method: input.method,
        phone: input.method === "phone" ? phone : undefined,
        file: sessionFile(`login-${id}`),
        confirmed: Deferred.makeUnsafe<void>(),
        seq: 0,
        step: { step: "starting" },
        changed: Deferred.makeUnsafe<void>(),
        answer: undefined,
        client: undefined,
        authorized: false,
        deviceLeft: false,
        finished: false,
        fiber: undefined,
      };
      login = current;
      current.fiber = yield* runLogin(current).pipe(Effect.forkIn(scope));
      return { loginId: id };
    }),
    loginWait: Effect.fn("TelegramAccounts.loginWait")(function* (
      loginId: string,
      after: number,
      waitMs: number,
    ) {
      const current = yield* loginNamed(loginId);
      if (current.seq <= after && waitMs > 0)
        yield* Deferred.await(current.changed).pipe(
          Effect.timeoutOption(Duration.millis(Math.min(Math.max(waitMs, 0), WAIT_MAX_MS))),
        );
      return { seq: current.seq, step: current.step } satisfies TgLoginWait;
    }),
    loginCode: (loginId: string, code: string) => answer(loginId, "code", code),
    loginPassword: (loginId: string, password: string) => answer(loginId, "password", password),
    loginConfirm: Effect.fn("TelegramAccounts.loginConfirm")(function* (loginId: string) {
      const current = yield* loginNamed(loginId);
      if (current.step.step !== "confirm") return yield* fail("Nothing to confirm yet.");
      yield* Deferred.succeed(current.confirmed, undefined);
    }),
    loginCancel: Effect.fn("TelegramAccounts.loginCancel")(function* (loginId: string) {
      const current = yield* loginNamed(loginId);
      if (current.fiber !== undefined) yield* Fiber.interrupt(current.fiber);
      yield* endLogin(current, "Cancelled.");
      return { deviceLeft: current.deviceLeft };
    }),
    dialogs: Effect.fn("TelegramAccounts.dialogs")(function* (accountKey: string, people: boolean) {
      const rows = yield* dialogsOf(accountKey, false);
      const account = store.telegram().accounts[accountKey];
      return rows
        .filter((dialog) => !unbindable(dialog) && (people || dialog.kind !== "dm"))
        .map((dialog): TgVaultDialog => {
          const chat = account?.chats[String(dialog.chatId)];
          return {
            chatId: dialog.chatId,
            kind: dialog.kind,
            title: dialog.title,
            members: dialog.members,
            lastAt: dialog.lastAt === null ? null : isoOf(dialog.lastAt),
            mode: chat?.mode ?? "off",
            botThreadId: chat?.botThreadId ?? null,
            drafts:
              account !== undefined && allowedModes(account.role, dialog.capped).includes("draft"),
          };
        });
    }),
    setChat: Effect.fn("TelegramAccounts.setChat")(function* (input: {
      readonly accountKey: string;
      readonly chatId: number;
      readonly mode: TgMode;
      readonly botThreadId: ThreadId;
    }) {
      const id = String(input.chatId);
      if (input.mode === "off") {
        yield* editAccount(input.accountKey, (account) => {
          const { [id]: _gone, ...chats } = account.chats;
          return { ...account, chats };
        });
        return;
      }
      const dialog = (yield* dialogsOf(input.accountKey, false)).find(
        (row) => row.chatId === input.chatId,
      );
      if (dialog === undefined) return yield* fail("That chat is not in this account's list.");
      if (unbindable(dialog)) return yield* fail("That chat cannot be read by a bot.");
      const now = yield* Clock.currentTimeMillis;
      yield* edit((file) => {
        const account = file.accounts[input.accountKey];
        if (account === undefined) return "That account is gone.";
        if (!allowedModes(account.role, dialog.capped).includes(input.mode))
          return account.role === "observe"
            ? "A read-only account only reads."
            : "Nobody answers in this chat, so it is read only.";
        const holder = Object.entries(file.accounts).find(
          ([key, other]) => key !== input.accountKey && (other.chats[id]?.mode ?? "off") !== "off",
        );
        if (holder !== undefined)
          return `${holder[1].name} already reads this chat. Move it from there.`;
        const until = account.autopilot.until;
        if (input.mode === "auto" && (until === null || until <= now))
          return "Set when autopilot ends first.";
        return {
          ...file,
          accounts: {
            ...file.accounts,
            [input.accountKey]: {
              ...account,
              chats: {
                ...account.chats,
                [id]: {
                  kind: dialog.kind,
                  title: dialog.title,
                  mode: input.mode,
                  botThreadId: input.botThreadId,
                },
              },
            },
          },
        };
      });
    }),
    move: Effect.fn("TelegramAccounts.move")(function* (
      from: string,
      to: string,
      chatIds: ReadonlyArray<number>,
    ) {
      if (from === to) return yield* fail("Pick another account.");
      const targets = yield* dialogsOf(to, false);
      yield* edit((file) => {
        const source = file.accounts[from];
        const target = file.accounts[to];
        if (source === undefined || target === undefined) return "That account is gone.";
        const sourceChats = { ...source.chats };
        const targetChats = { ...target.chats };
        for (const chatId of chatIds) {
          const id = String(chatId);
          const chat = sourceChats[id];
          if (chat === undefined || chat.mode === "off")
            return `${source.name} does not read that chat.`;
          if (chat.botThreadId !== target.botThreadId)
            return "Chats move only between accounts of the same bot.";
          const dialog = targets.find((row) => row.chatId === chatId);
          if (dialog === undefined || unbindable(dialog))
            return `${chat.title} is not in ${target.name}'s chats.`;
          delete sourceChats[id];
          targetChats[id] = {
            kind: dialog.kind,
            title: dialog.title,
            mode: "read",
            botThreadId: chat.botThreadId,
          };
        }
        return {
          ...file,
          accounts: {
            ...file.accounts,
            [from]: { ...source, chats: sourceChats },
            [to]: { ...target, chats: targetChats },
          },
        };
      });
    }),
    history: Effect.fn("TelegramAccounts.history")(function* (input: {
      readonly accountKey: string;
      readonly chatId: number;
      readonly limit: number;
      readonly before?: number | undefined;
      readonly minId?: number | undefined;
    }) {
      const key = input.accountKey;
      const account = yield* readable(key);
      const chat = account.chats[String(input.chatId)];
      if (chat === undefined || chat.mode === "off")
        return yield* fail("That chat is not read by a bot.");
      const now = yield* Clock.currentTimeMillis;
      const refused = (ms: number): TgHistoryPage => ({
        messages: [],
        retryAfter: Math.max(1, Math.ceil(ms / 1000)),
      });
      if (account.floodUntil !== null && account.floodUntil > now)
        return refused(account.floodUntil - now);
      const minute = takeMinute(minutes.get(key) ?? [], now, HISTORY_PER_MINUTE);
      if (!minute.ok) return refused(minute.retryAfterMs);
      const day = takeDay(account.day, now, HISTORY_PER_DAY);
      if (!day.ok) return refused(day.retryAfterMs);
      const client = clients.get(key);
      if (client === undefined) return yield* fail("This account is still connecting.");
      minutes.set(key, minute.state);
      yield* editAccount(key, (current) => ({ ...current, day: day.state }));
      const query = {
        limit: Math.min(Math.max(input.limit, 1), HISTORY_PAGE_MAX),
        before: input.before,
        minId: input.minId,
      };
      const page = call(() => client.history(input.chatId, query));
      // A bound chat missing from the peer cache: one dialogs refresh, then one retry.
      const result = yield* page.pipe(
        Effect.catchIf(
          (fault) => fault.kind === "peer_missing",
          () =>
            dialogsOf(key, true).pipe(
              Effect.mapError((error) => tgFault("failed", error.message)),
              Effect.andThen(page),
            ),
        ),
        Effect.result,
      );
      if (result._tag === "Success") {
        const owners = store.telegram().owners;
        return {
          messages: result.success.map((message) => messageRow(message, owners, sentBy(key))),
          retryAfter: null,
        } satisfies TgHistoryPage;
      }
      if (result.failure.kind === "flood") {
        const seconds = yield* floodWait(key, result.failure);
        return { messages: [], retryAfter: seconds } satisfies TgHistoryPage;
      }
      return yield* faultError(key, result.failure);
    }),
    /**
     * A reply from a `desk` account to the message `replyTo`, which must be someone else's and
     * recent. It marks the chat read, shows typing, waits `delayMs` (1.5 to 15 s), checks again and
     * sends; a group reply quotes the message. A `key` that already went out returns its message.
     */
    send: Effect.fn("TelegramAccounts.send")(function* (input: {
      readonly accountKey: string;
      readonly chatId: number;
      readonly replyTo: number;
      readonly text: string;
      readonly actor: TgActor;
      readonly delayMs: number;
      readonly key: string;
    }) {
      const key = input.accountKey;
      const id = String(input.chatId);
      let lock = sendLocks.get(key);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        sendLocks.set(key, lock);
      }
      // Autopilot and its holding reply only in an Auto chat while autopilot runs.
      const allows = (account: TelegramAccount, mode: TgMode | undefined, now: number) =>
        input.actor === "user"
          ? mode === "draft" || mode === "auto"
          : mode === "auto" && autopilotOn(account.autopilot, now);
      const later = (ms: number): TgSendResult => ({
        messageId: null,
        retryAfter: Math.max(1, Math.ceil(ms / 1000)),
        peerFlood: false,
        outcome: null,
      });
      const stopped = (outcome: "answered" | "unconfirmed" | "delivered"): TgSendResult => ({
        messageId: null,
        retryAfter: null,
        peerFlood: false,
        outcome,
      });
      // Message ids only grow within a chat: the owner's newer message answered everything before
      // it, while a desk reply answered only the message it replied to.
      const answered = (account: TelegramAccount) =>
        (account.answeredId[id] ?? 0) > input.replyTo ||
        (account.sent[id] ?? []).some((entry) => entry.to === input.replyTo);
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const account = yield* readable(key);
          if (account.role !== "desk") return yield* fail("A read-only account never sends.");
          // A retried key answers with the send it made, even if the chat moved since.
          const done = account.sent[id]?.find((entry) => entry.key === input.key);
          if (done !== undefined)
            return {
              messageId: done.id,
              retryAfter: null,
              peerFlood: false,
              outcome: null,
            } satisfies TgSendResult;
          const now = yield* Clock.currentTimeMillis;
          const chat = account.chats[id];
          if (chat === undefined || !allows(account, chat.mode, now))
            return yield* fail(
              input.actor === "user"
                ? "This chat is not in Draft mode on this account."
                : "This chat is not on autopilot.",
            );
          if (chat.kind === "channel") return yield* fail("Nobody answers in a channel.");
          if (answered(account)) return stopped("answered");
          const refusal = sendTextRefusal(input.text, input.actor);
          if (refusal !== undefined) return yield* fail(refusal);
          if (input.actor === "hold") {
            if (account.autopilot.holding === "" || input.text !== account.autopilot.holding)
              return yield* fail("That is not the holding reply.");
            if (now - (account.autopilot.heldAt[id] ?? -HOLD_EVERY_MS) < HOLD_EVERY_MS)
              return yield* fail("The holding reply already went out in this chat today.");
          }
          if (account.sendBlockedUntil !== null && account.sendBlockedUntil > now)
            return { ...later(account.sendBlockedUntil - now), peerFlood: true };
          if (account.floodUntil !== null && account.floodUntil > now)
            return later(account.floodUntil - now);
          const taken = takeSend({
            day: account.sendDay,
            lastAt: lastSendAt.get(key) ?? null,
            chatLastAt: chatSendAt.get(`${key}:${id}`) ?? null,
            chatId: input.chatId,
            kind: chat.kind,
            actor: input.actor,
            now,
          });
          if (!taken.ok)
            return taken.gap === true
              ? { ...later(taken.retryAfterMs), brief: true }
              : later(taken.retryAfterMs);
          const ownerAt = account.ownerAt[id] ?? null;
          if (input.actor !== "user" && ownerAt !== null && now - ownerAt < OWNER_QUIET_MS)
            return yield* fail("The owner wrote in this chat less than 2 hours ago.");
          const client = clients.get(key);
          // Right after a start the client may still be connecting; a failed connect retries each minute.
          if (client === undefined) return { ...later(RECONNECT_WAIT_MS), brief: true };
          const target = yield* call(() => client.message(input.chatId, input.replyTo)).pipe(
            Effect.catch((fault) => faultError(key, fault)),
          );
          if (target === null) return yield* fail("That message is gone.");
          if (target.outgoing || store.telegram().owners.includes(target.senderId))
            return yield* fail("That message is not from someone else.");
          if (now - target.at > REPLY_AGE_MS[input.actor])
            return yield* fail("That message is too old to answer.");
          yield* call(() => client.markRead(input.chatId, input.replyTo)).pipe(
            Effect.ignore({ log: true }),
          );
          yield* call(() => client.typing(input.chatId)).pipe(Effect.ignore({ log: true }));
          yield* Effect.sleep(Duration.millis(sendDelay(input.delayMs)));
          // The chat may have moved, changed mode or heard from the owner during the delay.
          const after = store.telegram().accounts[key];
          if (
            after === undefined ||
            after.status !== "connected" ||
            after.paused ||
            !allows(after, after.chats[id]?.mode, yield* Clock.currentTimeMillis)
          )
            return yield* fail("This chat moved or changed mode.");
          if (answered(after)) return stopped("answered");
          const flight = `${key}:${id}`;
          const record = Effect.fn("TelegramAccounts.recordSend")(function* (messageId: number) {
            const sentAt = yield* Clock.currentTimeMillis;
            lastSendAt.set(key, sentAt);
            chatSendAt.set(flight, sentAt);
            // The holding reply answers nothing: her own reply to the parent still goes out.
            const hold = input.actor === "hold";
            yield* editAccount(key, (current) => ({
              ...current,
              sendDay: taken.state,
              sent: {
                ...current.sent,
                [id]: [
                  ...(current.sent[id] ?? []),
                  { id: messageId, key: input.key, to: hold ? null : input.replyTo },
                ].slice(-SENT_IDS_KEPT),
              },
              autopilot: hold
                ? {
                    ...current.autopilot,
                    heldAt: { ...current.autopilot.heldAt, [id]: sentAt },
                  }
                : current.autopilot,
            }));
            return {
              messageId,
              retryAfter: null,
              peerFlood: false,
              outcome: null,
            } satisfies TgSendResult;
          });
          inFlight.set(flight, input.text);
          let unconfirmed = false;
          return yield* Effect.gen(function* () {
            const sent = yield* call(() =>
              client.sendText(
                input.chatId,
                input.text,
                chat.kind === "group" ? input.replyTo : null,
                input.key,
              ),
            ).pipe(Effect.result);
            if (sent._tag === "Success") return yield* record(sent.success);
            const fault = sent.failure;
            if (fault.kind === "peer_flood") {
              const at = yield* Clock.currentTimeMillis;
              yield* editAccount(key, (current) => ({
                ...current,
                sendBlockedUntil: at + PEER_FLOOD_MS,
              }));
              return { ...later(PEER_FLOOD_MS), peerFlood: true } satisfies TgSendResult;
            }
            // A flood or slow-mode wait: the caller decides, nothing here retries.
            if (fault.kind === "flood") return later(fault.seconds * 1000);
            // The send's random id comes from its key: an earlier attempt landed, maybe with
            // other words. Take it from the chat; nothing sends a second message.
            if (fault.kind === "duplicate") {
              const recent = yield* call(() => client.history(input.chatId, { limit: 20 })).pipe(
                Effect.orElseSucceed(() => []),
              );
              const outgoing = recent
                .filter((message) => message.outgoing && message.messageId > input.replyTo)
                .toSorted((a, b) => b.messageId - a.messageId);
              const same = outgoing.find((message) => message.text.trim() === input.text.trim());
              if (same !== undefined) return yield* record(same.messageId);
              const landed = outgoing[0];
              if (landed === undefined)
                return { ...stopped("delivered"), delivered: null } satisfies TgSendResult;
              return {
                ...(yield* record(landed.messageId)),
                outcome: "delivered",
                delivered: landed.text,
              } satisfies TgSendResult;
            }
            if (fault.kind === "failed") {
              // It may have landed: its update still reads as desk, and a retry reuses the id.
              unconfirmed = true;
              return stopped("unconfirmed");
            }
            return yield* faultError(key, fault);
          }).pipe(Effect.ensuring(Effect.sync(() => unconfirmed || inFlight.delete(flight))));
        }),
      );
    }),
    /** Events after `after`, held until a later call passes their seq; a new `stream` means a lost buffer. */
    wait: Effect.fn("TelegramAccounts.wait")(function* (
      from: string | null,
      after: number,
      waitMs: number,
    ) {
      const pending = () =>
        buffer
          .filter((held) => from !== stream || held.event.seq > after)
          .map((held) => held.event);
      if (pending().length === 0 && waitMs > 0)
        yield* Deferred.await(wake).pipe(
          Effect.timeoutOption(Duration.millis(Math.min(Math.max(waitMs, 0), WAIT_MAX_MS))),
        );
      const events = pending();
      return {
        stream,
        next: events.at(-1)?.seq ?? seq,
        events,
      } satisfies TgWaitResult;
    }),
    /** A changed end must lie within 60 days; ending it gives the Auto chats back to Draft. */
    setAutopilot: Effect.fn("TelegramAccounts.setAutopilot")(function* (input: {
      readonly accountKey: string;
      readonly until: number | null;
      readonly paused: boolean;
      readonly holding: string;
      readonly fallbackMinutes: number;
    }) {
      const now = yield* Clock.currentTimeMillis;
      const holding = input.holding.trim();
      const refusal = holding === "" ? undefined : sendTextRefusal(holding, "hold");
      if (refusal !== undefined) return yield* fail(refusal);
      if (holding.length > 500) return yield* fail("A holding reply is at most 500 characters.");
      if (input.fallbackMinutes < 30 || input.fallbackMinutes > 1_440)
        return yield* fail("The holding reply waits between 30 minutes and a day.");
      yield* edit((file) => {
        const account = file.accounts[input.accountKey];
        if (account === undefined) return "That account is gone.";
        if (account.role !== "desk") return "A read-only account never sends.";
        if (
          input.until !== null &&
          input.until !== account.autopilot.until &&
          (input.until <= now || input.until > now + AUTOPILOT_MAX_MS)
        )
          return "Autopilot ends between now and 60 days from now.";
        return {
          ...file,
          accounts: {
            ...file.accounts,
            [input.accountKey]: {
              ...account,
              chats: input.until === null ? draftChats(account.chats) : account.chats,
              autopilot: {
                ...account.autopilot,
                until: input.until,
                paused: input.paused,
                holding,
                fallbackMinutes: input.fallbackMinutes,
              },
            },
          },
        };
      });
    }),
    pause: Effect.fn("TelegramAccounts.pause")(function* (accountKey: string, paused: boolean) {
      yield* editAccount(accountKey, (account) => ({ ...account, paused }));
      if (paused) return yield* closeClient(accountKey);
      if (store.telegram().accounts[accountKey]?.status !== "connected") return;
      yield* pushConnected(accountKey);
      yield* startClient(accountKey);
    }),
    disconnect: Effect.fn("TelegramAccounts.disconnect")(function* (accountKey: string) {
      const ended = yield* endSession(sessionFile(accountKey), clients.get(accountKey));
      yield* closeClient(accountKey);
      yield* removeSession(sessionFile(accountKey));
      dialogCache.delete(accountKey);
      yield* edit((file) => {
        const { [accountKey]: _gone, ...accounts } = file.accounts;
        return { ...file, accounts };
      });
      return { deviceLeft: !ended };
    }),
  };
});
export type TelegramAccounts = Effect.Success<ReturnType<typeof make>>;
