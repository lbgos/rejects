// @effect-diagnostics nodeBuiltinImport:off - the fake session keeps its user in the file the vault moves.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type TgLoginStep, type TgRole, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as VaultStore from "../VaultStore.ts";
import type {
  TgClient,
  TgClientFactory,
  TgDialogInfo,
  TgHistoryQuery,
  TgMessage,
  TgUpdate,
  TgUser,
} from "./client.ts";
import { faultOf, SERVICE_CHAT_ID, type TgFault, tgFault } from "./limits.ts";
import * as TelegramAccounts from "./TelegramAccounts.ts";

const BOT = ThreadId.make("kindergarten");
const OTHER_BOT = ThreadId.make("homelab");
const MOM: TgUser = { id: 1001, name: "Olena", username: "olena", phone: "380501234512" };
const DESK: TgUser = { id: 2002, name: "Sadok", username: null, phone: "380679999934" };
const PARENTS = -1_001_234_567_890;
const NEWS = -1_009_876_543_210;
const OKSANA = 3003;

const dialog = (chatId: number, kind: TgDialogInfo["kind"], extra: Partial<TgDialogInfo> = {}) =>
  ({
    chatId,
    kind,
    title: `chat ${chatId}`,
    members: kind === "dm" ? null : 30,
    lastAt: 1_800_000_000_000,
    capped: false,
    bot: false,
    self: false,
    ...extra,
  }) satisfies TgDialogInfo;

const DIALOGS: ReadonlyArray<TgDialogInfo> = [
  dialog(PARENTS, "group"),
  dialog(NEWS, "channel", { capped: true }),
  dialog(OKSANA, "dm"),
  dialog(SERVICE_CHAT_ID, "dm"),
  dialog(4004, "dm", { bot: true }),
  dialog(MOM.id, "dm", { self: true }),
];

const message = (chatId: number, messageId: number, extra: Partial<TgMessage> = {}): TgMessage => ({
  chatId,
  messageId,
  at: 1_800_000_000_000 + messageId,
  outgoing: false,
  senderId: OKSANA,
  senderName: "Оксана",
  text: `message ${messageId}`,
  media: null,
  replyTo: null,
  mentioned: false,
  edited: false,
  forwarded: false,
  ...extra,
});

/** Telegram as the fake sees it: who logs in next, and each logged-in user's live client. */
const makeWorld = () => {
  let scanned: (() => void) | undefined;
  const listeners = new Map<number, (resolve: () => void) => void>();
  const listening = new Map<number, Promise<void>>();
  const live = new Map<number, FakeClient>();
  const world = {
    next: MOM,
    password: null as string | null,
    code: "12345",
    /** Telegram takes the next sign-in, but its answer never arrives. */
    loseSignIn: false,
    sentCodes: 0,
    loggedOut: [] as Array<number>,
    logOutFaults: [] as Array<TgFault>,
    closed: 0,
    dialogCalls: 0,
    dialogFaults: [] as Array<TgFault>,
    historyCalls: 0,
    historyFaults: [] as Array<TgFault>,
    history: (_chatId: number, _query: TgHistoryQuery): ReadonlyArray<TgMessage> => [],
    messages: new Map<string, TgMessage>(),
    reads: [] as Array<readonly [number, number]>,
    typed: [] as Array<number>,
    sendCalls: 0,
    sendFaults: [] as Array<TgFault>,
    /** Each listen takes the next fault, the way a reconnect fails while Telegram is out of reach. */
    listenFaults: [] as Array<TgFault>,
    sends: [] as Array<{ chatId: number; text: string; replyTo: number | null }>,
    /** The sent message's own update arrives before sendText resolves. */
    echo: false,
    /** The next send lands in the chat, but its answer is lost on the way back. */
    loseAnswer: false,
    randomIds: new Map<string, number>(),
    scan: () => scanned?.(),
    listened: (userId: number) => {
      const existing = listening.get(userId);
      if (existing) return existing;
      const promise = new Promise<void>((resolve) => listeners.set(userId, () => resolve()));
      listening.set(userId, promise);
      return promise;
    },
    emit: (userId: number, update: TgUpdate) => live.get(userId)?.onUpdate?.(update),
    fault: (userId: number, fault: TgFault) => live.get(userId)?.onFault?.(fault),
  };

  class FakeClient implements TgClient {
    user: TgUser | null = null;
    onUpdate: ((update: TgUpdate) => void) | undefined;
    onFault: ((fault: TgFault) => void) | undefined;
    readonly file: string;
    constructor(file: string) {
      this.file = file;
    }
    signedIn(user: TgUser) {
      this.user = user;
      NodeFS.writeFileSync(this.file, JSON.stringify(user));
      return user;
    }
    signInQr: TgClient["signInQr"] = async (input) => {
      const scan = new Promise<void>((resolve, reject) => {
        scanned = resolve;
        input.signal.addEventListener("abort", () => reject(tgFault("failed", "aborted")));
      });
      // The waiting step reader resumes inside onUrl, so the scan is armed first.
      input.onUrl("tg://login?token=first", 1_800_000_030_000);
      await scan;
      while (world.password !== null && (await input.password()) !== world.password)
        input.onWrongPassword();
      return this.signedIn(world.next);
    };
    sendCode: TgClient["sendCode"] = async () => {
      world.sentCodes += 1;
      return { hash: "hash", via: "app", length: 5 };
    };
    signIn: TgClient["signIn"] = async ({ code }) => {
      if (code !== world.code) throw tgFault("code_invalid", "That code did not work.");
      if (world.password !== null) throw tgFault("password_needed", "This account has a password.");
      const user = this.signedIn(world.next);
      if (world.loseSignIn) throw tgFault("failed", "The connection dropped.");
      return user;
    };
    checkPassword: TgClient["checkPassword"] = async (password) => {
      if (password !== world.password)
        throw tgFault("password_invalid", "That password did not work.");
      return this.signedIn(world.next);
    };
    /** A client opened only to log out has not read its file yet. */
    logOut: TgClient["logOut"] = async () => {
      const fault = world.logOutFaults.shift();
      if (fault) throw fault;
      const text = NodeFS.existsSync(this.file) ? NodeFS.readFileSync(this.file, "utf8") : "";
      const user = this.user ?? (text.length > 0 ? (JSON.parse(text) as TgUser) : null);
      if (user) world.loggedOut.push(user.id);
    };
    dialogs: TgClient["dialogs"] = async () => {
      world.dialogCalls += 1;
      const fault = world.dialogFaults.shift();
      if (fault) throw fault;
      return DIALOGS;
    };
    history: TgClient["history"] = async (chatId, query) => {
      world.historyCalls += 1;
      const fault = world.historyFaults.shift();
      if (fault) throw fault;
      return world.history(chatId, query);
    };
    message: TgClient["message"] = async (chatId, messageId) =>
      world.messages.get(`${chatId}:${messageId}`) ?? null;
    markRead: TgClient["markRead"] = async (chatId, maxId) => {
      world.reads.push([chatId, maxId]);
    };
    typing: TgClient["typing"] = async (chatId) => {
      world.typed.push(chatId);
    };
    sendText: TgClient["sendText"] = async (chatId, text, replyTo, randomId) => {
      world.sendCalls += 1;
      const fault = world.sendFaults.shift();
      if (fault) throw fault;
      // Telegram keeps each random id once: a resend of a landed message is refused.
      if (world.randomIds.has(randomId)) throw faultOf("RANDOM_ID_DUPLICATE", undefined);
      world.sends.push({ chatId, text, replyTo });
      const id = 9000 + world.sends.length;
      world.randomIds.set(randomId, id);
      if (world.loseAnswer) {
        world.loseAnswer = false;
        throw tgFault("failed", "Connection reset.");
      }
      if (world.echo && this.user)
        this.onUpdate?.({
          type: "message",
          message: message(chatId, id, { outgoing: true, senderId: this.user.id, text }),
        });
      return id;
    };
    listen: TgClient["listen"] = async (onUpdate, onFault) => {
      const fault = world.listenFaults.shift();
      if (fault !== undefined) throw fault;
      const text = NodeFS.readFileSync(this.file, "utf8");
      if (text.length === 0) throw tgFault("revoked", "Telegram ended this session.");
      const user = JSON.parse(text) as TgUser;
      this.user = user;
      this.onUpdate = onUpdate;
      this.onFault = onFault;
      live.set(user.id, this);
      void world.listened(user.id);
      listeners.get(user.id)?.(() => undefined);
      return user;
    };
    close: TgClient["close"] = async () => {
      world.closed += 1;
      if (this.user && live.get(this.user.id) === this) live.delete(this.user.id);
    };
  }

  const factory: TgClientFactory = async (options) => new FakeClient(options.sessionFile);
  return { world, factory };
};

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "tg-accounts-" });
  const store = yield* VaultStore.make(path.join(dir, "state"));
  const { world, factory } = makeWorld();
  const tg = yield* TelegramAccounts.make({
    store,
    loadFactory: async () => factory,
    appVersion: "test",
  });
  yield* tg.setApi(12345, "0123456789abcdef0123456789abcdef");
  return { tg, world, store, fs, path, factory };
});
type Setup = Effect.Success<typeof setup>;

/** Follows a login's steps the way the sheet does: each call waits for a newer step. */
const follow = (tg: Setup["tg"], loginId: string) => {
  let after = 0;
  return (name: TgLoginStep["step"]) =>
    Effect.gen(function* () {
      for (let i = 0; i < 20; i += 1) {
        const { seq, step } = yield* tg.loginWait(loginId, after, 25_000);
        after = seq;
        if (step.step === name) return step;
        if (step.step === "failed") return assert.fail(`login failed: ${step.message}`);
      }
      return assert.fail(`no ${name} step`);
    });
};

const connect = ({ tg, world }: Setup, user: TgUser, role: TgRole, botThreadId: ThreadId = BOT) =>
  Effect.gen(function* () {
    world.next = user;
    const { loginId } = yield* tg.loginStart({ role, botThreadId, method: "qr" });
    const until = follow(tg, loginId);
    yield* until("qr");
    world.scan();
    yield* until("confirm");
    yield* tg.loginConfirm(loginId);
    const done = yield* until("done");
    yield* Effect.promise(() => world.listened(user.id));
    return done.step === "done" ? done.accountKey : assert.fail("not done");
  });

const failure = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

const layer = Layer.merge(NodeServices.layer, NodeCrypto.layer);

it.layer(layer)("TelegramAccounts login", (it) => {
  it.effect("QR, a wrong then right password, then Confirm makes an owner account", () =>
    Effect.gen(function* () {
      const env = yield* setup;
      const { tg, world, store } = env;
      world.password = "secret";
      const { loginId } = yield* tg.loginStart({ role: "observe", botThreadId: BOT, method: "qr" });
      const until = follow(tg, loginId);
      const qr = yield* until("qr");
      assert.strictEqual(qr.step === "qr" && qr.url, "tg://login?token=first");
      world.scan();
      yield* until("password");
      yield* tg.loginPassword(loginId, "wrong");
      const retry = yield* until("password");
      assert.deepStrictEqual(retry, { step: "password", wrong: true });
      yield* tg.loginPassword(loginId, "secret");
      const confirm = yield* until("confirm");
      assert.deepStrictEqual(confirm, {
        step: "confirm",
        name: "Olena",
        username: "olena",
        phoneTail: "12",
      });
      // Before Confirm the vault holds no account and listens to nothing.
      assert.deepStrictEqual((yield* tg.state).accounts, []);
      yield* tg.loginConfirm(loginId);
      yield* until("done");
      yield* Effect.promise(() => world.listened(MOM.id));
      const [account] = (yield* tg.state).accounts;
      assert.strictEqual(account?.role, "observe");
      assert.strictEqual(account?.status, "connected");
      assert.deepStrictEqual(store.telegram().owners, [MOM.id]);
    }),
  );

  it.effect("Cancel logs the session out and deletes its file; one login at a time", () =>
    Effect.gen(function* () {
      const { tg, world, store, fs } = yield* setup;
      world.password = "secret";
      const { loginId } = yield* tg.loginStart({
        role: "desk",
        botThreadId: BOT,
        method: "phone",
        phone: "+380 50 123 45 12",
      });
      const until = follow(tg, loginId);
      yield* until("code");
      assert.strictEqual(
        yield* failure(tg.loginStart({ role: "desk", botThreadId: BOT, method: "qr" })),
        "Another login is in progress. Cancel it first.",
      );
      yield* tg.loginCode(loginId, "12345");
      yield* until("password");
      yield* tg.loginPassword(loginId, "secret");
      yield* until("confirm");
      const files = yield* fs.readDirectory(store.telegramDir);
      assert.strictEqual(files.filter((name) => name.startsWith("login-")).length, 1);
      assert.deepStrictEqual(yield* tg.loginCancel(loginId), { deviceLeft: false });
      assert.deepStrictEqual((yield* tg.loginWait(loginId, 0, 0)).step, {
        step: "failed",
        message: "Cancelled.",
        deviceLeft: false,
      });
      assert.deepStrictEqual(world.loggedOut, [MOM.id]);
      assert.deepStrictEqual(yield* fs.readDirectory(store.telegramDir), []);
      assert.deepStrictEqual((yield* tg.state).accounts, []);
    }),
  );

  it.effect(
    "a second login of the same user keeps its key and chats; another role is refused",
    () =>
      Effect.gen(function* () {
        const env = yield* setup;
        const { tg } = env;
        const key = yield* connect(env, MOM, "observe");
        yield* tg.setChat({ accountKey: key, chatId: PARENTS, mode: "read", botThreadId: BOT });
        // Paused, no client runs: the old session is opened only to log it out.
        yield* tg.pause(key, true);
        assert.strictEqual(yield* connect(env, MOM, "observe"), key);
        assert.deepStrictEqual(env.world.loggedOut, [MOM.id]);
        assert.deepStrictEqual(
          (yield* tg.state).chats.map((chat) => chat.chatId),
          [PARENTS],
        );
        env.world.next = MOM;
        const { loginId } = yield* tg.loginStart({ role: "desk", botThreadId: BOT, method: "qr" });
        const until = follow(tg, loginId);
        yield* until("qr");
        env.world.scan();
        assert.deepStrictEqual(yield* until("failed"), {
          step: "failed",
          message: "This Telegram account is already connected as read only.",
          deviceLeft: false,
        });
      }),
  );

  it.effect("sendCode: one per phone per 10 minutes, three a day", () =>
    Effect.gen(function* () {
      const { tg } = yield* setup;
      const start = (phone: string) =>
        tg
          .loginStart({ role: "desk", botThreadId: BOT, method: "phone", phone })
          .pipe(Effect.tap(({ loginId }) => tg.loginCancel(loginId)));
      yield* start("+380501111111");
      assert.match(yield* failure(start("+380501111111")), /Telegram codes are limited/);
      yield* TestClock.adjust("10 minutes");
      yield* start("+380501111111");
      yield* start("+380502222222");
      assert.match(yield* failure(start("+380503333333")), /Telegram codes are limited/);
    }),
  );

  it.effect("a sign-in Telegram took but whose answer was lost is still logged out", () =>
    Effect.gen(function* () {
      const { tg, world, store, fs } = yield* setup;
      world.loseSignIn = true;
      const { loginId } = yield* tg.loginStart({
        role: "desk",
        botThreadId: BOT,
        method: "phone",
        phone: "+380501234512",
      });
      const until = follow(tg, loginId);
      yield* until("code");
      yield* tg.loginCode(loginId, "12345");
      assert.deepStrictEqual(yield* until("failed"), {
        step: "failed",
        message: "The connection dropped.",
        deviceLeft: false,
      });
      assert.deepStrictEqual(world.loggedOut, [MOM.id]);
      assert.deepStrictEqual(yield* fs.readDirectory(store.telegramDir), []);
    }),
  );

  it.effect("a login past five minutes logs its session out and deletes it", () =>
    Effect.gen(function* () {
      const { tg, world, store, fs } = yield* setup;
      const { loginId } = yield* tg.loginStart({ role: "desk", botThreadId: BOT, method: "qr" });
      const until = follow(tg, loginId);
      yield* until("qr");
      world.scan();
      yield* until("confirm");
      yield* TestClock.adjust("5 minutes");
      assert.deepStrictEqual(yield* until("failed"), {
        step: "failed",
        message: "The login took over five minutes.",
        deviceLeft: false,
      });
      assert.deepStrictEqual(world.loggedOut, [MOM.id]);
      assert.deepStrictEqual(yield* fs.readDirectory(store.telegramDir), []);
    }),
  );

  it.effect("start logs out and deletes a login a crash left behind", () =>
    Effect.gen(function* () {
      const { tg, world, store, fs, path } = yield* setup;
      const left = path.join(store.telegramDir, "login-crashed.db");
      yield* fs.writeFileString(left, JSON.stringify(MOM));
      yield* fs.writeFileString(`${left}-wal`, "");
      yield* tg.start;
      assert.deepStrictEqual(world.loggedOut, [MOM.id]);
      assert.deepStrictEqual(yield* fs.readDirectory(store.telegramDir), []);
    }),
  );
});

it.layer(layer)("TelegramAccounts pause and disconnect", (it) => {
  it.effect("Resume reports the account back; Disconnect logs out a paused account too", () =>
    Effect.gen(function* () {
      const env = yield* setup;
      const { tg, world, store, fs } = env;
      const mom = yield* connect(env, MOM, "observe");
      const desk = yield* connect(env, DESK, "desk");
      yield* tg.setChat({ accountKey: mom, chatId: PARENTS, mode: "read", botThreadId: BOT });
      const { stream, next } = yield* tg.wait(null, 0, 0);
      yield* tg.pause(mom, true);
      assert.strictEqual(
        yield* failure(tg.history({ accountKey: mom, chatId: PARENTS, limit: 100 })),
        "This account is paused.",
      );
      yield* tg.pause(mom, false);
      // Nothing was buffered while paused, so the server reads the gap from history.
      assert.deepStrictEqual((yield* tg.wait(stream, next, 0)).events, [
        { type: "account", seq: next + 1, accountKey: mom, status: "connected", error: null },
      ]);
      yield* tg.pause(mom, true);
      assert.deepStrictEqual(yield* tg.disconnect(mom), { deviceLeft: false });
      assert.deepStrictEqual(world.loggedOut, [MOM.id]);
      world.logOutFaults.push(tgFault("failed", "Telegram did not answer."));
      assert.deepStrictEqual(yield* tg.disconnect(desk), { deviceLeft: true });
      assert.deepStrictEqual(yield* fs.readDirectory(store.telegramDir), []);
      assert.deepStrictEqual((yield* tg.state).accounts, []);
    }),
  );
});

it.layer(layer)("TelegramAccounts chats", (it) => {
  it.effect("only bound chats reach the buffer, and the same `after` replays them", () =>
    Effect.gen(function* () {
      const env = yield* setup;
      const { tg, world } = env;
      const key = yield* connect(env, MOM, "observe");
      yield* tg.setChat({ accountKey: key, chatId: PARENTS, mode: "read", botThreadId: BOT });
      const { stream, next } = yield* tg.wait(null, 0, 0);
      const waiting = yield* tg.wait(stream, next, 25_000).pipe(Effect.forkChild);
      world.emit(MOM.id, { type: "message", message: message(OKSANA, 1) });
      world.emit(MOM.id, { type: "message", message: message(PARENTS, 2) });
      world.emit(MOM.id, { type: "message", message: message(PARENTS, 3, { outgoing: true }) });
      const first = yield* Fiber.join(waiting);
      assert.deepStrictEqual(
        first.events.map((event) => (event.type === "message" ? event.messageId : -1)),
        first.events.length === 1 ? [2] : [2, 3],
      );
      // The owner's message stamps the chat before it is buffered, so it may come in a later wait.
      const rest =
        first.events.length === 2 ? [] : (yield* tg.wait(stream, first.next, 25_000)).events;
      const all = [...first.events, ...rest];
      assert.deepStrictEqual(
        all.map((event) => event.type === "message" && [event.messageId, event.from]),
        [
          [2, "them"],
          [3, "owner"],
        ],
      );
      const replay = yield* tg.wait(stream, next, 25_000);
      assert.deepStrictEqual(replay.events, all);
      assert.deepStrictEqual((yield* tg.wait(stream, replay.next, 0)).events, []);
    }),
  );

  it.effect("Telegram's code chat, bots and Saved Messages are never listed or bound", () =>
    Effect.gen(function* () {
      const env = yield* setup;
      const { tg } = env;
      const key = yield* connect(env, MOM, "desk");
      const people = yield* tg.dialogs(key, true);
      assert.deepStrictEqual(
        people.map((row) => row.chatId),
        [PARENTS, NEWS, OKSANA],
      );
      assert.deepStrictEqual(
        (yield* tg.dialogs(key, false)).map((row) => row.chatId),
        [PARENTS, NEWS],
      );
      for (const chatId of [SERVICE_CHAT_ID, 4004, MOM.id])
        assert.strictEqual(
          yield* failure(tg.setChat({ accountKey: key, chatId, mode: "read", botThreadId: BOT })),
          "That chat cannot be read by a bot.",
        );
      assert.strictEqual(
        yield* failure(
          tg.setChat({ accountKey: key, chatId: NEWS, mode: "draft", botThreadId: BOT }),
        ),
        "Nobody answers in this chat, so it is read only.",
      );
      yield* tg.setChat({ accountKey: key, chatId: PARENTS, mode: "draft", botThreadId: BOT });
    }),
  );

  it.effect(
    "a read-only account reads; a chat one account reads is refused on another; move is one write",
    () =>
      Effect.gen(function* () {
        const env = yield* setup;
        const { tg, store } = env;
        const mom = yield* connect(env, MOM, "observe");
        const desk = yield* connect(env, DESK, "desk");
        assert.strictEqual(
          yield* failure(
            tg.setChat({ accountKey: mom, chatId: PARENTS, mode: "draft", botThreadId: BOT }),
          ),
          "A read-only account only reads.",
        );
        yield* tg.setChat({ accountKey: mom, chatId: PARENTS, mode: "read", botThreadId: BOT });
        yield* tg.setChat({ accountKey: mom, chatId: OKSANA, mode: "read", botThreadId: BOT });
        assert.strictEqual(
          yield* failure(
            tg.setChat({ accountKey: desk, chatId: PARENTS, mode: "read", botThreadId: BOT }),
          ),
          "Olena already reads this chat. Move it from there.",
        );
        yield* tg.move(mom, desk, [PARENTS, OKSANA]);
        const accounts = store.telegram().accounts;
        assert.deepStrictEqual(accounts[mom]?.chats, {});
        assert.deepStrictEqual(Object.keys(accounts[desk]?.chats ?? {}).toSorted(), [
          String(PARENTS),
          String(OKSANA),
        ]);
        assert.strictEqual(accounts[desk]?.chats[String(PARENTS)]?.mode, "read");
      }),
  );

  it.effect("the chat list is cached for a minute and read at most every 30 s", () =>
    Effect.gen(function* () {
      const env = yield* setup;
      const { tg, world } = env;
      const key = yield* connect(env, MOM, "desk");
      world.dialogFaults.push(tgFault("failed", "Telegram did not answer."));
      assert.strictEqual(yield* failure(tg.dialogs(key, false)), "Telegram did not answer.");
      assert.strictEqual(
        yield* failure(tg.dialogs(key, false)),
        "Telegram's chat list was just read. Try again in half a minute.",
      );
      yield* TestClock.adjust("30 seconds");
      yield* tg.dialogs(key, false);
      yield* TestClock.adjust("59 seconds");
      yield* tg.dialogs(key, true);
      assert.strictEqual(world.dialogCalls, 2);
      yield* TestClock.adjust("1 second");
      yield* tg.dialogs(key, false);
      assert.strictEqual(world.dialogCalls, 3);
    }),
  );

  it.effect("a move refuses a chat bound to another bot and changes nothing", () =>
    Effect.gen(function* () {
      const env = yield* setup;
      const { tg, store } = env;
      const mom = yield* connect(env, MOM, "observe");
      const desk = yield* connect(env, DESK, "desk", OTHER_BOT);
      yield* tg.setChat({ accountKey: mom, chatId: PARENTS, mode: "read", botThreadId: BOT });
      const before = store.telegram();
      assert.strictEqual(
        yield* failure(tg.move(mom, desk, [PARENTS])),
        "Chats move only between accounts of the same bot.",
      );
      assert.deepStrictEqual(store.telegram(), before);
    }),
  );
});

it.layer(layer)("TelegramAccounts history", (it) => {
  it.effect("refuses an unbound chat and holds 20 pages a minute", () =>
    Effect.gen(function* () {
      const env = yield* setup;
      const { tg, world } = env;
      const key = yield* connect(env, MOM, "observe");
      assert.strictEqual(
        yield* failure(tg.history({ accountKey: key, chatId: PARENTS, limit: 100 })),
        "That chat is not read by a bot.",
      );
      yield* tg.setChat({ accountKey: key, chatId: PARENTS, mode: "read", botThreadId: BOT });
      world.history = (chatId) => [message(chatId, 7, { senderId: MOM.id })];
      for (let page = 0; page < 20; page += 1) {
        const result = yield* tg.history({ accountKey: key, chatId: PARENTS, limit: 100 });
        assert.strictEqual(result.retryAfter, null);
        assert.strictEqual(result.messages[0]?.from, "owner");
      }
      const held = yield* tg.history({ accountKey: key, chatId: PARENTS, limit: 100 });
      assert.deepStrictEqual(held, { messages: [], retryAfter: 60 });
      assert.strictEqual(world.historyCalls, 20);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(
        (yield* tg.history({ accountKey: key, chatId: PARENTS, limit: 100 })).retryAfter,
        null,
      );
    }),
  );

  it.effect(
    "a flood wait returns retryAfter and keeps the account's reads off until it passes",
    () =>
      Effect.gen(function* () {
        const env = yield* setup;
        const { tg, world } = env;
        const key = yield* connect(env, MOM, "observe");
        yield* tg.setChat({ accountKey: key, chatId: PARENTS, mode: "read", botThreadId: BOT });
        world.historyFaults.push(tgFault("flood", "Telegram asked to slow down.", 30));
        const read = tg.history({ accountKey: key, chatId: PARENTS, limit: 100 });
        assert.strictEqual((yield* read).retryAfter, 30);
        yield* TestClock.adjust("20 seconds");
        assert.strictEqual((yield* read).retryAfter, 10);
        assert.strictEqual(world.historyCalls, 1);
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual((yield* read).retryAfter, null);
        assert.strictEqual(world.historyCalls, 2);
      }),
  );

  it.effect("a revoked session marks the account, stops its client and tells the server", () =>
    Effect.gen(function* () {
      const env = yield* setup;
      const { tg, world } = env;
      const key = yield* connect(env, MOM, "observe");
      const { stream, next } = yield* tg.wait(null, 0, 0);
      const closed = world.closed;
      world.fault(MOM.id, tgFault("revoked", "Telegram ended this session."));
      const { events } = yield* tg.wait(stream, next, 25_000);
      assert.deepStrictEqual(events, [
        {
          type: "account",
          seq: next + 1,
          accountKey: key,
          status: "error",
          error: "Telegram ended this session. Log in again.",
        },
      ]);
      assert.strictEqual(world.closed, closed + 1);
      assert.strictEqual((yield* tg.state).accounts[0]?.status, "error");
      assert.match(
        yield* failure(tg.history({ accountKey: key, chatId: PARENTS, limit: 100 })),
        /Log in again/,
      );
    }),
  );
});

/** A desk account with the parents' group and Oksana's private chat in Draft, an hour after their messages. */
const deskSetup = Effect.gen(function* () {
  const env = yield* setup;
  const { tg, world } = env;
  const mom = yield* connect(env, MOM, "observe");
  const desk = yield* connect(env, DESK, "desk");
  yield* tg.setChat({ accountKey: desk, chatId: PARENTS, mode: "draft", botThreadId: BOT });
  yield* tg.setChat({ accountKey: desk, chatId: OKSANA, mode: "draft", botThreadId: BOT });
  const at = 1_800_000_000_000;
  for (const row of [
    message(PARENTS, 10),
    message(OKSANA, 11, { chatId: OKSANA }),
    message(PARENTS, 12, { outgoing: true, senderId: DESK.id }),
    message(PARENTS, 13, { senderId: MOM.id }),
    message(PARENTS, 14, { at: at - 48 * 3_600_000 }),
  ])
    world.messages.set(`${row.chatId}:${row.messageId}`, row);
  yield* TestClock.setTime(at + 3_600_000);
  return { ...env, mom, desk };
});

const START = 1_800_000_000_000 + 3_600_000;
const DAY_MS = 86_400_000;
const AUTOPILOT = {
  until: null,
  paused: false,
  holding: "Дякуємо! Відповімо трохи згодом.",
  fallbackMinutes: 180,
};

/** A send runs through its typing delay on the test clock. */
const sendThrough = (
  tg: Setup["tg"],
  input: Omit<Parameters<Setup["tg"]["send"]>[0], "actor" | "delayMs"> & {
    readonly actor?: "user" | "auto" | "hold";
  },
) =>
  Effect.gen(function* () {
    const fiber = yield* tg
      .send({ actor: "user", delayMs: 2_000, ...input })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    return yield* Fiber.join(fiber);
  });

it.layer(layer)("TelegramAccounts send", (it) => {
  it.effect("only a desk account sends, in a Draft chat, to someone else's recent message", () =>
    Effect.gen(function* () {
      const env = yield* deskSetup;
      const { tg, world, mom, desk } = env;
      const send = (fields: Partial<Parameters<Setup["tg"]["send"]>[0]>) =>
        failure(
          sendThrough(tg, {
            accountKey: desk,
            chatId: PARENTS,
            replyTo: 10,
            text: "Так",
            key: "k",
            ...fields,
          }),
        );
      assert.strictEqual(yield* send({ accountKey: mom }), "A read-only account never sends.");
      yield* tg.setChat({ accountKey: desk, chatId: OKSANA, mode: "read", botThreadId: BOT });
      assert.strictEqual(
        yield* send({ chatId: OKSANA, replyTo: 11 }),
        "This chat is not in Draft mode on this account.",
      );
      assert.strictEqual(yield* send({ actor: "auto" }), "This chat is not on autopilot.");
      assert.strictEqual(yield* send({ replyTo: 12 }), "That message is not from someone else.");
      assert.strictEqual(yield* send({ replyTo: 13 }), "That message is not from someone else.");
      assert.strictEqual(yield* send({ replyTo: 99 }), "That message is gone.");
      assert.strictEqual(yield* send({ replyTo: 14 }), "That message is too old to answer.");
      assert.strictEqual(
        yield* send({ text: "я".repeat(4_097) }),
        "A reply is at most 4096 characters.",
      );
      assert.deepStrictEqual(world.sends, []);
    }),
  );

  it.effect("a reply goes out once per key, quotes in a group, and the gaps hold", () =>
    Effect.gen(function* () {
      const { tg, world, desk } = yield* deskSetup;
      const parents = { accountKey: desk, chatId: PARENTS, replyTo: 10, text: "Так, приносьте" };
      assert.deepStrictEqual(yield* sendThrough(tg, { ...parents, key: "k1" }), {
        messageId: 9001,
        retryAfter: null,
        peerFlood: false,
        outcome: null,
      });
      assert.strictEqual((yield* sendThrough(tg, { ...parents, key: "k1" })).messageId, 9001);
      assert.deepStrictEqual(world.sends, [
        { chatId: PARENTS, text: "Так, приносьте", replyTo: 10 },
      ]);
      assert.deepStrictEqual([world.reads, world.typed], [[[PARENTS, 10]], [PARENTS]]);
      const oksana = { accountKey: desk, chatId: OKSANA, replyTo: 11, text: "Добре", key: "k2" };
      // The first attempt is 2 s after the group reply, the account gap is 5 s: a spacing wait.
      const spaced = yield* sendThrough(tg, oksana);
      assert.deepStrictEqual([spaced.retryAfter, spaced.brief], [3, true]);
      yield* TestClock.adjust("3 seconds");
      assert.strictEqual((yield* sendThrough(tg, oksana)).messageId, 9002);
      assert.deepStrictEqual(world.sends[1], { chatId: OKSANA, text: "Добре", replyTo: null });
      yield* TestClock.adjust("5 seconds");
      // 14 s after the group's last reply, to a newer question: one per chat per 20 s.
      world.messages.set(`${PARENTS}:9100`, message(PARENTS, 9100));
      const later = { ...parents, replyTo: 9100, key: "k3" };
      assert.strictEqual((yield* sendThrough(tg, later)).retryAfter, 6);
      assert.strictEqual(world.sends.length, 2);
    }),
  );

  it.effect("PEER_FLOOD blocks sends for a day; a flood wait returns retryAfter, no retry", () =>
    Effect.gen(function* () {
      const { tg, world, desk } = yield* deskSetup;
      const reply = { accountKey: desk, chatId: PARENTS, replyTo: 10, text: "Так" };
      world.sendFaults.push(tgFault("flood", "Telegram asked to slow down.", 30));
      assert.deepStrictEqual(yield* sendThrough(tg, { ...reply, key: "k1" }), {
        messageId: null,
        retryAfter: 30,
        peerFlood: false,
        outcome: null,
      });
      assert.strictEqual(world.sendCalls, 1);
      yield* TestClock.adjust("30 seconds");
      world.sendFaults.push(tgFault("peer_flood", "Telegram limited this account's messages."));
      assert.deepStrictEqual(yield* sendThrough(tg, { ...reply, key: "k1" }), {
        messageId: null,
        retryAfter: 86_400,
        peerFlood: true,
        outcome: null,
      });
      yield* TestClock.adjust("23 hours");
      const blocked = yield* sendThrough(tg, { ...reply, key: "k2" });
      assert.deepStrictEqual([blocked.retryAfter, blocked.peerFlood], [3_600, true]);
      assert.deepStrictEqual([world.sendCalls, world.sends], [2, []]);
    }),
  );

  it.effect("the vault's own message reads as desk; the owner's keeps autopilot quiet", () =>
    Effect.gen(function* () {
      const { tg, world, desk } = yield* deskSetup;
      yield* tg.setAutopilot({ ...AUTOPILOT, accountKey: desk, until: START + DAY_MS });
      yield* tg.setChat({ accountKey: desk, chatId: OKSANA, mode: "auto", botThreadId: BOT });
      const { stream, next } = yield* tg.wait(null, 0, 0);
      world.echo = true;
      yield* sendThrough(tg, {
        accountKey: desk,
        chatId: PARENTS,
        replyTo: 10,
        text: "Так",
        key: "k1",
      });
      const sent = yield* tg.wait(stream, next, 25_000);
      // The owner answers Oksana from her phone.
      world.emit(DESK.id, {
        type: "message",
        message: message(OKSANA, 60, { outgoing: true, senderId: DESK.id, text: "Сама відповім" }),
      });
      const owner = yield* tg.wait(stream, sent.next, 25_000);
      assert.deepStrictEqual(
        [...sent.events, ...owner.events].map((event) =>
          event.type === "message" ? [event.messageId, event.from] : [],
        ),
        [
          [9001, "desk"],
          [60, "owner"],
        ],
      );
      // The restart case: the id is remembered, so history reads it as desk too.
      world.history = () => [message(PARENTS, 9001, { outgoing: true, senderId: DESK.id })];
      const page = yield* tg.history({ accountKey: desk, chatId: PARENTS, limit: 10 });
      assert.strictEqual(page.messages[0]?.from, "desk");
      yield* TestClock.adjust("25 seconds");
      // Oksana asks again after her answer: autopilot still waits.
      world.messages.set(`${OKSANA}:61`, message(OKSANA, 61, { chatId: OKSANA }));
      assert.strictEqual(
        yield* failure(
          sendThrough(tg, {
            accountKey: desk,
            chatId: OKSANA,
            replyTo: 61,
            text: "Добре",
            key: "k2",
            actor: "auto",
          }),
        ),
        "The owner wrote in this chat less than 2 hours ago.",
      );
    }),
  );

  it.effect("an owner or desk message after the parent's stops every later send to it", () =>
    Effect.gen(function* () {
      const { tg, world, desk } = yield* deskSetup;
      const { stream, next } = yield* tg.wait(null, 0, 0);
      const answered = {
        messageId: null,
        retryAfter: null,
        peerFlood: false,
        outcome: "answered" as const,
      };
      // She answered Oksana from her phone a minute before the card was approved.
      world.emit(DESK.id, {
        type: "message",
        message: message(OKSANA, 60, { outgoing: true, senderId: DESK.id, text: "До 18:00" }),
      });
      yield* tg.wait(stream, next, 25_000);
      const oksana = { accountKey: desk, chatId: OKSANA, replyTo: 11, text: "До 18:00" };
      assert.deepStrictEqual(yield* sendThrough(tg, { ...oksana, key: "k1" }), answered);
      // A desk reply answers the message it replies to, and only that one.
      world.messages.set(`${PARENTS}:15`, message(PARENTS, 15));
      const parents = { accountKey: desk, chatId: PARENTS, replyTo: 10, text: "Так" };
      assert.strictEqual((yield* sendThrough(tg, { ...parents, key: "k2" })).messageId, 9001);
      yield* TestClock.adjust("25 seconds");
      assert.deepStrictEqual(yield* sendThrough(tg, { ...parents, key: "k3" }), answered);
      const followUp = { ...parents, replyTo: 15, text: "У п'ятницю до 17:00", key: "k5" };
      assert.strictEqual((yield* sendThrough(tg, followUp)).messageId, 9002);
      // It landed, but the answer was lost and no update came: the second tap sends nothing new.
      yield* TestClock.adjust("25 seconds");
      world.messages.set(`${PARENTS}:20`, message(PARENTS, 20));
      world.loseAnswer = true;
      const unconfirmed = { ...parents, replyTo: 20, key: "k4" };
      assert.strictEqual((yield* sendThrough(tg, unconfirmed)).outcome, "unconfirmed");
      world.history = (chatId) =>
        world.sends.map((sent, index) =>
          message(chatId, 9001 + index, { outgoing: true, senderId: DESK.id, text: sent.text }),
        );
      yield* TestClock.adjust("25 seconds");
      assert.strictEqual((yield* sendThrough(tg, unconfirmed)).messageId, 9003);
      // She edits the card after an unconfirmed send that had landed: no second message, and the
      // vault says which words went out.
      yield* TestClock.adjust("25 seconds");
      world.messages.set(`${PARENTS}:21`, message(PARENTS, 21));
      world.loseAnswer = true;
      const card = { ...parents, replyTo: 21, key: "k6" };
      assert.strictEqual((yield* sendThrough(tg, card)).outcome, "unconfirmed");
      yield* TestClock.adjust("25 seconds");
      assert.deepStrictEqual(yield* sendThrough(tg, { ...card, text: "Так, до 17:00" }), {
        messageId: 9004,
        retryAfter: null,
        peerFlood: false,
        outcome: "delivered",
        delivered: "Так",
      });
      assert.deepStrictEqual(
        world.sends.map((sent) => [sent.chatId, sent.replyTo]),
        [
          [PARENTS, 10],
          [PARENTS, 15],
          [PARENTS, 20],
          [PARENTS, 21],
        ],
      );
    }),
  );

  it.effect("a mode change or an owner message during the delay stops the send", () =>
    Effect.gen(function* () {
      const { tg, world, desk } = yield* deskSetup;
      const reply = {
        accountKey: desk,
        chatId: PARENTS,
        replyTo: 10,
        text: "Так",
        actor: "user" as const,
        delayMs: 5_000,
      };
      const { stream, next } = yield* tg.wait(null, 0, 0);
      const owner = yield* tg.send({ ...reply, key: "k1" }).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      world.emit(DESK.id, {
        type: "message",
        message: message(PARENTS, 70, { outgoing: true, senderId: DESK.id, text: "Відповіла" }),
      });
      // Buffered only after the chat is stamped.
      yield* tg.wait(stream, next, 25_000);
      yield* TestClock.adjust("4 seconds");
      assert.strictEqual((yield* Fiber.join(owner)).outcome, "answered");
      yield* TestClock.adjust("20 seconds");
      world.messages.set(`${PARENTS}:80`, message(PARENTS, 80));
      const moved = yield* tg
        .send({ ...reply, replyTo: 80, key: "k2" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* tg.setChat({ accountKey: desk, chatId: PARENTS, mode: "read", botThreadId: BOT });
      yield* TestClock.adjust("4 seconds");
      assert.strictEqual((yield* Fiber.join(moved)).message, "This chat moved or changed mode.");
      assert.deepStrictEqual(world.sends, []);
    }),
  );

  it.effect(
    "autopilot sends only until its end, and Pause holds it; then its chats are Draft",
    () =>
      Effect.gen(function* () {
        const { tg, world, desk } = yield* deskSetup;
        const auto = { accountKey: desk, chatId: PARENTS, text: "Так", actor: "auto" as const };
        assert.strictEqual(
          yield* failure(
            tg.setChat({ accountKey: desk, chatId: PARENTS, mode: "auto", botThreadId: BOT }),
          ),
          "Set when autopilot ends first.",
        );
        const until = START + 10 * 60_000;
        yield* tg.setAutopilot({ ...AUTOPILOT, accountKey: desk, until });
        yield* tg.setChat({ accountKey: desk, chatId: PARENTS, mode: "auto", botThreadId: BOT });
        assert.strictEqual(
          (yield* sendThrough(tg, { ...auto, replyTo: 10, key: "k1" })).messageId,
          9001,
        );
        yield* tg.setAutopilot({ ...AUTOPILOT, accountKey: desk, until, paused: true });
        world.messages.set(`${PARENTS}:20`, message(PARENTS, 20, { at: until - 60_000 }));
        yield* TestClock.adjust("30 seconds");
        assert.strictEqual(
          yield* failure(sendThrough(tg, { ...auto, replyTo: 20, key: "k2" })),
          "This chat is not on autopilot.",
        );
        yield* tg.setAutopilot({ ...AUTOPILOT, accountKey: desk, until });
        yield* TestClock.setTime(until);
        assert.strictEqual(
          yield* failure(sendThrough(tg, { ...auto, replyTo: 20, key: "k3" })),
          "This chat is not on autopilot.",
        );
        const state = yield* tg.state;
        assert.deepStrictEqual(
          [
            state.chats.find((chat) => chat.chatId === PARENTS)?.mode,
            state.accounts.find((account) => account.key === desk)?.autopilot?.until,
          ],
          ["draft", DateTime.formatIso(DateTime.makeUnsafe(until))],
        );
        // Her own tap still sends in the chat autopilot gave back.
        assert.strictEqual(
          (yield* sendThrough(tg, { ...auto, actor: "user", replyTo: 20, key: "k4" })).messageId,
          9002,
        );
      }),
  );

  it.effect("after a restart, a send waits briefly until the account has connected again", () =>
    Effect.gen(function* () {
      const env = yield* deskSetup;
      const { world, store, factory, desk } = env;
      yield* env.tg.setAutopilot({ ...AUTOPILOT, accountKey: desk, until: START + DAY_MS });
      yield* env.tg.setChat({ accountKey: desk, chatId: PARENTS, mode: "auto", botThreadId: BOT });
      world.listenFaults.push(tgFault("failed", "Connection refused."));
      const tg = yield* TelegramAccounts.make({
        store,
        loadFactory: async () => factory,
        appVersion: "test",
      });
      yield* tg.start;
      const hold = {
        accountKey: desk,
        chatId: PARENTS,
        replyTo: 10,
        actor: "hold" as const,
        text: AUTOPILOT.holding,
        key: "h1",
      };
      const waiting = yield* sendThrough(tg, hold);
      assert.deepStrictEqual([waiting.messageId, waiting.brief], [null, true]);
      yield* TestClock.adjust("1 minute");
      yield* Effect.promise(() => world.listened(DESK.id));
      assert.strictEqual((yield* sendThrough(tg, hold)).messageId, 9001);
    }),
  );

  it.effect(
    "the holding reply goes out as she wrote it, once a day per chat, and answers nothing",
    () =>
      Effect.gen(function* () {
        const { tg, world, desk } = yield* deskSetup;
        yield* tg.setAutopilot({ ...AUTOPILOT, accountKey: desk, until: START + 2 * DAY_MS });
        yield* tg.setChat({ accountKey: desk, chatId: PARENTS, mode: "auto", botThreadId: BOT });
        // Three hours after the parent wrote: past autopilot's 2 h, inside the card's window.
        yield* TestClock.adjust("2 hours");
        const hold = { accountKey: desk, chatId: PARENTS, replyTo: 10, actor: "hold" as const };
        assert.strictEqual(
          yield* failure(sendThrough(tg, { ...hold, text: "Оплата до п'ятниці", key: "h0" })),
          "That is not the holding reply.",
        );
        assert.strictEqual(
          (yield* sendThrough(tg, { ...hold, text: AUTOPILOT.holding, key: "h1" })).messageId,
          9001,
        );
        yield* TestClock.adjust("30 seconds");
        world.messages.set(`${PARENTS}:30`, message(PARENTS, 30, { at: START + 2 * 3_600_000 }));
        assert.strictEqual(
          yield* failure(
            sendThrough(tg, { ...hold, replyTo: 30, text: AUTOPILOT.holding, key: "h2" }),
          ),
          "The holding reply already went out in this chat today.",
        );
        assert.strictEqual(
          yield* failure(sendThrough(tg, { ...hold, actor: "auto", text: "Так", key: "a1" })),
          "That message is too old to answer.",
        );
        // The holding reply answered nothing: her own reply to the parent still goes out.
        assert.strictEqual(
          (yield* sendThrough(tg, { ...hold, actor: "user", text: "Так, до 18:00", key: "u1" }))
            .messageId,
          9002,
        );
        assert.deepStrictEqual(
          world.sends.map((sent) => sent.text),
          [AUTOPILOT.holding, "Так, до 18:00"],
        );
      }),
  );
});
