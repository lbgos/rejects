import {
  type AiModelChoice,
  type AiModels,
  type ModelSelection,
  type ProviderOptionSelection,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { findModel, shortModelName } from "./modelApi.ts";

/** Each driver names its reasoning control its own way. */
const EFFORT_OPTION_IDS: ReadonlySet<string> = new Set([
  "effort",
  "reasoningEffort",
  "reasoning",
  "reasoning_effort",
  "thinking_level",
  "variant",
]);

const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/** The nearest level the model has, the lower one on a tie; undefined when none compares. */
const nearestEffort = (wanted: string, offered: ReadonlyArray<string>): string | undefined => {
  if (offered.includes(wanted)) return wanted;
  const from = LEVELS.indexOf(wanted);
  if (from < 0) return undefined;
  return offered
    .map((level) => ({ level, rank: LEVELS.indexOf(level) }))
    .filter(({ rank }) => rank >= 0)
    .toSorted((a, b) => Math.abs(a.rank - from) - Math.abs(b.rank - from) || a.rank - b.rank)[0]
    ?.level;
};

const isEffort = (option: ProviderOptionSelection) => EFFORT_OPTION_IDS.has(option.id);

const effortOf = (selection: ModelSelection): string | undefined => {
  const value = selection.options?.find(isEffort)?.value;
  return typeof value === "string" ? value : undefined;
};

/** A model as a person would choose it. Options a choice has no word for stay with the bot. */
export const choiceOf = (selection: ModelSelection): AiModelChoice => {
  const effort = effortOf(selection);
  return {
    connectionId: selection.instanceId,
    model: selection.model,
    ...(effort === undefined ? {} : { effort }),
  };
};

/** Whether a choice can say everything this selection does. */
export const isPlainSelection = (selection: ModelSelection) =>
  (selection.options ?? []).every(isEffort);

export const sameChoice = (a: AiModelChoice, b: AiModelChoice) =>
  a.connectionId === b.connectionId &&
  a.family === b.family &&
  a.model === b.model &&
  a.effort === b.effort;

const servedModel = (
  providers: ReadonlyArray<ServerProvider>,
  selection: Pick<ModelSelection, "instanceId" | "model">,
) =>
  providers
    .find((provider) => provider.instanceId === selection.instanceId)
    ?.models.find((model) => model.slug === selection.model);

/** As the connection's list names it: another name would be corrected later, as one more revision. */
export const modelNameOf = (
  providers: ReadonlyArray<ServerProvider>,
  selection: Pick<ModelSelection, "instanceId" | "model">,
): string => shortModelName(servedModel(providers, selection)?.name ?? selection.model);

const effortOptionId = (
  providers: ReadonlyArray<ServerProvider>,
  selection: Pick<ModelSelection, "instanceId" | "model">,
): string =>
  servedModel(providers, selection)?.capabilities?.optionDescriptors?.find(
    (descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" || EFFORT_OPTION_IDS.has(descriptor.id)),
  )?.id ?? "effort";

export interface ResolvedChoice {
  /** As asked for, on a level the model has. */
  readonly choice: AiModelChoice;
  readonly modelId: string;
  readonly modelName: string;
  readonly selection: ModelSelection;
}

/** What a choice means on a connection that offers `offer`; undefined when it lacks the model. */
export const resolveChoice = (
  { effort: wanted, ...rest }: AiModelChoice,
  offer: AiModels,
  providers: ReadonlyArray<ServerProvider>,
): ResolvedChoice | undefined => {
  const id = rest.model ?? offer.families.find((family) => family.family === rest.family)?.modelId;
  const model = id === undefined ? undefined : findModel(offer.models, id);
  if (model === undefined) return undefined;
  const effort = wanted === undefined ? undefined : nearestEffort(wanted, model.efforts);
  const runs = { instanceId: ProviderInstanceId.make(rest.connectionId), model: model.id };
  return {
    choice: {
      ...rest,
      ...(rest.model === undefined ? {} : { model: model.id }),
      ...(effort === undefined ? {} : { effort }),
    },
    modelId: model.id,
    modelName: model.name,
    selection: {
      ...runs,
      ...(effort === undefined
        ? {}
        : { options: [{ id: effortOptionId(providers, runs), value: effort }] }),
    },
  };
};
