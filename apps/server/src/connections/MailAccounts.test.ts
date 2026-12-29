import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type BotRecord,
  EnvironmentId,
  type MailAccount,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  CARD_WITHDRAWN,
  oauthClientMissing,
  RunId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Notifications from "../bots/BotNotifications.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as BotSwitch from "../bots/BotSwitch.ts";
import { RunCards } from "../bots/RunCards.ts";
import { makeTestRuns } from "../bots/RunCards.testkit.ts";
import * as ServerConfig from "../config.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Store from "./ConnectionStore.ts";
import * as MailAccounts from "./MailAccounts.ts";
import * as Vault from "./VaultClient.ts";

const inbox: BotRecord = {
  name: "Inbox",
  persona: "Inbox",
  dailyTokenCap: 100,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt" },
  threadId: ThreadId.make("inbox"),
  projectId: ProjectId.make("bots"),
  createdAt: "2026-11-14T00:00:00Z",
  notifiedAt: null,
  unread: false,
  lastNotification: null,
};

const main: BotRecord = { ...inbox, name: "Main", threadId: ThreadId.make("main") };

const account = (id: string, address: string): MailAccount => ({
  id,
  service: "gmail",
  botThreadId: inbox.threadId,
  address,
  connectedAt: "2026-11-14T00:00:00Z",
  lastUsedAt: null,
  error: null,
});

const scopeOf = (bot: BotRecord): McpInvocationContext.McpInvocationScope => ({
  ...scope,
  botThreadId: bot.threadId,
  thread: { ...scope.thread!, threadId: bot.threadId },
});

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("local"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "test",
  botThreadId: inbox.threadId,
  client: undefined,
  thread: {
    threadId: inbox.threadId,
    providerSessionId: "session",
    providerInstanceId: inbox.modelSelection.instanceId,
  },
};

/**
 * MailAccounts with Inbox granted Gmail and two accounts in the faked vault; calls are recorded.
 * Without an OAuth client the vault refuses connect links. A path or op in `failing` fails.
 */
const setup = (
  options: {
    readonly oauthClient?: boolean;
    readonly draft?: Readonly<Record<string, unknown>>;
    /** Runs in the vault's send, before it answers. */
    readonly sending?: Effect.Effect<void>;
    /** Runs when the vault is asked for the accounts, before it answers. */
    readonly looking?: Effect.Effect<void>;
    readonly woken?: Deferred.Deferred<string>;
  } = {},
) => {
  const runs = makeTestRuns();
  const failing = new Map<unknown, Vault.VaultCallError>();
  const ops: Array<{ op: unknown; accountId: unknown; args: unknown }> = [];
  const launched: Array<string> = [];
  const accounts = [account("a-home", "home@example.com"), account("a-work", "work@example.org")];
  const draft: Record<string, unknown> = {
    draftId: "r-1",
    messageId: "m1",
    to: "anna@example.com",
    cc: "",
    bcc: "hidden@example.net",
    subject: "Tuesday",
    text: "Hello from the draft",
    replyTo: "reply@example.com",
    attachments: ["brief.pdf"],
  };
  for (const [key, value] of Object.entries(options.draft ?? {}))
    if (value === undefined) delete draft[key];
    else draft[key] = value;
  const layer = MailAccounts.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(Store.layer, BotSwitch.layer, runs.layer)),
    Layer.provideMerge(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mail-" }),
        Layer.mock(BotStore.BotStore)({
          owner: (id) => Effect.succeed([inbox, main].find((bot) => bot.threadId === id)),
          get: (id) => Effect.succeed([inbox, main].find((bot) => bot.threadId === id)),
          mainBot: Effect.succeed(main.threadId),
          wake: () => Effect.undefined,
          startWake: () => Effect.void,
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          launch: (input) =>
            Effect.gen(function* () {
              const text = input.initialMessage?.text ?? "";
              launched.push(text);
              if (options.woken) yield* Deferred.succeed(options.woken, text);
              return { threadId: input.threadId } as never;
            }),
        }),
        Layer.mock(Notifications.BotNotifications)({
          notify: () => Effect.succeed({ delivered: 1, failed: 0, postedInChat: true }),
        }),
        Layer.mock(Threads.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(undefined as never),
          getThreadRecords: () => Effect.succeed({ messages: [], runs: [] } as never),
        }),
        Layer.mock(Vault.VaultClient)({
          call: (path, body) =>
            path === "/link" && options.oauthClient === false
              ? Effect.fail(
                  new Vault.VaultCallError({
                    message: oauthClientMissing("gmail"),
                    unavailable: false,
                  }),
                )
              : Effect.gen(function* () {
                  const fields = body as Record<string, unknown>;
                  const failure = failing.get(path) ?? failing.get(fields.op);
                  if (failure !== undefined && fields.op === undefined) return yield* failure;
                  if (path === "/state") {
                    if (options.looking) yield* options.looking;
                    return { oauthAccounts: accounts } as never;
                  }
                  if (path === "/oauth/disconnect") {
                    accounts.splice(
                      accounts.findIndex((a) => a.id === fields.accountId),
                      1,
                    );
                    return {} as never;
                  }
                  if (path !== "/oauth/op") return {} as never;
                  ops.push({ op: fields.op, accountId: fields.accountId, args: fields.args });
                  if (fields.op === "send" && options.sending) yield* options.sending;
                  if (failure !== undefined) return yield* failure;
                  return (fields.op === "draft_get" ? draft : { id: "sent" }) as never;
                }),
        }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
  const grantGmail = Effect.gen(function* () {
    const store = yield* Store.ConnectionStore;
    yield* store.mutate((file) => ({
      ...file,
      settings: {
        ...file.settings,
        gmail: { ...file.settings.gmail, bots: [inbox.threadId, main.threadId] },
      },
    }));
  });
  return { layer, ops, launched, failing, grantGmail, runs: runs.world, layerRuns: runs.layer };
};

it.effect("a send waits for the user's confirm, and a confirm sends that draft once", () => {
  const { layer, ops, launched, grantGmail } = setup();
  return Effect.gen(function* () {
    yield* grantGmail;
    const mail = yield* MailAccounts.MailAccounts;
    const answer = yield* mail.requestSend(scope, "Work@Example.org", "r-1");
    assert.notInclude(answer, "Hello from the draft");
    assert.deepEqual(
      ops.map((o) => o.op),
      ["draft_get"],
    );
    const [request] = (yield* mail.state).sends;
    assert.deepInclude(request, {
      status: "pending",
      accountId: "a-work",
      draftId: "r-1",
      messageId: "m1",
      to: "anna@example.com",
      cc: "",
      bcc: "hidden@example.net",
      text: "Hello from the draft",
      replyTo: "reply@example.com",
      attachments: ["brief.pdf"],
    });

    assert.match((yield* Effect.flip(mail.decideSend("forged", true))).message, /already answered/);
    const sent = yield* mail.decideSend(request!.id, true);
    assert.strictEqual(sent.status, "sent");
    assert.isFalse("text" in sent);
    assert.isFalse("replyTo" in sent);
    assert.isFalse("attachments" in sent);
    assert.deepEqual(ops.slice(1), [
      { op: "send", accountId: "a-work", args: { draftId: "r-1", messageId: "m1" } },
    ]);
    assert.match(launched[0] ?? "", /Sent to anna@example.com, hidden@example.net/);
    assert.notInclude(launched.join("\n"), "Hello from the draft");
    // The answered row keeps no mail text, in memory or in the stored file.
    const answered = (yield* mail.state).sends[0]!;
    assert.isUndefined(answered.text);
    assert.isUndefined(answered.replyTo);
    assert.isUndefined(answered.attachments);
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const storedText = yield* fs.readFileString(`${config.stateDir}/connections.json`);
    const stored = JSON.parse(storedText) as {
      sends: Array<Record<string, unknown>>;
    };
    const storedRow = stored.sends.find((s) => s.id === request!.id)!;
    assert.isFalse("text" in storedRow);
    assert.isFalse("replyTo" in storedRow);
    assert.isFalse("attachments" in storedRow);
    assert.notInclude(storedText, "Hello from the draft");
    // A second tap or a replayed request sends nothing more.
    assert.match(
      (yield* Effect.flip(mail.decideSend(request!.id, true))).message,
      /already answered/,
    );
    assert.lengthOf(ops, 2);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  {
    why: "the vault is gone before the send",
    at: "/state",
    unavailable: true,
    message: "The vault is not answering.",
    maybeSent: false,
  },
  {
    why: "Gmail refuses the send",
    at: "send",
    unavailable: false,
    message: "Gmail refused the token. Reconnect.",
    maybeSent: false,
  },
  {
    why: "the vault's answer to the send is lost",
    at: "send",
    unavailable: true,
    message: "The vault is not answering.",
    maybeSent: true,
  },
  {
    why: "Gmail's answer to the send is lost",
    at: "send",
    unavailable: false,
    message: "Gmail did not answer.",
    maybeSent: true,
  },
])(
  "a confirmed send is failed and its bot told when $why",
  ({ at, unavailable, message, maybeSent }) => {
    const { layer, ops, launched, failing, grantGmail } = setup();
    return Effect.gen(function* () {
      yield* grantGmail;
      const mail = yield* MailAccounts.MailAccounts;
      yield* mail.requestSend(scope, "home@example.com", "r-1");
      const [request] = (yield* mail.state).sends;
      failing.set(at, new Vault.VaultCallError({ message, unavailable }));
      const error = (yield* Effect.flip(mail.decideSend(request!.id, true))).message;
      assert.include(error, message);
      assert.strictEqual(/may have been sent: look in Sent/.test(error), maybeSent);
      assert.deepInclude((yield* mail.state).sends[0], {
        status: "failed",
        error,
        endUnknown: maybeSent,
      });
      assert.lengthOf(launched, 1);
      assert.include(launched[0], message);
      assert.strictEqual(/it was not sent/.test(launched[0]!), !maybeSent);
      assert.strictEqual(
        /Do not draft or send it again\. Tell the user to look in Sent\.\n/.test(launched[0]!),
        maybeSent,
      );
      assert.strictEqual(/Continue that task/.test(launched[0]!), !maybeSent);

      failing.clear();
      const calls = ops.length;
      assert.match(
        (yield* Effect.flip(mail.decideSend(request!.id, true))).message,
        /already answered/,
      );
      assert.lengthOf(ops, calls);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a send under way is not called sent, and a closed page does not cut it short", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const answer = yield* Deferred.make<void>();
    const woken = yield* Deferred.make<string>();
    const { layer, ops, grantGmail } = setup({
      sending: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(answer))),
      woken,
    });
    yield* Effect.gen(function* () {
      yield* grantGmail;
      const mail = yield* MailAccounts.MailAccounts;
      yield* mail.requestSend(scope, "home@example.com", "r-1");
      const [request] = (yield* mail.state).sends;
      const page = yield* Effect.forkChild(mail.decideSend(request!.id, true));
      yield* Deferred.await(started);
      // What a server stop at this moment leaves: the store saves a change before it shows it.
      const [underWay] = (yield* mail.state).sends;
      assert.deepInclude(underWay, { status: "failed", endUnknown: true });
      assert.match(underWay?.error ?? "", /may have been sent: look in Sent/);
      assert.match(
        (yield* Effect.flip(mail.decideSend(request!.id, true))).message,
        /already answered/,
      );

      yield* Fiber.interrupt(page);
      yield* Deferred.succeed(answer, undefined);
      assert.match(yield* Deferred.await(woken), /Sent to anna@example.com/);
      assert.deepInclude((yield* mail.state).sends[0], {
        status: "sent",
        error: null,
        endUnknown: false,
      });
      assert.lengthOf(
        ops.filter((o) => o.op === "send"),
        1,
      );
    }).pipe(Effect.provide(layer));
  }),
);

const off = { enabled: false, revision: 1, changedAt: "2026-12-27T00:00:00Z" };

it.effect.each([{ during: "the account lookup" }, { during: "the send" }])(
  "Off waits for a confirmed send whose page closed during $during",
  ({ during }) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const goOn = yield* Deferred.make<void>();
      const stopping = yield* Deferred.make<void>();
      const told = yield* Deferred.make<string>();
      let confirmed = false;
      const pause = Effect.suspend(() =>
        confirmed
          ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(goOn)))
          : Effect.void,
      );
      const { layer, launched, grantGmail } = setup(
        during === "the send" ? { sending: pause } : { looking: pause },
      );
      yield* Effect.gen(function* () {
        yield* grantGmail;
        const mail = yield* MailAccounts.MailAccounts;
        const botSwitch = yield* BotSwitch.BotSwitch;
        yield* mail.requestSend(scope, "home@example.com", "r-1");
        const [request] = (yield* mail.state).sends;
        confirmed = true;
        const page = yield* Effect.forkChild(mail.decideSend(request!.id, true));
        yield* Deferred.await(reached);
        yield* Fiber.interrupt(page);
        const stop = Deferred.succeed(stopping, undefined);
        const first = yield* Effect.forkChild(botSwitch.set(off, stop), {
          startImmediately: true,
        });
        yield* Deferred.await(stopping);
        yield* TestClock.adjust("25 seconds");
        assert.isFalse((yield* Fiber.join(first)).applied);
        yield* Deferred.succeed(goOn, undefined);
        assert.isTrue((yield* botSwitch.set(off, stop)).applied);
        confirmed = false;
        assert.strictEqual((yield* mail.state).sends[0]?.status, "sent");

        // The bot is told once bots are on again.
        assert.lengthOf(launched, 0);
        yield* botSwitch.set({ ...off, enabled: true, revision: 2 }, Effect.void);
        yield* Effect.forkChild(
          botSwitch.startKept((task) => Effect.asVoid(Deferred.succeed(told, task.title))),
        );
        assert.match(yield* Deferred.await(told), /Sent to anna@example.com/);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("while bots are off, Send is refused and the card stays; Don't send still works", () => {
  const { layer, ops, grantGmail } = setup();
  return Effect.gen(function* () {
    yield* grantGmail;
    const mail = yield* MailAccounts.MailAccounts;
    const botSwitch = yield* BotSwitch.BotSwitch;
    yield* mail.requestSend(scope, "home@example.com", "r-1");
    const before = (yield* mail.state).sends;
    yield* botSwitch.set(off, Effect.void);
    const refused = yield* Effect.flip(mail.decideSend(before[0]!.id, true));
    assert.strictEqual(refused._tag, "BotsOffError");
    assert.deepEqual((yield* mail.state).sends, before);
    assert.strictEqual((yield* mail.decideSend(before[0]!.id, false)).status, "denied");
    assert.deepEqual(
      ops.map((o) => o.op),
      ["draft_get"],
    );
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  {
    why: "an HTML part",
    draft: { cardProblem: "html", text: undefined, attachments: [] },
    says: /HTML part.*gmail_draft/,
  },
  {
    why: "no plain-text part",
    draft: { cardProblem: "no-text", text: undefined, attachments: [] },
    says: /no plain-text part.*gmail_draft/,
  },
  {
    why: "text longer than 20,000 characters",
    draft: { cardProblem: "too-long", text: undefined, attachments: [] },
    says: /longer than 20,000 characters.*gmail_draft/,
  },
])("a draft with $why gets no card and tells the bot why", ({ draft, says }) => {
  const { layer, ops, launched, grantGmail } = setup({ draft });
  return Effect.gen(function* () {
    yield* grantGmail;
    const mail = yield* MailAccounts.MailAccounts;
    const error = yield* Effect.flip(mail.requestSend(scope, "home@example.com", "r-1"));
    assert.match(error.message, says);
    assert.deepEqual(
      ops.map((o) => o.op),
      ["draft_get"],
    );
    assert.deepEqual((yield* mail.state).sends, []);
    assert.deepEqual(launched, []);
  }).pipe(Effect.provide(layer));
});

it.effect("Don't send and a disconnect both leave the draft unsent", () => {
  const { layer, ops, grantGmail } = setup();
  return Effect.gen(function* () {
    yield* grantGmail;
    const mail = yield* MailAccounts.MailAccounts;
    yield* mail.requestSend(scope, "home@example.com", "r-1");
    const [first] = (yield* mail.state).sends;
    const denied = yield* mail.decideSend(first!.id, false);
    assert.strictEqual(denied.status, "denied");
    assert.isFalse("text" in denied);

    yield* mail.requestSend(scope, "home@example.com", "r-1");
    const second = (yield* mail.state).sends.find((s) => s.status === "pending")!;
    yield* mail.disconnect("a-home");
    assert.match(
      (yield* Effect.flip(mail.decideSend(second.id, true))).message,
      /already answered/,
    );
    for (const row of (yield* mail.state).sends) {
      assert.isUndefined(row.text);
      assert.isUndefined(row.replyTo);
      assert.isUndefined(row.attachments);
    }
    assert.deepEqual(
      ops.map((o) => o.op),
      ["draft_get", "draft_get"],
    );
    assert.deepEqual(
      (yield* mail.state).accounts.map((a) => a.address),
      ["work@example.org"],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("names the bot's accounts when it asks for one it does not have", () => {
  const { layer, ops, grantGmail } = setup();
  return Effect.gen(function* () {
    const mail = yield* MailAccounts.MailAccounts;
    assert.match(
      (yield* Effect.flip(mail.call(scope, "home@example.com", "search", {}))).message,
      /has not given Inbox Gmail/,
    );
    yield* grantGmail;
    const error = yield* Effect.flip(mail.call(scope, "dad@example.com", "search", {}));
    assert.match(error.message, /Yours: home@example.com, work@example.org/);
    yield* mail.call(scope, "home@example.com", "search", { query: "is:unread" });
    assert.deepEqual(ops, [{ op: "search", accountId: "a-home", args: { query: "is:unread" } }]);
  }).pipe(Effect.provide(layer));
});

it.effect("without an OAuth client, a bot is sent to Main and Main keeps the owner's step", () => {
  const { layer, grantGmail } = setup({ oauthClient: false });
  return Effect.gen(function* () {
    yield* grantGmail;
    const mail = yield* MailAccounts.MailAccounts;
    const bot = (yield* Effect.flip(mail.connectLink(scope, "gmail"))).message;
    assert.equal(bot, MailAccounts.connectNotSetUp("gmail", "Main"));
    assert.notMatch(bot, /OAuth|Connections|paste/);
    assert.equal(
      (yield* Effect.flip(mail.connectLink(scopeOf(main), "gmail"))).message,
      oauthClientMissing("gmail"),
    );
  }).pipe(Effect.provide(layer));
});

const isSend = (op: { readonly op: unknown }) => op.op === "send";

it.effect("a stop withdraws the email of the stopped run only, also across a restart", () => {
  const { layer, layerRuns, ops, grantGmail, runs } = setup();
  return Effect.gen(function* () {
    yield* grantGmail;
    const mail = yield* MailAccounts.MailAccounts;
    runs.start(inbox.threadId, "r1");
    yield* mail.requestSend(scope, "work@example.org", "r-0");
    // "Don't send" asks nothing of the run.
    runs.broken = true;
    const unwanted = (yield* mail.state).sends[0]!.id;
    assert.match((yield* Effect.flip(mail.decideSend(unwanted, true))).message, /Try again/);
    assert.strictEqual((yield* mail.decideSend(unwanted, false)).status, "denied");
    runs.broken = false;
    yield* mail.requestSend(scope, "work@example.org", "r-0");
    runs.end("r1", "completed");
    runs.start(inbox.threadId, "r2");
    yield* mail.requestSend(scope, "home@example.com", "r-1");
    const [, earlier, stopped] = (yield* mail.state).sends;
    runs.stop("r2", { at: "2026-12-28T11:00:00.000Z" });

    // The engine went down between the stop and the withdrawal: a new one reads the same files.
    yield* Effect.gen(function* () {
      const restarted = yield* MailAccounts.MailAccounts;
      assert.strictEqual((yield* restarted.state).sends[2]?.status, "pending");
      for (const approve of [true, false])
        assert.strictEqual(
          (yield* Effect.flip(restarted.decideSend(stopped!.id, approve))).message,
          CARD_WITHDRAWN,
        );
      const row = (yield* restarted.state).sends[2]!;
      assert.deepInclude(row, { status: "denied", error: CARD_WITHDRAWN });
      assert.isNotNull(row.decidedAt);
      assert.isFalse("text" in row);
      assert.lengthOf(ops.filter(isSend), 0);
      assert.strictEqual((yield* restarted.decideSend(earlier!.id, true)).status, "sent");
      // No answered card leaves its text in the stored file.
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      assert.notInclude(
        yield* fs.readFileString(`${stateDir}/connections.json`),
        "Hello from the draft",
      );
    }).pipe(
      Effect.provide(
        Layer.fresh(
          MailAccounts.layer.pipe(
            Layer.provide(Layer.mergeAll(Store.layer, layerRuns, NodeCrypto.layer)),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { first: "the stop is saved between the press's check and its taking the card", sent: true },
  { first: "the stop withdraws the card between the press's check and its taking it", sent: false },
  { first: "the press takes the card between the stop's look and its withdrawal", sent: true },
])("Stop and Send at once, one wins: $first", ({ first, sent }) => {
  const { layer, ops, launched, grantGmail, runs } = setup();
  return Effect.gen(function* () {
    yield* grantGmail;
    const mail = yield* MailAccounts.MailAccounts;
    const runCards = yield* RunCards;
    runs.start(inbox.threadId, "r1");
    yield* mail.requestSend(scope, "home@example.com", "r-1");
    const id = (yield* mail.state).sends[0]!.id;
    const saveStop = Effect.sync(() => runs.stop("r1"));
    const looked = yield* Deferred.make<void>();
    const goOn = yield* Deferred.make<void>();
    const pause = Deferred.succeed(looked, undefined).pipe(Effect.andThen(Deferred.await(goOn)));

    runs.afterLook = pause;
    const press = yield* Effect.forkChild(Effect.result(mail.decideSend(id, true)));
    yield* Deferred.await(looked);
    yield* saveStop;
    if (first.startsWith("the stop withdraws")) yield* runCards.settle;
    if (first.startsWith("the press takes")) {
      const stopLooked = yield* Deferred.make<void>();
      const stopGoesOn = yield* Deferred.make<void>();
      runs.afterLook = Deferred.succeed(stopLooked, undefined).pipe(
        Effect.andThen(Deferred.await(stopGoesOn)),
      );
      const stop = yield* Effect.forkChild(runCards.settle);
      yield* Deferred.await(stopLooked);
      yield* Deferred.succeed(goOn, undefined);
      yield* Fiber.join(press);
      yield* Deferred.succeed(stopGoesOn, undefined);
      yield* Fiber.join(stop);
    } else yield* Deferred.succeed(goOn, undefined);
    const pressed = yield* Fiber.join(press);
    yield* runCards.settle;

    assert.lengthOf(ops.filter(isSend), sent ? 1 : 0);
    assert.lengthOf(launched, sent ? 1 : 0);
    assert.deepInclude(
      (yield* mail.state).sends[0],
      sent ? { status: "sent", error: null } : { status: "denied", error: CARD_WITHDRAWN },
    );
    assert.strictEqual(
      pressed._tag === "Failure" ? pressed.failure.message : null,
      sent ? null : CARD_WITHDRAWN,
    );
    // The bot is told of a withdrawal only when there was one, and so is the bot list.
    assert.lengthOf(yield* runCards.withdrawnFrom([RunId.make("r1")]), sent ? 0 : 1);
    assert.lengthOf(runs.previews, sent ? 0 : 1);
  }).pipe(Effect.provide(layer));
});

it.effect("a stop during a send already under way withdraws nothing", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const answer = yield* Deferred.make<void>();
    const { layer, grantGmail, runs } = setup({
      sending: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(answer))),
    });
    yield* Effect.gen(function* () {
      yield* grantGmail;
      const mail = yield* MailAccounts.MailAccounts;
      const runCards = yield* RunCards;
      runs.start(inbox.threadId, "r1");
      yield* mail.requestSend(scope, "home@example.com", "r-1");
      const press = yield* Effect.forkChild(
        mail.decideSend((yield* mail.state).sends[0]!.id, true),
      );
      yield* Deferred.await(started);
      runs.stop("r1");
      assert.deepEqual(yield* runCards.withdrawnFrom([RunId.make("r1")]), []);
      assert.match((yield* mail.state).sends[0]?.error ?? "", /may have been sent: look in Sent/);
      yield* Deferred.succeed(answer, undefined);
      assert.strictEqual((yield* Fiber.join(press)).status, "sent");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("an email a stopped run asks for just after the stop does not stay open", () => {
  const { layer, ops, grantGmail, runs } = setup();
  return Effect.gen(function* () {
    yield* grantGmail;
    const mail = yield* MailAccounts.MailAccounts;
    runs.start(inbox.threadId, "r1");
    // The call had looked, then the stop came, then the call saved its card.
    runs.afterLook = Effect.sync(() => runs.stop("r1"));
    yield* mail.requestSend(scope, "home@example.com", "r-1");
    assert.deepInclude((yield* mail.state).sends[0], { status: "denied", error: CARD_WITHDRAWN });

    const calls = ops.length;
    const refused = yield* Effect.flip(mail.requestSend(scope, "home@example.com", "r-2"));
    assert.match(refused.message, /stopped this run/);
    assert.lengthOf((yield* mail.state).sends, 1);
    assert.lengthOf(ops, calls);
  }).pipe(Effect.provide(layer));
});
