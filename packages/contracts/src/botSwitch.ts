import * as Schema from "effect/Schema";
import { AuthSettingsWriteScope } from "./auth.ts";

const Revision = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const Time = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/),
  Schema.makeFilter((value) => Number.isFinite(Date.parse(value)) || "Not a time"),
);

export const BotSwitchRequest = Schema.Struct({
  enabled: Schema.Boolean,
  revision: Revision.check(Schema.isGreaterThanOrEqualTo(1)),
  changedAt: Time,
});
export type BotSwitchRequest = typeof BotSwitchRequest.Type;

export const BotSwitchAnswer = Schema.Struct({
  enabled: Schema.Boolean,
  revision: Revision,
  /** False: saved, and bot work is still stopping. The same request again waits for it. */
  applied: Schema.Boolean,
});
export type BotSwitchAnswer = typeof BotSwitchAnswer.Type;

export const BOT_SWITCH_ENDPOINT = {
  path: "/api/bots/switch",
  payload: BotSwitchRequest,
  success: BotSwitchAnswer,
  scope: AuthSettingsWriteScope,
} as const;

export const BOTS_OFF_MESSAGE = "Bots are off.";

/** Read without a sign-in, so it never carries anything private. */
export const SuperlabCapability = Schema.Struct({
  contract: Schema.Int,
  features: Schema.Array(Schema.String),
  /** The last switch fully in force; 0 when none was ever set. */
  switchRevision: Revision,
  switchEnabled: Schema.Boolean,
  switchChangedAt: Schema.NullOr(Time),
  aiRevision: Schema.optionalKey(Revision),
});
export type SuperlabCapability = typeof SuperlabCapability.Type;
