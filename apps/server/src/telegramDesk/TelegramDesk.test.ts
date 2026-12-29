import { assert, describe, it } from "@effect/vitest";
import { type TgAccount, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { type CardHandler, Telegram } from "../telegram/Telegram.ts";
import { ConnectionStore, parseConnectionsFile } from "../connections/ConnectionStore.ts";
import * as Vault from "../connections/VaultClient.ts";
import Migration093 from "../persistence/Migrations/093_TelegramDesk.ts";
import Migration094 from "../persistence/Migrations/094_TelegramLearn.ts";
import Migration095 from "../persistence/Migrations/095_TelegramReplies.ts";
import Migration098 from "../persistence/Migrations/098_TelegramReplyOpenedBy.ts";
import Migration099 from "../persistence/Migrations/099_TelegramReplyDoubt.ts";
import { makeTestRuns } from "../bots/RunCards.testkit.ts";
import type {
  TgEvent,
  TgHistoryPage,
  TgMessageRow,
  TgVaultChat,
  TgWaitResult,
} from "../vault/telegram/wire.ts";
import * as Replies from "./Replies.ts";
import * as Desk from "./TelegramDesk.ts";
import * as Store from "./TelegramDeskStore.ts";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const DAY = 86_400_000;
const BOT = ThreadId.make("kindergarten");
const OTHER_BOT = ThreadId.make("homelab");
const PARENTS = -1_001_234_567_890;
const NEWS = -1_009_876_543_210;
const OKSANA = 3003;

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const account = (key: string, name: string): TgAccount => ({
  key,
  role: key === "a" ? "observe" : "desk",
  userId: key === "a" ? 1001 : 2002,
  name,
  username: null,
  phoneTail: null,
  status: "connected",
  error: null,
  paused: false,
  connectedAt: iso(NOW),
  botThreadId: BOT,
  autopilot: null,
});

const bound = (chatId: number, extra: Partial<TgVaultChat> = {}): TgVaultChat => ({
  accountKey: "a",
  chatId,
  kind: chatId === OKSANA ? "dm" : chatId === NEWS ? "channel" : "group",
  title: `chat ${chatId}`,
  mode: "read",
  botThreadId: BOT,
  ...extra,
});

const row = (chatId: number, messageId: number, at = NOW - MINUTE): TgMessageRow => ({
  chatId,
  messageId,
  at: iso(at),
  from: "them",
  senderId: OKSANA,
  senderName: "Оксана",
  text: `message ${messageId}`,
  media: null,
  replyTo: null,
  mentioned: false,
  edited: false,
  forwarded: false,
});

const live = (seq: number, chatId: number, messageId: number, accountKey = "a"): TgEvent => ({
  type: "message",
  seq,
  accountKey,
  ...row(chatId, messageId),
});

/** The vault as the server sees it: bindings, queued `/tg/wait` answers and a history source. */
const makeVault = () => {
  const vault = {
    accounts: [account("a", "Anna"), account("b", "Sadok")],
    chats: [] as Array<TgVaultChat>,
    waits: [] as Array<TgWaitResult>,
    last: { stream: "s1", next: 0 },
    history: (_body: Record<string, unknown>): TgHistoryPage => ({
      messages: [],
      retryAfter: null,
    }),
    requests: [] as Array<{ readonly path: string; readonly body: Record<string, unknown> }>,
    /** What the desk wrote to connections.json as the bots it seals. */
    connections: parseConnectionsFile(""),
  };
  const answer = (path: string, body: Record<string, unknown>): unknown => {
    switch (path) {
      case "/tg/state":
        return {
          apiSetAt: iso(NOW),
          accounts: vault.accounts,
          chats: vault.chats,
        };
      case "/tg/wait": {
        const next = vault.waits.shift() ?? { ...vault.last, events: [] };
        vault.last = { stream: next.stream, next: next.next };
        return next;
      }
      case "/tg/history":
        return vault.history(body);
      case "/tg/move": {
        const ids = body.chatIds as ReadonlyArray<number>;
        vault.chats = vault.chats.map((chat) =>
          ids.includes(chat.chatId) ? { ...chat, accountKey: String(body.to) } : chat,
        );
        return {};
      }
      default:
        return {};
    }
  };
  const call = <S extends Schema.Top>(path: string, body: object, success: S) =>
    Effect.suspend(() => {
      const fields = body as Record<string, unknown>;
      vault.requests.push({ path, body: fields });
      return Schema.decodeUnknownEffect(success)(answer(path, fields)).pipe(
        Effect.mapError(
          () => new Vault.VaultCallError({ message: "unexpected answer", unavailable: false }),
        ),
      );
    });
  const connections = Layer.mock(ConnectionStore)({
    read: Effect.sync(() => vault.connections),
    mutate: (change) =>
      Effect.sync(() => {
        vault.connections = change(vault.connections);
        return vault.connections;
      }),
  });
  return {
    vault,
    layer: Layer.merge(
      Layer.succeed(Vault.VaultClient, Vault.VaultClient.of({ call })),
      connections,
    ),
  };
};

/** A desk over the test's database; a second one on the same database is a server restart. */
const makeDesk = (vaultLayer: Layer.Layer<Vault.VaultClient | ConnectionStore>) =>
  Desk.make.pipe(
    Effect.provide(
      Replies.layer.pipe(Layer.provide(makeTestRuns().layer), Layer.provideMerge(vaultLayer)),
    ),
  );

const setup = (vaultLayer: Layer.Layer<Vault.VaultClient | ConnectionStore>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* Migration093;
    yield* Migration094;
    yield* Migration095;
    yield* Migration098;
    yield* Migration099;
    return yield* makeDesk(vaultLayer);
  });

const messages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly bot: string;
    readonly chat: number;
    readonly id: number;
    readonly account: string;
    readonly deleted: number;
  }>`
    SELECT bot_thread_id AS bot, chat_id AS chat, message_id AS id, account_key AS account, deleted
    FROM tg_messages ORDER BY bot_thread_id, chat_id, message_id
  `;
});

const chatRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<Store.ChatRow>`
    SELECT bot_thread_id AS "botThreadId", chat_id AS "chatId", account_key AS "accountKey",
      kind, title, mode, last_message_id AS "lastMessageId", backfill_before AS "backfillBefore",
      backfill_done AS "backfillDone", reconcile, synced_at AS "syncedAt"
    FROM tg_chats ORDER BY bot_thread_id, chat_id
  `;
});
const chatRow = (botThreadId: string, chatId: number) =>
  chatRows.pipe(
    Effect.map((rows) => rows.find((r) => r.botThreadId === botThreadId && r.chatId === chatId)),
  );

const historyRequests = (requests: ReturnType<typeof makeVault>["vault"]["requests"]) =>
  requests.filter((request) => request.path === "/tg/history").map((request) => request.body);

/** A fresh in-memory database for each test. */
const database = Store.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);
const test = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, Store.TelegramDeskStore | SqlClient.SqlClient>,
) => it.effect(name, () => body().pipe(Effect.provide(database)));

describe("TelegramDesk pump", () => {
  test("stores bound chats with the cursor; the next wait starts there and a replay changes nothing", () =>
    Effect.gen(function* () {
      const { vault, layer: vaultLayer } = makeVault();
      vault.chats = [bound(PARENTS)];
      const batch: TgWaitResult = {
        stream: "s1",
        next: 2,
        events: [live(1, PARENTS, 10), live(2, 555, 11)],
      };
      vault.waits.push(batch, batch);
      const desk = yield* setup(vaultLayer);
      yield* desk.pumpOnce;
      assert.deepStrictEqual(
        (yield* messages).map((m) => [m.chat, m.id]),
        [[PARENTS, 10]],
      );
      assert.strictEqual((yield* chatRow(BOT, PARENTS))?.lastMessageId, 10);
      yield* desk.pumpOnce;
      const waits = vault.requests.filter((request) => request.path === "/tg/wait");
      assert.deepStrictEqual(
        waits.map((request) => [request.body.stream, request.body.after]),
        [
          [null, 0],
          ["s1", 2],
        ],
      );
      assert.strictEqual((yield* messages).length, 1);
      assert.strictEqual((yield* chatRow(BOT, PARENTS))?.reconcile, 0);
    }));

  test("a new stream reconciles each bound chat from its cursor through minId", () =>
    Effect.gen(function* () {
      const { vault, layer: vaultLayer } = makeVault();
      vault.chats = [bound(PARENTS)];
      vault.waits.push(
        { stream: "s1", next: 1, events: [live(1, PARENTS, 10)] },
        { stream: "s2", next: 0, events: [] },
      );
      const desk = yield* setup(vaultLayer);
      yield* desk.pumpOnce;
      yield* desk.pumpOnce;
      assert.strictEqual((yield* chatRow(BOT, PARENTS))?.reconcile, 1);
      vault.history = (body) => ({
        messages: body.minId === 10 ? [row(PARENTS, 11), row(PARENTS, 12)] : [],
        retryAfter: null,
      });
      yield* desk.tick;
      yield* desk.tick;
      assert.deepStrictEqual(
        historyRequests(vault.requests).map((body) => body.minId),
        [10, 12],
      );
      const chat = yield* chatRow(BOT, PARENTS);
      assert.strictEqual(chat?.lastMessageId, 12);
      assert.strictEqual(chat?.reconcile, 0);
      assert.deepStrictEqual(
        (yield* messages).map((m) => m.id),
        [10, 11, 12],
      );
    }));

  test("an account back from a pause or a new login reconciles its own chats", () =>
    Effect.gen(function* () {
      const { vault, layer: vaultLayer } = makeVault();
      vault.chats = [bound(PARENTS), bound(NEWS, { accountKey: "b" })];
      vault.waits.push(
        { stream: "s1", next: 2, events: [live(1, PARENTS, 10), live(2, NEWS, 20, "b")] },
        {
          stream: "s1",
          next: 3,
          events: [{ type: "account", seq: 3, accountKey: "a", status: "connected", error: null }],
        },
      );
      const desk = yield* setup(vaultLayer);
      yield* desk.pumpOnce;
      yield* desk.pumpOnce;
      assert.deepStrictEqual(
        (yield* chatRows).map((chat) => [chat.chatId, chat.reconcile]),
        [
          [NEWS, 0],
          [PARENTS, 1],
        ],
      );
    }));

  test("a delete without a chat id finds the message by account and id", () =>
    Effect.gen(function* () {
      const { vault, layer: vaultLayer } = makeVault();
      vault.chats = [bound(OKSANA), bound(NEWS)];
      vault.waits.push(
        { stream: "s1", next: 2, events: [live(1, OKSANA, 10), live(2, NEWS, 10)] },
        {
          stream: "s1",
          next: 3,
          events: [{ type: "deleted", seq: 3, accountKey: "a", chatId: null, messageIds: [10] }],
        },
      );
      const desk = yield* setup(vaultLayer);
      yield* desk.pumpOnce;
      yield* desk.pumpOnce;
      assert.deepStrictEqual(
        (yield* messages).map((m) => [m.chat, m.deleted]),
        [
          [NEWS, 0],
          [OKSANA, 1],
        ],
      );
    }));
});

describe("TelegramDesk backfill", () => {
  test("pages back to 90 days for a group and resumes from its cursor after a restart", () =>
    Effect.gen(function* () {
      const { vault, layer: vaultLayer } = makeVault();
      vault.chats = [bound(PARENTS)];
      vault.history = (body) => ({
        messages:
          body.before === undefined
            ? [row(PARENTS, 300, NOW - DAY), row(PARENTS, 299, NOW - 2 * DAY)]
            : [row(PARENTS, 298, NOW - 89 * DAY), row(PARENTS, 297, NOW - 91 * DAY)],
        retryAfter: null,
      });
      const first = yield* setup(vaultLayer);
      yield* first.state;
      yield* first.tick;
      assert.strictEqual((yield* chatRow(BOT, PARENTS))?.backfillBefore, "299");
      const restarted = yield* makeDesk(vaultLayer);
      yield* restarted.tick;
      yield* restarted.tick;
      assert.deepStrictEqual(
        historyRequests(vault.requests).map((body) => body.before),
        [undefined, 299],
      );
      assert.strictEqual((yield* chatRow(BOT, PARENTS))?.backfillDone, 1);
      assert.deepStrictEqual(
        (yield* messages).map((m) => m.id),
        [298, 299, 300],
      );
    }));

  test("stops a channel at 300 posts and waits out a retryAfter", () =>
    Effect.gen(function* () {
      const { vault, layer: vaultLayer } = makeVault();
      vault.chats = [bound(NEWS)];
      let pages = 0;
      vault.history = (body) => {
        pages += 1;
        if (pages === 2) return { messages: [], retryAfter: 30 };
        const top = body.before === undefined ? 1_000 : Number(body.before) - 1;
        return {
          messages: Array.from({ length: 100 }, (_, i) => row(NEWS, top - i, NOW - (top - i))),
          retryAfter: null,
        };
      };
      const desk = yield* setup(vaultLayer);
      yield* desk.state;
      yield* desk.tick;
      yield* desk.tick;
      yield* desk.tick;
      assert.strictEqual(pages, 2);
      yield* TestClock.adjust("30 seconds");
      for (let i = 0; i < 4; i += 1) yield* desk.tick;
      assert.strictEqual(pages, 4);
      assert.strictEqual((yield* messages).length, 300);
      assert.strictEqual((yield* chatRow(BOT, NEWS))?.backfillDone, 1);
    }));
});

describe("TelegramDesk accounts", () => {
  test("a paused or errored account's chats wait, unread, until it reads again", () =>
    Effect.gen(function* () {
      const { vault, layer: vaultLayer } = makeVault();
      vault.chats = [bound(PARENTS)];
      vault.history = () => ({ messages: [row(PARENTS, 11)], retryAfter: null });
      const desk = yield* setup(vaultLayer);
      yield* desk.state;
      const anna = account("a", "Anna");
      vault.accounts[0] = { ...anna, status: "error", error: "Telegram ended this session." };
      yield* desk.tick;
      vault.accounts[0] = { ...anna, paused: true };
      yield* TestClock.adjust("1 minute");
      yield* desk.tick;
      assert.deepStrictEqual(historyRequests(vault.requests), []);
      vault.accounts[0] = anna;
      yield* TestClock.adjust("1 minute");
      yield* desk.tick;
      assert.strictEqual(historyRequests(vault.requests).length, 1);
    }));

  test("a vault that answers a disconnect without deviceLeft still decodes", () =>
    Effect.gen(function* () {
      const { layer: vaultLayer } = makeVault();
      const desk = yield* setup(vaultLayer);
      assert.deepStrictEqual(yield* desk.disconnect("a"), { deviceLeft: false });
    }));
});

describe("TelegramDesk bindings", () => {
  test("a move keeps the rows and restarts the cursor for a private chat only", () =>
    Effect.gen(function* () {
      const { vault, layer: vaultLayer } = makeVault();
      vault.chats = [bound(OKSANA), bound(PARENTS)];
      vault.waits.push(
        { stream: "s1", next: 2, events: [live(1, OKSANA, 40), live(2, PARENTS, 50)] },
        {
          stream: "s1",
          next: 3,
          events: [{ type: "message", seq: 3, accountKey: "a", ...row(OKSANA, 41), from: "owner" }],
        },
      );
      const desk = yield* setup(vaultLayer);
      yield* desk.pumpOnce;
      // Open cards close when the owner answers herself, and when their chats move.
      const sql = yield* SqlClient.SqlClient;
      for (const chatId of [OKSANA, PARENTS])
        yield* sql`
          INSERT INTO bot_replies (id, bot_thread_id, account_key, chat_id, chat_title, chat_kind,
            reply_to, excerpt, draft, topic, why, status, nonce, created_at, window_ends_at)
          VALUES (${`r${chatId}`}, ${BOT}, 'a', ${chatId}, 't', 'group', 40, '', 'Так', '', '',
            'pending', 'n', ${iso(NOW)}, ${iso(NOW + DAY)})
        `;
      const cards = sql<{ readonly status: string }>`
        SELECT status FROM bot_replies ORDER BY chat_id
      `.pipe(Effect.map((rows) => rows.map((card) => card.status)));
      yield* desk.pumpOnce;
      assert.deepStrictEqual(yield* cards, ["pending", "superseded"]);
      // A bot bound to a chat is sealed through connections.json from the first sync on.
      assert.deepStrictEqual(vault.connections.desk, [BOT]);
      yield* desk.move({ from: "a", to: "b", chatIds: [OKSANA, PARENTS] });
      assert.deepStrictEqual(yield* cards, ["superseded", "superseded"]);
      const dm = yield* chatRow(BOT, OKSANA);
      const group = yield* chatRow(BOT, PARENTS);
      assert.deepStrictEqual([dm?.accountKey, dm?.lastMessageId, dm?.backfillDone], ["b", 0, 0]);
      assert.deepStrictEqual([group?.accountKey, group?.lastMessageId], ["b", 50]);
      // B's backfill of the private chat stops at what A already stored.
      vault.history = (body) => ({
        messages:
          body.chatId === OKSANA
            ? [row(OKSANA, 3, NOW - MINUTE / 2), row(OKSANA, 2, NOW - 2 * MINUTE)]
            : [],
        retryAfter: null,
      });
      yield* desk.tick;
      yield* desk.tick;
      assert.deepStrictEqual(
        (yield* messages).map((m) => [m.chat, m.id, m.account]),
        [
          [PARENTS, 50, "a"],
          [OKSANA, 3, "b"],
          [OKSANA, 40, "a"],
          [OKSANA, 41, "a"],
        ],
      );
      assert.strictEqual((yield* chatRow(BOT, OKSANA))?.backfillDone, 1);
    }));

  test("a chat rebound to another bot stores its own copy and the old bot keeps its rows", () =>
    Effect.gen(function* () {
      const { vault, layer: vaultLayer } = makeVault();
      vault.chats = [bound(PARENTS)];
      vault.waits.push({ stream: "s1", next: 1, events: [live(1, PARENTS, 10)] });
      const desk = yield* setup(vaultLayer);
      yield* desk.pumpOnce;
      vault.chats = [bound(PARENTS, { botThreadId: OTHER_BOT })];
      yield* desk.setChat({
        accountKey: "a",
        chatId: PARENTS,
        mode: "read",
        botThreadId: OTHER_BOT,
      });
      vault.history = () => ({
        messages: [row(PARENTS, 11), row(PARENTS, 10)],
        retryAfter: null,
      });
      yield* desk.tick;
      assert.strictEqual((yield* chatRow(BOT, PARENTS))?.mode, "off");
      assert.deepStrictEqual(
        (yield* messages).map((m) => [m.bot, m.id]),
        [
          [OTHER_BOT, 10],
          [OTHER_BOT, 11],
          [BOT, 10],
        ],
      );
      assert.strictEqual((yield* chatRow(OTHER_BOT, PARENTS))?.lastMessageId, 11);
      const state = yield* desk.state;
      assert.deepStrictEqual(
        state.chats.map((chat) => [chat.botThreadId, chat.stored]),
        [[OTHER_BOT, 2]],
      );
    }));
});

describe("TelegramDesk autopilot cards", () => {
  const LATER = NOW + 6 * 60 * MINUTE;
  const pilot = { until: iso(LATER), paused: false, holding: "Thanks", fallbackMinutes: 60 };
  const off = { ...pilot, until: null };
  const typed = { until: iso(LATER + DAY), holding: "Thanks", fallbackMinutes: 60 };
  it.effect.each<{
    readonly when: string;
    readonly stored: TgAccount["autopilot"];
    readonly sent: Omit<Parameters<Desk.TelegramDesk["Service"]["autopilot"]>[0], "accountKey">;
    readonly ends: { readonly until: number | null; readonly paused: boolean } | "ended";
  }>([
    {
      when: "Pause while it runs",
      stored: pilot,
      sent: { paused: true },
      ends: { until: LATER, paused: true },
    },
    {
      when: "Resume while it is paused",
      stored: { ...pilot, paused: true },
      sent: { paused: false },
      ends: { until: LATER, paused: false },
    },
    {
      when: "Resume after it was ended elsewhere",
      stored: off,
      sent: { paused: false },
      ends: "ended",
    },
    {
      when: "Resume after its time ran out",
      stored: { ...pilot, until: iso(NOW - MINUTE), paused: true },
      sent: { paused: false },
      ends: "ended",
    },
    {
      when: "an older screen's Pause after it was ended elsewhere",
      stored: off,
      sent: { ...typed, paused: true },
      ends: "ended",
    },
    {
      when: "a new one",
      stored: off,
      sent: { ...typed, paused: false },
      ends: { until: LATER + DAY, paused: false },
    },
    {
      when: "an older screen's new one after a paused one ran out",
      stored: { ...pilot, until: iso(NOW - MINUTE), paused: true },
      sent: { ...typed, paused: true },
      ends: { until: LATER + DAY, paused: true },
    },
    {
      when: "End now",
      stored: { ...pilot, paused: true },
      sent: { ...typed, until: null, paused: false },
      ends: { until: null, paused: false },
    },
  ])("autopilot: $when", ({ stored, sent, ends }) =>
    Effect.gen(function* () {
      const { vault, layer } = makeVault();
      vault.accounts = [{ ...account("b", "Desk"), autopilot: stored }];
      const desk = yield* setup(layer);
      const pressed = yield* Effect.result(desk.autopilot({ accountKey: "b", ...sent }));
      assert.strictEqual(
        pressed._tag === "Failure" ? pressed.failure.message : null,
        ends === "ended" ? "Autopilot has already ended. Open the screen again." : null,
      );
      assert.deepStrictEqual(
        vault.requests.filter(({ path }) => path === "/tg/autopilot").map(({ body }) => body),
        ends === "ended"
          ? []
          : [{ accountKey: "b", holding: "Thanks", fallbackMinutes: 60, ...ends }],
      );
    }).pipe(Effect.provide(database)),
  );

  it.effect("autopilot: Resume and an End now from another device do not cross", () =>
    Effect.gen(function* () {
      const { vault, layer } = makeVault();
      vault.accounts = [{ ...account("b", "Desk"), autopilot: { ...pilot, paused: true } }];
      const resumeRead = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      let holds = false;
      // The vault keeps what it is told, and its answer to Resume's read is slow.
      const slow = Layer.effect(
        Vault.VaultClient,
        Effect.map(Vault.VaultClient, (inner) =>
          Vault.VaultClient.of({
            call: (path, body, success, options) =>
              Effect.gen(function* () {
                const held = holds && path === "/tg/state";
                if (held) holds = false;
                const result = yield* inner.call(path, body, success, options);
                if (path === "/tg/autopilot") {
                  const { until, paused } = body as { until: number | null; paused: boolean };
                  vault.accounts = vault.accounts.map((one) => ({
                    ...one,
                    autopilot: { ...pilot, paused, until: until === null ? null : iso(until) },
                  }));
                }
                if (held) {
                  yield* Deferred.succeed(resumeRead, undefined);
                  yield* Deferred.await(answer);
                }
                return result;
              }),
          }),
        ),
      ).pipe(Layer.provideMerge(layer));
      const desk = yield* setup(slow);
      holds = true;
      const resume = yield* Effect.forkChild(desk.autopilot({ accountKey: "b", paused: false }));
      yield* Deferred.await(resumeRead);
      const end = yield* Effect.forkChild(
        desk.autopilot({ accountKey: "b", ...typed, until: null, paused: false }),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(answer, undefined);
      yield* Fiber.join(resume);
      yield* Fiber.join(end);
      assert.isNull(vault.accounts[0]?.autopilot?.until);
    }).pipe(Effect.provide(database)),
  );

  it.effect("the digest's Pause autopilot button pauses that account's autopilot", () =>
    Effect.gen(function* () {
      const handlers: Array<CardHandler> = [];
      const paused: Array<readonly [string, boolean]> = [];
      let ended = false;
      yield* Layer.build(Desk.autopilotCards).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(Telegram)({
              onCards: (handler) => Effect.sync(() => void handlers.push(handler)),
            }),
            Layer.mock(Desk.TelegramDesk)({
              state: Effect.succeed({ available: true, apiSetAt: null, accounts: [], chats: [] }),
              autopilot: ({ accountKey, until, paused: pause }) =>
                ended
                  ? Effect.fail(new Desk.TelegramDeskError({ message: Desk.AUTOPILOT_ENDED }))
                  : Effect.sync(() => {
                      assert.isUndefined(until);
                      paused.push([accountKey, pause]);
                    }),
            }),
          ),
        ),
        Effect.scoped,
      );
      const tap = handlers.find((handler) => "ap:desk1".startsWith(handler.prefix))?.tap;
      assert.strictEqual(yield* tap!("ap:desk1"), "Autopilot paused. Replies wait for you.");
      assert.deepStrictEqual(paused, [["desk1", true]]);
      ended = true;
      assert.strictEqual(yield* tap!("ap:desk1"), "Autopilot has already ended.");
    }),
  );
});
