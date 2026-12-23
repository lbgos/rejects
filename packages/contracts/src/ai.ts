import * as Schema from "effect/Schema";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "./auth.ts";

const text = (minimum: number, maximum: number) =>
  Schema.String.check(Schema.isMinLength(minimum), Schema.isMaxLength(maximum));
const list = <S extends Schema.Top>(item: S, maximum: number) =>
  Schema.Array(item).check(Schema.isMaxLength(maximum));

export const AiRevision = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
/** A connection's id is the id of the provider instance or text generator behind it. */
export const AiConnectionId = text(1, 64);
const PresetId = text(1, 64);
const BotThreadId = text(1, 200);
const ModelId = text(1, 200);
const ModelName = text(1, 120);
const FamilyId = text(1, 40);
const Effort = text(1, 40);

export const AiConnectionKind = Schema.Literals(["claude", "chatgpt", "key", "server"]);
export type AiConnectionKind = typeof AiConnectionKind.Type;
export const AiService = Schema.Literals(["anthropic", "openai", "openrouter", "custom"]);
export type AiService = typeof AiService.Type;
export const AiJob = Schema.Literals([
  "bots",
  "ask",
  "sorting",
  "private",
  "listen",
  "speak",
  "realtime",
]);
export type AiJob = typeof AiJob.Type;
export const AiConnectionState = Schema.Literals([
  "ready",
  "signed_in",
  "signed_out",
  "key_rejected",
  "unreachable",
  "unchecked",
]);
export type AiConnectionState = typeof AiConnectionState.Type;

const AiConnection = Schema.Struct({
  id: AiConnectionId,
  kind: AiConnectionKind,
  service: Schema.optionalKey(AiService),
  name: text(1, 60),
  /** `local` only when the person said so and every address behind the name is private. */
  place: Schema.Literals(["local", "cloud"]),
  placeStated: Schema.Boolean,
  address: Schema.optionalKey(text(1, 300)),
  managedBy: Schema.optionalKey(Schema.Literals(["local_models", "server_config"])),
  keySetAt: Schema.optionalKey(Schema.String),
  state: AiConnectionState,
  detail: Schema.optionalKey(text(1, 200)),
  uses: list(AiJob, 8),
  usedBy: list(Schema.String, 200),
});
export type AiConnection = typeof AiConnection.Type;

/** A model on one connection: the newest of a family, or one pinned model. */
export const AiModelChoice = Schema.Struct({
  connectionId: AiConnectionId,
  family: Schema.optionalKey(FamilyId),
  model: Schema.optionalKey(ModelId),
  effort: Schema.optionalKey(Effort),
}).check(
  Schema.makeFilter(
    ({ family, model }) =>
      (family === undefined) !== (model === undefined) || "Needs either a family or a model",
  ),
);
export type AiModelChoice = typeof AiModelChoice.Type;

export const AiPreset = Schema.Struct({
  id: PresetId,
  name: text(1, 60),
  choice: AiModelChoice,
  modelId: ModelId,
  modelName: ModelName,
  fallbackId: Schema.NullOr(PresetId),
  unattended: Schema.Boolean,
  bots: list(BotThreadId, 200),
});
export type AiPreset = typeof AiPreset.Type;

export const AiOwnModel = Schema.Struct({
  threadId: BotThreadId,
  choice: AiModelChoice,
  modelName: ModelName,
  unattended: Schema.Boolean,
});

export const AiUsedFor = Schema.Struct({
  newBots: Schema.NullOr(PresetId),
  sorting: Schema.NullOr(PresetId),
  nightly: Schema.NullOr(PresetId),
  voice: Schema.NullOr(PresetId),
  private: Schema.NullOr(PresetId),
});
export type AiUsedFor = typeof AiUsedFor.Type;

export const AiVoiceSlot = Schema.Struct({
  connectionId: AiConnectionId,
  model: ModelId,
  voice: Schema.optionalKey(text(1, 100)),
});

export const AiState = Schema.Struct({
  revision: AiRevision,
  connections: list(AiConnection, 50),
  presets: list(AiPreset, 50),
  ownModel: list(AiOwnModel, 200),
  usedFor: AiUsedFor,
  speak: Schema.NullOr(AiVoiceSlot),
  realtime: Schema.NullOr(AiVoiceSlot),
});
export type AiState = typeof AiState.Type;

const AiModel = Schema.Struct({
  id: ModelId,
  name: ModelName,
  /** Lowest first; empty when the model has no levels to choose. */
  efforts: list(Effort, 10),
  voices: Schema.optionalKey(list(Schema.String, 200)),
});
export type AiModel = typeof AiModel.Type;

const AiFamily = Schema.Struct({
  family: FamilyId,
  name: ModelName,
  modelId: ModelId,
  modelName: ModelName,
});
export type AiFamily = typeof AiFamily.Type;

export const AiModels = Schema.Struct({
  models: list(AiModel, 500),
  families: list(AiFamily, 20),
});
export type AiModels = typeof AiModels.Type;

export const AiModelsRequest = Schema.Struct({ connectionId: AiConnectionId, job: AiJob });
export type AiModelsRequest = typeof AiModelsRequest.Type;

const Address = text(1, 300);
const Key = text(1, 4096);

export const AiTestRequest = Schema.Struct({
  connectionId: Schema.optionalKey(AiConnectionId),
  kind: Schema.optionalKey(Schema.Literals(["key", "server"])),
  service: Schema.optionalKey(AiService),
  address: Schema.optionalKey(Address),
  key: Schema.optionalKey(Key),
});
export type AiTestRequest = typeof AiTestRequest.Type;

export const AiTestAnswer = Schema.Struct({
  /** A public address is always Cloud, so the person is not asked. */
  placeFixed: Schema.Boolean,
  /** `left_out`: the stored key belongs to another server. `not_checked`: it answers without one. */
  keyState: Schema.Literals(["none", "left_out", "accepted", "not_checked"]),
  warning: Schema.optionalKey(Schema.Literal("not_encrypted")),
  ...AiModels.fields,
});
export type AiTestAnswer = typeof AiTestAnswer.Type;

export const AiConnectionSaveRequest = Schema.Struct({
  revision: AiRevision,
  id: Schema.optionalKey(AiConnectionId),
  kind: AiConnectionKind,
  service: Schema.optionalKey(AiService),
  name: text(1, 60),
  address: Schema.optionalKey(Address),
  /** Missing: as it was, if it is still the same server. */
  key: Schema.optionalKey(Key),
  /** Null: nothing chosen. Missing: as it was, if it is still the same server. */
  ownHardware: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  managedBy: Schema.optionalKey(Schema.Literal("local_models")),
});
export type AiConnectionSaveRequest = typeof AiConnectionSaveRequest.Type;

export const AiConnectionSaveAnswer = Schema.Struct({
  state: AiState,
  dropped: list(Schema.Literals(["key", "place", "unattended"]), 3),
});
export type AiConnectionSaveAnswer = typeof AiConnectionSaveAnswer.Type;

export const AiConnectionRemoveRequest = Schema.Struct({
  revision: AiRevision,
  id: AiConnectionId,
  managedBy: Schema.optionalKey(Schema.Literal("local_models")),
});
export type AiConnectionRemoveRequest = typeof AiConnectionRemoveRequest.Type;

export const AiSignInRequest = Schema.Struct({
  connectionId: AiConnectionId,
  action: Schema.Literals(["start", "check", "cancel", "sign_out"]),
});
export type AiSignInRequest = typeof AiSignInRequest.Type;

export const AiSignInAnswer = Schema.Struct({
  phase: Schema.Literals(["signed_out", "waiting", "signed_in"]),
  url: Schema.optionalKey(text(1, 2000)),
  code: Schema.optionalKey(text(1, 64)),
  expiresAt: Schema.optionalKey(Schema.String),
  /** Typed into a Terminal by the app and run only by the person, so it is one plain line. */
  command: Schema.optionalKey(text(1, 300).check(Schema.isPattern(/^[\x20-\x7e]+$/))),
  runAs: Schema.optionalKey(text(1, 32)),
});
export type AiSignInAnswer = typeof AiSignInAnswer.Type;

export const AiCompleteRequest = Schema.Struct({
  choice: AiModelChoice,
  system: text(0, 16_000),
  text: text(1, 32_000),
  /** The answer must be a JSON object. */
  json: Schema.Boolean,
  localOnly: Schema.optionalKey(Schema.Boolean),
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 30_000 })),
});
export type AiCompleteRequest = typeof AiCompleteRequest.Type;

export const AiCompleteAnswer = Schema.Struct({
  text: text(0, 64_000),
  modelName: ModelName,
});
export type AiCompleteAnswer = typeof AiCompleteAnswer.Type;

export const AiPresetSaveRequest = Schema.Struct({
  revision: AiRevision,
  id: Schema.optionalKey(PresetId),
  name: text(1, 60),
  choice: AiModelChoice,
  fallbackId: Schema.NullOr(PresetId),
  /** Missing: as it was, and false when the choice is new. */
  unattended: Schema.optionalKey(Schema.Boolean),
  /** Says what would happen and saves nothing. */
  dryRun: Schema.optionalKey(Schema.Boolean),
});
export type AiPresetSaveRequest = typeof AiPresetSaveRequest.Type;

const AiMoves = Schema.Struct({
  bots: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 200 })),
  from: Schema.optionalKey(ModelName),
  to: Schema.optionalKey(ModelName),
  /** Only when the new model lacks the level asked for; without `effortTo` it has no levels. */
  effortFrom: Schema.optionalKey(Effort),
  effortTo: Schema.optionalKey(Effort),
});
export type AiMoves = typeof AiMoves.Type;

export const AiPresetSaveAnswer = Schema.Struct({ state: AiState, moves: AiMoves });
export type AiPresetSaveAnswer = typeof AiPresetSaveAnswer.Type;

export const AiPresetRemoveRequest = Schema.Struct({ revision: AiRevision, id: PresetId });
export type AiPresetRemoveRequest = typeof AiPresetRemoveRequest.Type;

export const AiUsedForSetRequest = Schema.Struct({
  revision: AiRevision,
  job: Schema.Literals(["newBots", "sorting", "nightly", "voice", "private"]),
  presetId: Schema.NullOr(PresetId),
});
export type AiUsedForSetRequest = typeof AiUsedForSetRequest.Type;

export const AiBotModelRequest = Schema.Struct({
  revision: AiRevision,
  threadId: BotThreadId,
  /** Null: the bot's own model, which `choice` names. */
  presetId: Schema.NullOr(PresetId),
  choice: Schema.optionalKey(AiModelChoice),
  unattended: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter(
    ({ presetId, choice }) =>
      presetId !== null || choice !== undefined || "Needs a preset or a choice",
  ),
);
export type AiBotModelRequest = typeof AiBotModelRequest.Type;

export const AI_ENDPOINTS = {
  state: {
    path: "/api/ai/state",
    payload: Schema.Struct({}),
    success: AiState,
    scope: AuthOrchestrationReadScope,
  },
  test: {
    path: "/api/ai/test",
    payload: AiTestRequest,
    success: AiTestAnswer,
    scope: AuthSettingsWriteScope,
  },
  models: {
    path: "/api/ai/models",
    payload: AiModelsRequest,
    success: AiModels,
    scope: AuthOrchestrationReadScope,
  },
  saveConnection: {
    path: "/api/ai/connections/save",
    payload: AiConnectionSaveRequest,
    success: AiConnectionSaveAnswer,
    scope: AuthSettingsWriteScope,
  },
  removeConnection: {
    path: "/api/ai/connections/remove",
    payload: AiConnectionRemoveRequest,
    success: AiState,
    scope: AuthSettingsWriteScope,
  },
  signIn: {
    path: "/api/ai/sign-in",
    payload: AiSignInRequest,
    success: AiSignInAnswer,
    scope: AuthSettingsWriteScope,
  },
  complete: {
    path: "/api/ai/complete",
    payload: AiCompleteRequest,
    success: AiCompleteAnswer,
    scope: AuthOrchestrationOperateScope,
  },
  savePreset: {
    path: "/api/ai/presets/save",
    payload: AiPresetSaveRequest,
    success: AiPresetSaveAnswer,
    scope: AuthSettingsWriteScope,
  },
  removePreset: {
    path: "/api/ai/presets/remove",
    payload: AiPresetRemoveRequest,
    success: AiState,
    scope: AuthSettingsWriteScope,
  },
  setUsedFor: {
    path: "/api/ai/used-for/set",
    payload: AiUsedForSetRequest,
    success: AiState,
    scope: AuthSettingsWriteScope,
  },
  setBotModel: {
    path: "/api/ai/bot-model",
    payload: AiBotModelRequest,
    success: AiState,
    scope: AuthSettingsWriteScope,
  },
} as const;
