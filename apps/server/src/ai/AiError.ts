import * as Schema from "effect/Schema";

const AiErrorCode = Schema.Literals([
  "invalid",
  "unknown_item",
  "name_taken",
  "busy",
  "address_invalid",
  "address_insecure",
  "managed_elsewhere",
  "connection_in_use",
  "sign_in_expired",
  "sign_in_failed",
  "key_rejected",
  "connection_refused",
  "connection_timeout",
  "wrong_api",
  "not_local",
  "model_unavailable",
  "model_down",
  "preset_in_use",
  "cannot_run_bots",
  "fallback_invalid",
]);
export type AiErrorCode = typeof AiErrorCode.Type;

/**
 * A failure the person sees. It has no cause on purpose: an HTTP client's error carries the whole
 * request, key included. `subject` is what the text names: a connection, a model, an address.
 */
export class AiError extends Schema.TaggedError<AiError>()("AiError", {
  code: AiErrorCode,
  subject: Schema.optional(Schema.String),
  connection: Schema.optional(Schema.String),
}) {
  override get message(): string {
    const subject = this.subject ?? "";
    switch (this.code) {
      case "invalid":
        return "Something here is not valid. Check it and try again.";
      case "unknown_item":
        return "This no longer exists.";
      case "name_taken":
        return `There is already one called ${subject}.`;
      case "busy":
        return "Busy right now. Try again in a moment.";
      case "address_invalid":
        return "This is not a web address.";
      case "address_insecure":
        return "Use https. The key would cross the internet unencrypted.";
      case "managed_elsewhere":
        return "This address is managed elsewhere. Change it there.";
      case "connection_in_use":
      case "preset_in_use":
        return `Still used by ${subject}. Change that first.`;
      case "sign_in_expired":
        return "The code expired. Start again.";
      case "sign_in_failed":
        return "Sign-in did not finish. Start again.";
      case "key_rejected":
        return "Key rejected. Part of it may be missing.";
      case "connection_refused":
        return `Connection refused. Nothing is listening on port ${subject}.`;
      case "connection_timeout":
        return `${subject} did not answer.`;
      case "wrong_api":
        return "Something answered, but it is not a model server.";
      case "not_local":
        return "Choose a model on your own hardware.";
      case "model_unavailable":
        return `${subject} is not available on ${this.connection ?? ""}.`;
      case "model_down":
        return `${subject} is not answering.`;
      case "cannot_run_bots":
        return `${subject} can't run bots yet.`;
      case "fallback_invalid":
        return "A preset can't fall back to itself.";
    }
  }
}
