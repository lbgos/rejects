import type {
  AiCompleteAnswer,
  AiCompleteRequest,
  AiConnectionRemoveRequest,
  AiConnectionSaveAnswer,
  AiConnectionSaveRequest,
  AiModels,
  AiModelsRequest,
  AiSignInAnswer,
  AiSignInRequest,
  AiState,
  AiTestAnswer,
  AiTestRequest,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import type {
  AiChangedElsewhereError,
  AiStoreUnreadableError,
  AiStoreWriteError,
} from "./AiStore.ts";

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
    }
  }
}

/** One connection's server, fixed at the address that was checked when it was opened. */
export interface AiReach {
  readonly connectionId: string;
  readonly name: string;
  readonly place: "local" | "cloud";
  /** What the server speaks: Anthropic messages or OpenAI chat completions. */
  readonly api: "anthropic" | "openai";
  /**
   * Sends a request whose URL is a path such as `/v1/models`. The key is added here, and only for
   * the server it was entered for. No redirect is followed and no proxy is used.
   */
  readonly execute: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<
    HttpClientResponse.HttpClientResponse,
    AiError | HttpClientError.HttpClientError
  >;
}

type AiWriteError = AiError | AiChangedElsewhereError | AiStoreUnreadableError | AiStoreWriteError;

/** The person's connections to AI providers. A connection is a provider instance or text generator. */
export class AiConnections extends Context.Service<
  AiConnections,
  {
    readonly state: Effect.Effect<AiState>;
    readonly test: (request: AiTestRequest) => Effect.Effect<AiTestAnswer, AiError>;
    readonly models: (request: AiModelsRequest) => Effect.Effect<AiModels, AiError>;
    readonly save: (
      request: AiConnectionSaveRequest,
    ) => Effect.Effect<AiConnectionSaveAnswer, AiWriteError>;
    readonly remove: (request: AiConnectionRemoveRequest) => Effect.Effect<AiState, AiWriteError>;
    readonly signIn: (request: AiSignInRequest) => Effect.Effect<AiSignInAnswer, AiError>;
    readonly complete: (request: AiCompleteRequest) => Effect.Effect<AiCompleteAnswer, AiError>;
    /** `localOnly` fails with `not_local` unless the connection counts as Local right now. */
    readonly open: (
      connectionId: string,
      options: { readonly localOnly: boolean },
    ) => Effect.Effect<AiReach, AiError>;
  }
>()("t3/ai/AiConnections") {}
