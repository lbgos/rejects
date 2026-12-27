/**
 * Named model choices that bots follow. `ai.json` decides: a change is saved there first and the bots
 * are moved after it, so a start finishes whatever a crash cut off. The bot records keep plain
 * models, which is all an older version of the server reads.
 */
import {
  type AiBotModelRequest,
  type AiModelChoice,
  type AiModels,
  type AiMoves,
  type AiPresetRemoveRequest,
  type AiPresetSaveAnswer,
  type AiPresetSaveRequest,
  type AiState,
  type AiUsedFor,
  type AiUsedForSetRequest,
  BOT_CHEAP_MODELS,
  BOT_OPUS_MODEL,
  type BotModelTemplate,
  type BotRecord,
  CommandId,
  findBotModel,
  type ModelSelection,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as BotStore from "../bots/BotStore.ts";
import { STEWARD_THREAD_ID } from "../bots/steward.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import { AiConnections, type AiWriteError } from "./AiConnections.ts";
import { AiError } from "./AiError.ts";
import { isModel } from "./modelApi.ts";
import {
  AiChangedElsewhereError,
  type AiFile,
  AiStore,
  allowance,
  isUnattended,
  type StoredOwnModel,
  type StoredPreset,
} from "./AiStore.ts";
import {
  choiceOf,
  isPlainSelection,
  modelNameOf,
  resolveChoice,
  type ResolvedChoice,
  sameChoice,
} from "./modelChoice.ts";

const PRESETS_MAX = 50;
/** The presets the bot templates became. A person may rename them; the ids stay. */
const SMART = { id: "smart", name: "Smart" };
const FAST = { id: "fast", name: "Fast" };
const TEMPLATE_PRESETS: Readonly<Record<BotModelTemplate, string | undefined>> = {
  opus: SMART.id,
  light: FAST.id,
  lead: undefined,
};
const JOB_NAMES: Readonly<Record<keyof AiUsedFor, string>> = {
  newBots: "New bots",
  sorting: "Sorting",
  nightly: "Nightly memory",
  voice: "Voice chat",
  private: "Private chat",
};

type HandEdit = Pick<BotRecord, "modelSelection" | "modelTemplate">;

export interface AiPresetsShape {
  readonly save: (request: AiPresetSaveRequest) => Effect.Effect<AiPresetSaveAnswer, AiWriteError>;
  readonly remove: (request: AiPresetRemoveRequest) => Effect.Effect<AiState, AiWriteError>;
  readonly setUsedFor: (request: AiUsedForSetRequest) => Effect.Effect<AiState, AiWriteError>;
  readonly setBotModel: (request: AiBotModelRequest) => Effect.Effect<AiState, AiWriteError>;
  /** Undefined until the person chooses: the caller then picks as it did before presets. */
  readonly chosenFor: (job: keyof AiUsedFor) => Effect.Effect<StoredPreset | undefined>;
  readonly forTemplate: (template: BotModelTemplate) => Effect.Effect<StoredPreset | undefined>;
  readonly of: (threadId: ThreadId) => Effect.Effect<StoredPreset | undefined>;
  /** An older page picked a model for the nightly check itself. */
  readonly clearNightly: Effect.Effect<void>;
  /** The preset a first run makes from its choice; the same choice again finds it. */
  readonly first: (choice: AiModelChoice) => Effect.Effect<StoredPreset, AiWriteError>;
  readonly join: (threadId: ThreadId, presetId: string) => Effect.Effect<void>;
  readonly created: (bot: BotRecord) => Effect.Effect<void>;
  /**
   * Runs an edit that sets a bot's model whole and knows no presets. The bot stays on its preset
   * unless `input` really names another model; `apply` gets the model to save.
   */
  readonly handEdit: <A, E, R>(
    threadId: ThreadId,
    input: HandEdit,
    apply: (selection: ModelSelection) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly forget: (threadId: ThreadId) => Effect.Effect<void>;
}

const NO_PRESETS = Effect.die("No presets are provided.");

/** Without a layer there are no presets, and every pick is as it was before them. */
export const AiPresets = Context.Reference<AiPresetsShape>("t3/ai/AiPresets", {
  defaultValue: () => ({
    save: () => NO_PRESETS,
    remove: () => NO_PRESETS,
    setUsedFor: () => NO_PRESETS,
    setBotModel: () => NO_PRESETS,
    first: () => NO_PRESETS,
    chosenFor: () => Effect.undefined,
    forTemplate: () => Effect.undefined,
    of: () => Effect.undefined,
    clearNightly: Effect.void,
    join: () => Effect.void,
    created: () => Effect.void,
    handEdit: (_threadId, input, apply) => apply(input.modelSelection),
    forget: () => Effect.void,
  }),
});

const presetOf = (file: AiFile, threadId: string) =>
  file.presets.find((preset) => preset.bots.includes(threadId));

const withoutBots = (file: AiFile, gone: (threadId: string) => boolean): AiFile => {
  if (
    !file.presets.some((preset) => preset.bots.some(gone)) &&
    !file.ownModel.some((own) => gone(own.threadId))
  )
    return file;
  return {
    ...file,
    presets: file.presets.map((preset) =>
      preset.bots.some(gone) ? { ...preset, bots: preset.bots.filter((id) => !gone(id)) } : preset,
    ),
    ownModel: file.ownModel.filter((own) => !gone(own.threadId)),
  };
};

const onPreset = (file: AiFile, threadId: string, presetId: string): AiFile => {
  if (presetOf(file, threadId)?.id === presetId) return file;
  const rest = withoutBots(file, (id) => id === threadId);
  return {
    ...rest,
    presets: rest.presets.map((preset) =>
      preset.id === presetId ? { ...preset, bots: [...preset.bots, threadId] } : preset,
    ),
  };
};

const onOwnModel = (file: AiFile, own: StoredOwnModel): AiFile => {
  const rest = withoutBots(file, (id) => id === own.threadId);
  return { ...rest, ownModel: [...rest.ownModel, own] };
};

const NOT_ALLOWED = allowance(false, undefined);

const ownModelOf = (
  bot: Pick<BotRecord, "threadId" | "modelSelection">,
  providers: ReadonlyArray<ServerProvider>,
  allowed: Pick<StoredOwnModel, "unattended" | "unattendedServer">,
): StoredOwnModel => ({
  threadId: bot.threadId,
  choice: choiceOf(bot.modelSelection),
  modelName: modelNameOf(providers, bot.modelSelection),
  ...allowed,
  selection: bot.modelSelection,
});

const mostUsed = (
  selections: ReadonlyArray<ModelSelection>,
  slugs: ReadonlyArray<string>,
): ModelSelection | undefined =>
  selections
    .map((selection) => ({
      selection,
      bots: selections.filter((other) => modelSelectionsEqual(selection, other)).length,
      rank: slugs.indexOf(selection.model),
    }))
    .toSorted((a, b) => b.bots - a.bots || a.rank - b.rank)[0]?.selection;

/**
 * Turns the two models the templates pick into pinned presets and puts each bot where its model
 * already is. No bot's model changes here. A new install has no bots yet and gets its first preset
 * from its first run.
 */
const importBots = (
  file: AiFile,
  bots: ReadonlyArray<BotRecord>,
  providers: ReadonlyArray<ServerProvider>,
  servers: ReadonlyMap<string, string | undefined>,
): AiFile => {
  const imported = { ...file, presetsImported: true };
  if (bots.every((bot) => bot.threadId === STEWARD_THREAD_ID)) return imported;
  const presets = (
    [
      { ...SMART, template: "opus", slugs: [BOT_OPUS_MODEL] },
      { ...FAST, template: "light", slugs: BOT_CHEAP_MODELS },
    ] as const
  ).flatMap(({ id, name, template, slugs }): ReadonlyArray<StoredPreset> => {
    const picked = bots.filter(
      (bot) =>
        bot.modelTemplate === template &&
        isPlainSelection(bot.modelSelection) &&
        (slugs as ReadonlyArray<string>).includes(bot.modelSelection.model),
    );
    const selection =
      mostUsed(
        picked.map((bot) => bot.modelSelection),
        slugs,
      ) ?? findBotModel(providers, slugs);
    if (selection === undefined) return [];
    const on = picked.filter((bot) => modelSelectionsEqual(bot.modelSelection, selection));
    return [
      {
        id,
        name,
        choice: choiceOf(selection),
        modelId: selection.model,
        modelName: modelNameOf(providers, selection),
        fallbackId: null,
        ...allowance(on.length > 0, servers.get(selection.instanceId)),
        bots: on.map((bot) => bot.threadId),
        selection,
      },
    ];
  });
  const placed = { ...imported, presets };
  return {
    ...placed,
    ownModel: bots
      .filter((bot) => presetOf(placed, bot.threadId) === undefined)
      .map((bot) =>
        ownModelOf(bot, providers, allowance(true, servers.get(bot.modelSelection.instanceId))),
      ),
  };
};

/** The model the file wants a bot on. */
const targetOf = (file: AiFile, threadId: string): ModelSelection | undefined =>
  (presetOf(file, threadId) ?? file.ownModel.find((own) => own.threadId === threadId))?.selection;

/**
 * Brings the file back in line with bots that an older version made, changed or deleted. A bot with
 * neither its target nor the model it was to move from was changed by hand, and keeps that model.
 */
const matchBots = (
  file: AiFile,
  bots: ReadonlyArray<BotRecord>,
  providers: ReadonlyArray<ServerProvider>,
): AiFile => {
  let next = withoutBots(file, (id) => !bots.some((bot) => bot.threadId === id));
  for (const bot of bots) {
    const target = targetOf(next, bot.threadId);
    const known =
      target !== undefined &&
      [target, file.moving?.[bot.threadId]].some(
        (selection) =>
          selection !== undefined && modelSelectionsEqual(selection, bot.modelSelection),
      );
    if (!known) next = onOwnModel(next, ownModelOf(bot, providers, NOT_ALLOWED));
  }
  return next;
};

const noting = (
  { moving: _before, ...file }: AiFile,
  ahead: Readonly<Record<string, ModelSelection>>,
): AiFile => (Object.keys(ahead).length === 0 ? file : { ...file, moving: ahead });

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const free = (wanted: string, taken: (candidate: string) => boolean, gap: string) => {
  let candidate = wanted;
  for (let count = 2; taken(candidate); count += 1) candidate = `${wanted}${gap}${count}`;
  return candidate;
};

const newPresetId = (file: AiFile, name: string) =>
  free(
    name
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-|-$/g, "") || "preset",
    (id) => file.presets.some((preset) => preset.id === id),
    "-",
  );

interface Offer extends AiModels {
  readonly isNewer: (candidate: string, current: string) => boolean;
}

/**
 * What the models can say about a choice now. A choice they can't answer stays as it was, and
 * "Latest" stays too while its model is missing from the list: an older one is never the latest.
 */
const followed = <T extends Pick<StoredPreset, "choice" | "modelName" | "selection">>(
  entry: T,
  offers: ReadonlyMap<string, Offer>,
  providers: ReadonlyArray<ServerProvider>,
  moved: (entry: T, resolved: ResolvedChoice) => T,
): T => {
  const offer = offers.get(entry.choice.connectionId);
  const resolved = offer && resolveChoice(entry.choice, offer, providers);
  if (!resolved) return entry;
  if (entry.choice.family !== undefined && resolved.modelId !== entry.selection.model)
    return offer.isNewer(resolved.modelId, entry.selection.model)
      ? moved({ ...entry, choice: resolved.choice, modelName: resolved.modelName }, resolved)
      : entry;
  return resolved.modelName === entry.modelName
    ? entry
    : { ...entry, modelName: resolved.modelName };
};

const make = Effect.gen(function* () {
  const store = yield* AiStore;
  const connections = yield* AiConnections;
  const bots = yield* BotStore.BotStore;
  const threads = yield* Threads.ThreadManagementService;
  const registry = yield* Providers.ProviderRegistry;
  const crypto = yield* SecureRandom.SecureRandom;
  /** One change of any bot's model at a time, so a move never undoes a newer edit. */
  const moving = yield* Semaphore.make(1);

  /** Every bot whose model is not the one the file wants, with the model it still has. */
  const movesAhead = Effect.fn("AiPresets.movesAhead")(function* (file: AiFile) {
    const ids = [
      ...file.presets.flatMap((preset) => preset.bots),
      ...file.ownModel.map((own) => own.threadId),
    ];
    const ahead: Record<string, ModelSelection> = {};
    for (const id of ids) {
      const bot = yield* bots.get(ThreadId.make(id));
      const target = targetOf(file, id);
      if (bot && target && !modelSelectionsEqual(bot.modelSelection, target))
        ahead[id] = bot.modelSelection;
    }
    return ahead;
  });

  const decide = (basedOn: number | null, next: (file: AiFile) => AiFile) =>
    store.change(basedOn, (file) =>
      Effect.gen(function* () {
        const changed = next(file);
        return [
          undefined,
          changed === file ? file : noting(changed, yield* movesAhead(changed)),
        ] as const;
      }),
    );

  const change = (next: (file: AiFile) => AiFile) =>
    decide(null, next).pipe(
      Effect.catch((error) =>
        Effect.logWarning("The presets could not follow a bot.", { reason: error._tag }),
      ),
    );

  // A provider may apply a new model inside the running turn, so a busy bot moves once it is idle.
  const move = Effect.fn("AiPresets.move")(
    function* (threadId: ThreadId, selection: ModelSelection) {
      const bot = yield* bots.get(threadId);
      if (bot === undefined || modelSelectionsEqual(bot.modelSelection, selection)) return;
      if ((yield* threads.getThreadShell(threadId))?.activeRunId) return;
      yield* threads.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`bots:model:${yield* crypto.uuidV4()}`),
        threadId,
        modelSelection: selection,
      });
      yield* bots.edit(threadId, ({ modelTemplate, ...current }) => ({
        ...current,
        modelSelection: selection,
        // Only a lead's template says more than which model it runs on.
        ...(modelTemplate === "lead" ? { modelTemplate } : {}),
      }));
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("A bot could not move to its model yet.", { threadId, cause }),
        ),
      ),
  );

  const settle = Effect.fn("AiPresets.settle")(
    function* () {
      const file = yield* store.file;
      if (file.moving === undefined) return;
      for (const id of Object.keys(file.moving)) {
        const target = targetOf(file, id);
        if (target !== undefined) yield* move(ThreadId.make(id), target);
      }
      const left = yield* movesAhead(file);
      if (Object.keys(left).length === Object.keys(file.moving).length) return;
      // A note that outlived its move would undo a later edit by hand back to the old model.
      yield* store.note((current) => Effect.succeed(noting(current, left)));
    },
    (effect) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.logWarning("A finished move could not be noted.", { reason: error._tag }),
        ),
      ),
  );

  const commit = (
    basedOn: number | null,
    next: (file: AiFile) => AiFile,
  ): Effect.Effect<void, AiWriteError> =>
    decide(basedOn, next).pipe(Effect.andThen(settle()), moving.withPermit, Effect.uninterruptible);

  /** The file the request saw. Checked again when saving, since asking for models takes time. */
  const fileAt = Effect.fn("AiPresets.fileAt")(function* (revision: number) {
    if (!(yield* store.accepts(revision))) return yield* new AiChangedElsewhereError();
    return yield* store.file;
  });

  const connectionForBots = Effect.fn("AiPresets.connectionForBots")(function* (id: string) {
    const connection = (yield* connections.state).connections.find((entry) => entry.id === id);
    if (connection === undefined) return yield* new AiError({ code: "unknown_item" });
    if (!connection.uses.includes("bots"))
      return yield* new AiError({ code: "cannot_run_bots", subject: connection.name });
    return connection;
  });

  /**
   * A model a preset or a bot already has on this connection, for a new preset whose list lacks it.
   * Its levels are unknown, so only one that is in use there is offered.
   */
  const heldModels = Effect.fnUntraced(function* (
    { connectionId, model, effort }: AiModelChoice,
    providers: ReadonlyArray<ServerProvider>,
  ) {
    if (model === undefined) return [];
    const file = yield* store.file;
    const entries = [...file.presets, ...file.ownModel];
    const records = yield* bots.list.pipe(Effect.orElseSucceed((): ReadonlyArray<BotRecord> => []));
    const held = [
      ...entries.map(({ selection }) => selection),
      ...records.flatMap(({ modelSelection, workerModel }) =>
        workerModel === undefined ? [modelSelection] : [modelSelection, workerModel],
      ),
    ].filter(
      (selection) =>
        selection.instanceId === connectionId &&
        (isModel(selection.model, model) || isModel(model, selection.model)),
    );
    const [first] = held;
    if (first === undefined) return [];
    const named = entries.find(({ selection }) => modelSelectionsEqual(selection, first));
    const isUsed = held.some((selection) => choiceOf(selection).effort === effort);
    return [
      {
        id: model,
        name: named?.modelName ?? modelNameOf(providers, first),
        efforts: effort !== undefined && isUsed ? [effort] : [],
      },
    ];
  });

  const resolve = Effect.fn("AiPresets.resolve")(function* (
    choice: AiModelChoice,
    isNewPreset = false,
  ) {
    const connection = yield* connectionForBots(choice.connectionId);
    const offer = yield* connections
      .models({ connectionId: choice.connectionId, job: "bots" })
      .pipe(Effect.option);
    if (Option.isSome(offer)) {
      const providers = yield* registry.getProviders;
      const held = isNewPreset ? yield* heldModels(choice, providers) : [];
      const resolved =
        resolveChoice(choice, offer.value, providers) ??
        resolveChoice(choice, { models: held, families: [] }, providers);
      if (resolved !== undefined) return resolved;
    }
    const file = yield* store.file;
    const known = [...file.presets, ...file.ownModel].find(
      (entry) =>
        entry.choice.connectionId === choice.connectionId &&
        (choice.model === undefined
          ? entry.choice.family === choice.family
          : entry.selection.model === choice.model),
    );
    return yield* new AiError({
      code: "model_unavailable",
      subject: known?.modelName ?? choice.model ?? choice.family,
      connection: connection.name,
    });
  });

  const save = Effect.fn("AiPresets.save")(function* (request: AiPresetSaveRequest) {
    const file = yield* fileAt(request.revision);
    const name = request.name.trim();
    const old = file.presets.find((preset) => preset.id === request.id);
    if (request.id !== undefined && old === undefined)
      return yield* new AiError({ code: "unknown_item" });
    if (name === "" || (old === undefined && file.presets.length >= PRESETS_MAX))
      return yield* new AiError({ code: "invalid" });
    if (file.presets.some((preset) => preset !== old && sameName(preset.name, name)))
      return yield* new AiError({ code: "name_taken", subject: name });
    // Fallbacks need the gate that holds what a bot on one does.
    if (request.fallbackId !== null) return yield* new AiError({ code: "fallback_invalid" });
    const kept = old !== undefined && sameChoice(old.choice, request.choice);
    const { choice, modelId, modelName, selection } = kept
      ? old
      : yield* resolve(request.choice, old === undefined);
    const sameModel =
      old !== undefined &&
      old.selection.instanceId === selection.instanceId &&
      old.selection.model === selection.model;
    const present = yield* Effect.filter(old?.bots ?? [], (id) =>
      Effect.map(bots.get(ThreadId.make(id)), (bot) => bot !== undefined),
    );
    const moves: AiMoves = {
      bots: sameModel ? 0 : present.length,
      ...(old === undefined || sameModel ? {} : { from: old.modelName, to: modelName }),
      ...(request.choice.effort === undefined || request.choice.effort === choice.effort
        ? {}
        : {
            effortFrom: request.choice.effort,
            ...(choice.effort === undefined ? {} : { effortTo: choice.effort }),
          }),
    };
    if (request.dryRun !== true) {
      const server = (yield* connections.servers).get(choice.connectionId);
      const preset: StoredPreset = {
        id: old?.id ?? newPresetId(file, name),
        name,
        choice,
        modelId,
        modelName,
        fallbackId: null,
        ...allowance(request.unattended ?? (kept && isUnattended(old, server)), server),
        bots: old?.bots ?? [],
        selection,
      };
      yield* commit(request.revision, (current) => ({
        ...current,
        presets:
          old === undefined
            ? [...current.presets, preset]
            : current.presets.map((entry) => (entry.id === old.id ? preset : entry)),
      }));
    }
    return { state: yield* connections.state, moves };
  });

  const remove = Effect.fn("AiPresets.remove")(function* (request: AiPresetRemoveRequest) {
    const file = yield* fileAt(request.revision);
    const preset = file.presets.find((entry) => entry.id === request.id);
    if (preset === undefined) return yield* new AiError({ code: "unknown_item" });
    const users = [
      ...file.presets.filter((entry) => entry.fallbackId === preset.id).map((entry) => entry.name),
      ...(yield* Effect.forEach(preset.bots, (id) => bots.get(ThreadId.make(id)))).flatMap((bot) =>
        bot === undefined ? [] : [bot.name],
      ),
      ...(Object.keys(JOB_NAMES) as ReadonlyArray<keyof AiUsedFor>)
        .filter((job) => file.usedFor[job] === preset.id)
        .map((job) => JOB_NAMES[job]),
    ];
    if (users.length > 0)
      return yield* new AiError({ code: "preset_in_use", subject: users.join(", ") });
    yield* commit(request.revision, (current) => ({
      ...current,
      presets: current.presets.filter((entry) => entry.id !== preset.id),
    }));
    return yield* connections.state;
  });

  const setUsedFor = Effect.fn("AiPresets.setUsedFor")(function* ({
    revision,
    job,
    presetId,
  }: AiUsedForSetRequest) {
    const file = yield* fileAt(revision);
    if (presetId !== null) {
      const preset = file.presets.find((entry) => entry.id === presetId);
      if (preset === undefined) return yield* new AiError({ code: "unknown_item" });
      if (job === "private") {
        const { connections: all } = yield* connections.state;
        const connection = all.find((entry) => entry.id === preset.choice.connectionId);
        if (connection?.place !== "local" || !connection.uses.includes("private"))
          return yield* new AiError({ code: "not_local" });
      }
    }
    yield* commit(revision, (current) =>
      current.usedFor[job] === presetId
        ? current
        : { ...current, usedFor: { ...current.usedFor, [job]: presetId } },
    );
    return yield* connections.state;
  });

  const setBotModel = Effect.fn("AiPresets.setBotModel")(function* (request: AiBotModelRequest) {
    const file = yield* fileAt(request.revision);
    const bot = yield* bots.get(ThreadId.make(request.threadId));
    if (bot === undefined) return yield* new AiError({ code: "unknown_item" });
    if (request.presetId !== null) {
      const preset = file.presets.find((entry) => entry.id === request.presetId);
      if (preset === undefined) return yield* new AiError({ code: "unknown_item" });
      yield* connectionForBots(preset.choice.connectionId);
      yield* commit(request.revision, (current) => onPreset(current, bot.threadId, preset.id));
      return yield* connections.state;
    }
    if (request.choice === undefined) return yield* new AiError({ code: "invalid" });
    const old = file.ownModel.find((own) => own.threadId === bot.threadId);
    const kept = old !== undefined && sameChoice(old.choice, request.choice);
    const resolved = kept ? old : yield* resolve(request.choice);
    const server = (yield* connections.servers).get(resolved.choice.connectionId);
    const own: StoredOwnModel = {
      threadId: bot.threadId,
      choice: resolved.choice,
      modelName: resolved.modelName,
      ...allowance(request.unattended ?? (kept && isUnattended(old, server)), server),
      selection: resolved.selection,
    };
    yield* commit(request.revision, (current) => onOwnModel(current, own));
    return yield* connections.state;
  });

  const refresh = Effect.fn("AiPresets.refresh")(function* () {
    const file = yield* store.file;
    const used = new Set(
      [...file.presets, ...file.ownModel].map((entry) => entry.choice.connectionId),
    );
    const offers = new Map<string, Offer>();
    yield* Effect.forEach(
      used,
      (connectionId) =>
        Effect.all([
          connections.models({ connectionId, job: "bots" }),
          connections.isNewer(connectionId),
        ]).pipe(
          Effect.map(([offer, isNewer]) => offers.set(connectionId, { ...offer, isNewer })),
          Effect.ignore,
        ),
      { concurrency: "unbounded", discard: true },
    );
    if (offers.size === 0) return;
    const providers = yield* registry.getProviders;
    yield* change((current) => {
      const presets = current.presets.map((preset) =>
        followed(preset, offers, providers, (entry, { modelId, selection }) => ({
          ...entry,
          modelId,
          selection,
        })),
      );
      const ownModel = current.ownModel.map((own) =>
        followed(own, offers, providers, (entry, { selection }) => ({ ...entry, selection })),
      );
      return presets.every((preset, index) => preset === current.presets[index]) &&
        ownModel.every((own, index) => own === current.ownModel[index])
        ? current
        : { ...current, presets, ownModel };
    }).pipe(Effect.andThen(settle()), moving.withPermit, Effect.uninterruptible);
  });

  const handEdit = Effect.fn("AiPresets.handEdit")(function* <A, E, R>(
    threadId: ThreadId,
    input: HandEdit,
    apply: (selection: ModelSelection) => Effect.Effect<A, E, R>,
  ) {
    const file = yield* store.file;
    const preset = presetOf(file, threadId);
    const bot = yield* bots.get(threadId);
    // An older page fills in a template's model by itself, so the same template is no new choice.
    const sameTemplate =
      preset !== undefined &&
      input.modelTemplate !== undefined &&
      input.modelTemplate !== "lead" &&
      input.modelTemplate === bot?.modelTemplate;
    const selection = sameTemplate && bot ? bot.modelSelection : input.modelSelection;
    const result = yield* apply(selection);
    const stays = [bot?.modelSelection, preset?.selection].some(
      (known) => known !== undefined && modelSelectionsEqual(known, selection),
    );
    if (!stays) {
      const own = ownModelOf(
        { threadId, modelSelection: selection },
        yield* registry.getProviders,
        NOT_ALLOWED,
      );
      yield* change((current) => onOwnModel(current, own));
    }
    yield* settle();
    return result;
  }, moving.withPermit);

  const presetWhere = (find: (file: AiFile) => StoredPreset | undefined) =>
    Effect.map(store.file, find);

  yield* Effect.gen(function* () {
    const all = yield* bots.list;
    const providers = yield* registry.getProviders;
    const servers = yield* connections.servers;
    yield* change((file) =>
      matchBots(
        file.presetsImported === true ? file : importBots(file, all, providers, servers),
        all,
        providers,
      ),
    );
    yield* settle();
  }).pipe(Effect.ignore({ log: true }), moving.withPermit);

  yield* threads.streamDomainEvents.pipe(
    Stream.filter(
      (event) => event.type === "run.updated" && Threads.isTerminalRunStatus(event.payload.status),
    ),
    Stream.runForEach(() => settle().pipe(moving.withPermit)),
    Effect.forkScoped,
  );
  yield* Stream.merge(Stream.make(undefined), connections.changes).pipe(
    // Signals that come during a look become one more look.
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.runForEach(() => refresh()),
    Effect.forkScoped,
  );

  return {
    save,
    remove,
    setUsedFor,
    setBotModel,
    chosenFor: (job) =>
      presetWhere((file) => file.presets.find((preset) => preset.id === file.usedFor[job])),
    forTemplate: (template) =>
      presetWhere((file) =>
        file.presets.find((preset) => preset.id === TEMPLATE_PRESETS[template]),
      ),
    of: (threadId) => presetWhere((file) => presetOf(file, threadId)),
    clearNightly: change((file) =>
      file.usedFor.nightly === null
        ? file
        : { ...file, usedFor: { ...file.usedFor, nightly: null } },
    ),
    first: Effect.fn("AiPresets.first")(function* (wanted) {
      const { choice, modelId, modelName, selection } = yield* resolve(wanted);
      const made = (file: AiFile) =>
        file.presets.find(
          (preset) => sameName(preset.name, SMART.name) && sameChoice(preset.choice, choice),
        );
      yield* commit(null, (file) => {
        if (made(file) !== undefined) return file;
        const name = free(
          SMART.name,
          (candidate) => file.presets.some((preset) => sameName(preset.name, candidate)),
          " ",
        );
        const preset: StoredPreset = {
          id: newPresetId(file, name),
          name,
          choice,
          modelId,
          modelName,
          fallbackId: null,
          unattended: false,
          bots: [],
          selection,
        };
        return { ...file, presets: [...file.presets, preset] };
      });
      const file = yield* store.file;
      const preset = file.presets.findLast((entry) => sameChoice(entry.choice, choice));
      return preset ?? (yield* new AiError({ code: "invalid" }));
    }),
    join: (threadId, presetId) =>
      change((file) => onPreset(file, threadId, presetId)).pipe(
        Effect.andThen(settle()),
        moving.withPermit,
        Effect.uninterruptible,
      ),
    created: Effect.fn("AiPresets.created")(function* (bot) {
      const providers = yield* registry.getProviders;
      yield* change((file) => {
        const preset =
          bot.modelTemplate === "lead"
            ? undefined
            : [file.usedFor.newBots, bot.modelTemplate && TEMPLATE_PRESETS[bot.modelTemplate]]
                .map((id) => file.presets.find((entry) => entry.id === id))
                .find(
                  (entry) => entry && modelSelectionsEqual(entry.selection, bot.modelSelection),
                );
        return preset === undefined
          ? onOwnModel(file, ownModelOf(bot, providers, NOT_ALLOWED))
          : onPreset(file, bot.threadId, preset.id);
      });
    }, moving.withPermit),
    handEdit,
    forget: (threadId) =>
      change((file) => withoutBots(file, (id) => id === threadId)).pipe(moving.withPermit),
  } satisfies AiPresetsShape;
});

export const layer = Layer.effect(AiPresets, make);
