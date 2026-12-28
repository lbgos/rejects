import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Memory from "../bots/BotMemoryStore.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as Records from "../bots/Records.ts";
import { RunCards } from "../bots/RunCards.ts";
import { makeTestRuns } from "../bots/RunCards.testkit.ts";
import { ConnectionStore } from "../connections/ConnectionStore.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as DeskTools from "./DeskTools.ts";
import { type NewReply, Replies } from "./Replies.ts";
import { type ChatRow, type StoredMessage, TelegramDeskStore } from "./TelegramDeskStore.ts";

const BOT = ThreadId.make("kindergarten");
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:desk"),
  requestNamespace: "provider:desk",
  thread: {
    threadId: BOT,
    providerSessionId: "provider:desk",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
};
const chat = (chatId: number, mode: ChatRow["mode"]): ChatRow => ({
  botThreadId: BOT,
  chatId,
  accountKey: "b",
  kind: chatId < 0 ? "group" : "dm",
  title: `chat ${chatId}`,
  mode,
  lastMessageId: 0,
  backfillBefore: null,
  backfillDone: 1,
  reconcile: 0,
  syncedAt: null,
});
const said = (
  messageId: number,
  from: StoredMessage["from"],
  text: string,
  replyTo: number | null = null,
): StoredMessage => ({
  messageId,
  at: `2026-12-03T09:0${messageId}:00.000Z`,
  from,
  senderName: from === "them" ? "Оксана" : "Олена",
  text,
  media: null,
  replyTo,
  mentioned: false,
});
const history: Record<number, ReadonlyArray<StoredMessage>> = {
  [-100]: [said(1, "them", "До котрої забрати?")],
  [-200]: [said(1, "them", "До котрої забрати?")],
  [3003]: [said(1, "them", "До котрої забрати?"), said(2, "owner", "До 18:00")],
  // The desk answered the first question after a follow-up came in; the follow-up is still open.
  [-400]: [
    said(1, "them", "До котрої забрати?"),
    said(2, "them", "А в п'ятницю?"),
    said(3, "desk", "До 18:00", 1),
  ],
};

it.effect(
  "tg_draft opens a card only in a bound Draft chat, from her and her group's notes, for an unanswered message",
  () =>
    Effect.gen(function* () {
      const cards: Array<NewReply> = [];
      const runs = makeTestRuns();
      runs.world.start(BOT, "r1");
      const [tools, cardsOfRuns] = yield* Effect.all([DeskTools.DeskTools, RunCards]).pipe(
        Effect.provide(
          DeskTools.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(BotStore.BotStore)({
                  owner: () => Effect.succeed({ threadId: BOT, sharedMemory: "staff" } as never),
                }),
                Layer.mock(ConnectionStore)({ desk: () => Effect.succeed(true) }),
                Layer.mock(TelegramDeskStore)({
                  chats: Effect.succeed([
                    chat(-100, "draft"),
                    chat(-200, "read"),
                    chat(3003, "draft"),
                    chat(-400, "draft"),
                  ]),
                  recent: (row) => Effect.succeed(history[row.chatId] ?? []),
                }),
                Layer.mock(Records.Records)({}),
                Layer.mock(Replies)({
                  create: (reply) =>
                    Effect.sync(() => cards.push(reply)).pipe(
                      Effect.as({ id: `r${cards.length}` } as never),
                    ),
                }),
                Layer.mock(Memory.BotMemoryStore)({
                  notes: (scope) =>
                    Effect.succeed([
                      {
                        id: scope,
                        text:
                          scope === BOT
                            ? "Садок працює до 18:00"
                            : "Оплата: https://pay.example/staff",
                        status: "fresh",
                        source: { by: "user", at: "2026-11-01T00:00:00.000Z" },
                      },
                    ]),
                }),
              ),
            ),
            Layer.provideMerge(runs.layer),
          ),
        ),
      );
      const draft = (chatId: number, text: string) =>
        tools.draft(scope, { chatId, text }).pipe(
          Effect.as("card"),
          Effect.catch((error) => Effect.succeed(error.message)),
        );
      assert.match(yield* draft(-300, "До 18:00"), /not bound to you/);
      assert.match(yield* draft(-200, "До 18:00"), /not in Draft mode/);
      assert.match(yield* draft(-100, "Оплата тут: https://pay.example/x"), /a link/);
      assert.match(yield* draft(3003, "До 18:00"), /already answered/);
      assert.strictEqual(yield* draft(-100, "Добрий день! До 18:00."), "card");
      assert.strictEqual(yield* draft(-400, "Добрий день! До 18:00."), "card");
      assert.strictEqual(yield* draft(-100, "Оплата тут: https://pay.example/staff"), "card");
      assert.deepStrictEqual(
        cards.map((card) => [card.chatId, card.accountKey, card.replyTo, card.draft]),
        [
          [-100, "b", 1, "Добрий день! До 18:00."],
          [-400, "b", 2, "Добрий день! До 18:00."],
          [-100, "b", 1, "Оплата тут: https://pay.example/staff"],
        ],
      );
      assert.deepStrictEqual(cards[0]?.openedBy, { threadId: BOT, runId: RunId.make("r1") });
      runs.world.stop("r1");
      assert.match(yield* draft(-100, "До 18:00"), /stopped this run/);
      // A stop while the call still saves its card.
      let settled = 0;
      yield* cardsOfRuns.attach({
        cards: Effect.sync(() => {
          settled += 1;
          return [];
        }),
        withdraw: () => Effect.void,
      });
      runs.world.start(BOT, "r2");
      yield* draft(-100, "До 18:00");
      assert.strictEqual(settled, 1);
    }),
);
