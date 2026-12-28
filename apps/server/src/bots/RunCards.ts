/**
 * Cards wait for the user's press long after the run that opened them. When the user stops that
 * run, its open cards end with it. Whether it was stopped is read from the stored runs each time,
 * so a restart in between or a card saved just after the stop changes nothing.
 */
import {
  CARD_WITHDRAWN,
  type CardRun,
  OrchestratorMcpFailure,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import { USER_STOP_REASON } from "../orchestration-v2/RunExecutionService.ts";
import * as BotStore from "./BotStore.ts";
import { type ChatLanguage, chatLanguageOf } from "./language.ts";
import { endedBefore } from "./segments.ts";

/** A store can be busy for as long as a linked machine takes to answer. */
const SETTLE_WAIT = "2 seconds";

export const WITHDRAWN: Record<ChatLanguage, string> = {
  en: CARD_WITHDRAWN,
  ru: "Отозвано: вы остановили запуск, который об этом просил.",
  uk: "Відкликано: ви зупинили запуск, який про це просив.",
};

export class RunCardsError extends Schema.TaggedError<RunCardsError>()("RunCardsError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "Could not check whether this card still counts. Try again.";
  }
}

/** What the bot reads of a card, never what is in it. */
export interface CardKind {
  readonly what: string;
  readonly tool: string;
}
export interface RunCard {
  readonly id: string;
  readonly kind: CardKind;
  readonly openedBy: CardRun | undefined;
  readonly open: boolean;
  readonly withdrawn: boolean;
}

type StoreError = { readonly _tag: string };

/** The cards of one kind, where they are stored. */
export interface CardStore {
  readonly cards: Effect.Effect<ReadonlyArray<RunCard>, StoreError>;
  /** Ends those still open, in the same guarded step in which a press takes a card: one of the two wins. */
  readonly withdraw: (ids: ReadonlySet<string>) => Effect.Effect<unknown, StoreError>;
}

interface RequestRow {
  readonly id: string;
  readonly status: string;
  readonly error: string | null;
  readonly decidedAt: string | null;
  readonly openedBy?: CardRun;
}
/** Decided and still pending: approved, but cut off before anyone knew the outcome. */
const isOpen = (row: RequestRow) => row.status === "pending" && row.decidedAt === null;

/** Requests kept as rows; a withdrawn one is closed as the clients know it, its error the reason. */
export const requestStore = <Row extends RequestRow>(store: {
  readonly kind: (row: Row) => CardKind;
  readonly rows: Effect.Effect<ReadonlyArray<Row>, StoreError>;
  readonly update: (change: (row: Row) => Row) => Effect.Effect<unknown, StoreError>;
}): CardStore => ({
  cards: Effect.map(store.rows, (rows) =>
    rows.map((row) => ({
      id: row.id,
      kind: store.kind(row),
      openedBy: row.openedBy,
      open: isOpen(row),
      withdrawn: row.error === CARD_WITHDRAWN,
    })),
  ),
  withdraw: (ids) =>
    Effect.flatMap(DateTime.now, (at) =>
      store.update((row) =>
        ids.has(row.id) && isOpen(row)
          ? { ...row, status: "denied", error: CARD_WITHDRAWN, decidedAt: DateTime.formatIso(at) }
          : row,
      ),
    ),
});
/** What a press on a card that is no longer open is told. */
export const answered = (row: { readonly error: string | null } | undefined, otherwise: string) =>
  row?.error === CARD_WITHDRAWN ? CARD_WITHDRAWN : otherwise;

/** The bots that the main bot offers to create. Telegram and the app both take the press. */
const proposalCards = (bots: BotStore.BotStore["Service"]): CardStore => ({
  cards: bots.onboarding.pipe(
    Effect.map(({ proposal }) =>
      proposal === undefined
        ? []
        : [
            {
              id: proposal.id,
              kind: { what: "a proposal of new bots", tool: "propose_bots" },
              openedBy: proposal.openedBy,
              open: proposal.nonce !== undefined && proposal.approved !== true,
              withdrawn: proposal.withdrawn === true,
            },
          ],
    ),
  ),
  withdraw: (ids) =>
    bots.updateOnboarding((current) =>
      current.proposal && ids.has(current.proposal.id) && current.proposal.approved !== true
        ? { ...current, proposal: { ...current.proposal, nonce: undefined, withdrawn: true } }
        : current,
    ),
});

export interface Withdrawn extends CardKind {
  readonly count: number;
  /** The same runs had another card of this tool, which was answered or replaced before the stop. */
  readonly others: boolean;
}

/** Run before a press that says yes: withdraws this card if it no longer counts. */
export type Guard = (id: string) => Effect.Effect<void, RunCardsError>;

export class RunCards extends Context.Service<
  RunCards,
  {
    readonly attach: (store: CardStore) => Effect.Effect<Guard>;
    /** The guard of `proposalCards`. */
    readonly proposal: Guard;
    /**
     * The run behind a tool call that is about to open a card; refused once the user stopped it.
     * The call ends with `settle`, for a stop that came while it saved the card.
     */
    readonly openedBy: (
      scope: McpInvocationContext.McpInvocationScope,
    ) => Effect.Effect<CardRun | undefined, OrchestratorMcpFailure>;
    /** Withdraws what no longer counts. Its caller waits `SETTLE_WAIT` at most; the work goes on. */
    readonly settle: Effect.Effect<void>;
    /** What a stop of these runs really withdrew: a card that was confirmed first is not in it. */
    readonly withdrawnFrom: (
      runIds: ReadonlyArray<RunId>,
    ) => Effect.Effect<ReadonlyArray<Withdrawn>>;
  }
>()("t3/bots/RunCards") {}

const make = Effect.gen(function* () {
  const projections = yield* Projections.ProjectionStoreV2;
  const bots = yield* BotStore.BotStore;
  const stores: Array<CardStore> = [];

  /** `closes` is false for a stop that came after the run had ended by itself. */
  const stopOf = Effect.fn("RunCards.stopOf")(
    function* ({ threadId, runId }: CardRun) {
      const { runs, turnItems } = yield* projections.getThreadRecords(
        threadId,
        ["runs", "turnItems"],
        { runIds: [runId], turnItemRunIds: [runId], turnItemTypes: ["run_interrupt_request"] },
      );
      const stop = turnItems.find(
        (item) =>
          item.type === "run_interrupt_request" &&
          item.runId === runId &&
          item.message === USER_STOP_REASON,
      );
      if (stop === undefined) return undefined;
      const run = runs.find((candidate) => candidate.id === runId);
      return { closes: run === undefined || !endedBefore(run, stop) };
    },
    Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.undefined }),
  );

  const runOf = Effect.fn("RunCards.runOf")(function* (threadId: ThreadId) {
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const latest = runs
      .filter((run) => run.status !== "queued")
      .toSorted((left, right) => left.ordinal - right.ordinal)
      .at(-1);
    return latest && { threadId, runId: latest.id };
  });

  const withdraw = Effect.fn("RunCards.withdraw")(function* (
    store: CardStore,
    ids: ReadonlySet<string>,
  ) {
    if (ids.size === 0) return;
    yield* store.withdraw(ids);
    const gone = (yield* store.cards).filter((card) => card.withdrawn && ids.has(card.id));
    // The bot list still asks to approve it; the new preview also makes every client read again.
    for (const threadId of new Set(gone.flatMap(({ openedBy }) => openedBy?.threadId ?? [])))
      yield* chatLanguageOf(projections, threadId).pipe(
        Effect.flatMap((language) => bots.preview(threadId, WITHDRAWN[language])),
        Effect.ignore({ log: true }),
      );
  });

  const attach = (store: CardStore): Guard => {
    stores.push(store);
    return Effect.fn("RunCards.guard")(
      function* (id) {
        const card = (yield* store.cards).find((candidate) => candidate.id === id);
        if (card?.open && card.openedBy !== undefined && (yield* stopOf(card.openedBy))?.closes)
          yield* withdraw(store, new Set([id]));
      },
      Effect.mapError((cause) => new RunCardsError({ cause })),
    );
  };

  const settleStore = Effect.fn("RunCards.settleStore")(
    function* (store: CardStore) {
      const ids = new Set<string>();
      for (const { id, open, openedBy } of yield* store.cards) {
        if (!open || openedBy === undefined) continue;
        const stop = yield* stopOf(openedBy).pipe(
          // Its cause can hold what the run said.
          Effect.catch(({ _tag }) =>
            Effect.as(
              Effect.logWarning("run-cards.unreadable-run", { card: id, ...openedBy, error: _tag }),
              undefined,
            ),
          ),
        );
        if (stop?.closes) ids.add(id);
      }
      yield* withdraw(store, ids);
    },
    Effect.ignoreCause({ log: true }),
  );
  const settle = Effect.suspend(() =>
    Effect.forEach(stores, settleStore, { concurrency: "unbounded", discard: true }),
  ).pipe(
    // Only the wait ends at the limit: a store that is being written is never cut off.
    Effect.forkDetach,
    Effect.flatMap(Fiber.await),
    Effect.timeoutOption(SETTLE_WAIT),
    Effect.asVoid,
  );

  const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
    new OrchestratorMcpFailure({ code, message });
  return RunCards.of({
    attach: (store) => Effect.sync(() => attach(store)),
    proposal: attach(proposalCards(bots)),
    openedBy: Effect.fn("RunCards.openedBy")(function* (scope) {
      const threadId = scope.thread?.threadId;
      if (threadId === undefined) return undefined;
      const read = Effect.gen(function* () {
        const run = yield* runOf(threadId);
        return { run, stop: run && (yield* stopOf(run)) };
      });
      const { run, stop } = yield* read.pipe(
        Effect.mapError(() =>
          failure("orchestration_error", "Could not read the run of this call. Try again."),
        ),
      );
      // Even a late stop ends what still runs for the run, so it opens no new card.
      if (stop) return yield* failure("capability_denied", "The user stopped this run.");
      return run;
    }),
    settle,
    withdrawnFrom: Effect.fn("RunCards.withdrawnFrom")(function* (runIds) {
      yield* settle;
      const cards = yield* Effect.forEach(stores, (store) => Effect.exit(store.cards));
      const kinds = new Map<string, Withdrawn>();
      const opened = cards
        .flatMap((found) => (Exit.isSuccess(found) ? found.value : []))
        .filter(({ openedBy }) => openedBy !== undefined && runIds.includes(openedBy.runId));
      for (const { kind, withdrawn } of opened) {
        const { count, others } = kinds.get(kind.tool) ?? { count: 0, others: false };
        kinds.set(kind.tool, {
          ...kind,
          count: count + (withdrawn ? 1 : 0),
          others: others || !withdrawn,
        });
      }
      return [...kinds.values()].filter(({ count }) => count > 0);
    }),
  });
});

export const layer = Layer.effect(RunCards, make);
