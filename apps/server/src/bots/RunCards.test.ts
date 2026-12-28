import { assert, it } from "@effect/vitest";
import { CARD_WITHDRAWN, type OrchestrationV2Run, RunId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as NodeUtil from "node:util";
import { type RunCard, RunCards } from "./RunCards.ts";
import { makeTestRuns } from "./RunCards.testkit.ts";

const chat = ThreadId.make("chat");
const scope = { thread: { threadId: chat } } as never;

/** A store of cards that `r1` opened, unless the row says otherwise. */
const attach = (
  rows: ReadonlyArray<
    Partial<Pick<RunCard, "id" | "open"> & { readonly run: string; readonly tool: string }>
  >,
) =>
  Effect.gen(function* () {
    let cards = rows.map(
      ({ id = "c1", run = "r1", open = true, tool = "gmail_send" }): RunCard => ({
        id,
        kind: { what: "an email", tool },
        openedBy: { threadId: chat, runId: RunId.make(run) },
        open,
        withdrawn: false,
      }),
    );
    const guard = yield* (yield* RunCards).attach({
      cards: Effect.sync(() => cards),
      withdraw: (ids) =>
        Effect.sync(() => {
          cards = cards.map((card) =>
            ids.has(card.id) && card.open ? { ...card, open: false, withdrawn: true } : card,
          );
        }),
    });
    return { guard, open: () => cards.filter((card) => card.open).map((card) => card.id) };
  });

const END = "2026-12-28T10:00:00.000Z";
it.effect.each<{
  readonly when: string;
  readonly status?: OrchestrationV2Run["status"];
  readonly stop?: { readonly at?: string; readonly reason?: string };
  readonly withdrawn: boolean;
}>([
  { when: "the user stops it", stop: {}, withdrawn: true },
  { when: "it ended by that stop", status: "interrupted", stop: {}, withdrawn: true },
  { when: "a restart cut the stop short", status: "cancelled", stop: {}, withdrawn: true },
  {
    when: "the stop is stored after its end",
    status: "interrupted",
    stop: { at: "2026-12-28T10:01:00.000Z" },
    withdrawn: true,
  },
  {
    when: "it finished in the millisecond of the stop",
    status: "completed",
    stop: { at: END },
    withdrawn: true,
  },
  {
    when: "it finished while the stop was under way",
    status: "completed",
    stop: { at: "2026-12-28T09:59:59.999Z" },
    withdrawn: true,
  },
  {
    when: "it had finished before the stop",
    status: "completed",
    stop: { at: "2026-12-28T10:00:00.001Z" },
    withdrawn: false,
  },
  {
    when: "it had failed before the stop",
    status: "failed",
    stop: { at: "2026-12-28T10:00:00.001Z" },
    withdrawn: false,
  },
  {
    when: "a restart had ended it before the stop",
    status: "cancelled",
    stop: { at: "2026-12-28T10:00:00.001Z" },
    withdrawn: false,
  },
  {
    when: "a new message replaces it",
    status: "interrupted",
    stop: { reason: "Stopped to send a new message" },
    withdrawn: false,
  },
  { when: "a restart or a stall ends it", status: "interrupted", withdrawn: false },
])("a run's card is withdrawn=$withdrawn when $when", ({ status, stop, withdrawn }) => {
  const { world, layer } = makeTestRuns();
  return Effect.gen(function* () {
    world.start(chat, "r0");
    world.start(chat, "r1");
    if (status) world.end("r1", status, END);
    if (stop) world.stop("r1", stop);
    const cards = yield* attach([{}, { id: "earlier", run: "r0" }]);
    yield* (yield* RunCards).settle;
    assert.deepEqual(cards.open(), withdrawn ? ["earlier"] : ["c1", "earlier"]);
    assert.deepEqual(world.previews, withdrawn ? [CARD_WITHDRAWN] : []);
  }).pipe(Effect.provide(layer));
});

it.effect("a press waits when its card's run cannot be read, and so does a new card", () => {
  const { world, layer } = makeTestRuns();
  return Effect.gen(function* () {
    world.start(chat, "r1");
    const cards = yield* attach([{}]);
    world.broken = true;
    assert.match((yield* Effect.flip(cards.guard("c1"))).message, /Try again/);
    assert.match((yield* Effect.flip((yield* RunCards).openedBy(scope))).message, /Try again/);
    assert.deepEqual(cards.open(), ["c1"]);
  }).pipe(Effect.provide(layer));
});

it.effect("a run that cannot be read holds up its own card only, and is logged by id", () => {
  const { world, layer } = makeTestRuns();
  const logged: Array<string> = [];
  const logger = Logger.make(({ message, cause }) => {
    logged.push(`${NodeUtil.inspect(message, { depth: 9 })} ${Cause.pretty(cause)}`);
  });
  return Effect.gen(function* () {
    for (const run of ["r1", "r2", "r3"]) world.start(chat, run);
    const cards = yield* attach([
      { id: "unreadable", run: "r2" },
      { id: "mine" },
      { id: "stopped", run: "r3" },
    ]);
    world.broken = "r2";
    yield* cards.guard("mine");
    world.stop("r3");
    yield* (yield* RunCards).settle;
    assert.deepEqual(cards.open(), ["unreadable", "mine"]);
    assert.lengthOf(logged, 1);
    assert.include(logged[0], "unreadable");
    assert.notInclude(logged[0], "made up");
  }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
});

it.effect("a stopped run opens no new card, even when the stop came after its end", () => {
  const { world, layer } = makeTestRuns();
  return Effect.gen(function* () {
    const runCards = yield* RunCards;
    world.start(chat, "r1");
    assert.deepEqual(yield* runCards.openedBy(scope), {
      threadId: chat,
      runId: RunId.make("r1"),
    });
    world.end("r1", "completed", END);
    world.stop("r1", { at: "2026-12-28T10:05:00.000Z" });
    assert.match((yield* Effect.flip(runCards.openedBy(scope))).message, /stopped this run/);
  }).pipe(Effect.provide(layer));
});

it.effect("what was withdrawn is counted by tool, apart from cards decided before the stop", () => {
  const { world, layer } = makeTestRuns();
  return Effect.gen(function* () {
    world.start(chat, "r1");
    world.start(chat, "r2");
    world.stop("r1");
    yield* attach([
      { id: "a" },
      { id: "b" },
      { id: "sent", tool: "tg_draft", open: false },
      { id: "c", tool: "tg_draft" },
      { id: "ran", tool: "lab_shell", open: false },
      { id: "next", run: "r2" },
    ]);
    const what = "an email";
    assert.deepEqual(yield* (yield* RunCards).withdrawnFrom([RunId.make("r1")]), [
      { what, tool: "gmail_send", count: 2, others: false },
      { what, tool: "tg_draft", count: 1, others: true },
    ]);
  }).pipe(Effect.provide(layer));
});
