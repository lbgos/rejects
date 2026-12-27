import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

/**
 * The model and the one address a private chat uses from open to close. A header or path that
 * Node can't send, such as a key with a line break, reads as a server that does not answer.
 */
export interface PrivateTarget {
  readonly connectionId: string;
  /** Shown to the person, at most 60 characters. */
  readonly connectionName: string;
  /** Shown to the person, at most 120 characters. */
  readonly modelName: string;
  /** The model's id at the server, exactly as its model list has it. */
  readonly model: string;
  /** Whether a name in the server's list means `model`; a list may write it another way. */
  readonly isChosen: (listed: string) => boolean;
  /** The person said it runs on their own hardware, and the address is private; `open` checks the address again. */
  readonly local: boolean;
  readonly pictures: boolean;
  readonly scheme: "http" | "https";
  /** As the person wrote it, for the Host header and the certificate; never looked up again. */
  readonly host: string;
  readonly port: number;
  /** The IP address `host` had when it was checked. */
  readonly address: string;
  /** What comes before `/chat/completions` and `/models`, such as `/v1`; no slash at the end. */
  readonly basePath: string;
  readonly key: Redacted.Redacted<string> | undefined;
  /** The chosen model's own settings, in the names the request uses. Nothing else is sent. */
  readonly sampling: {
    readonly temperature?: number;
    readonly top_p?: number;
    readonly top_k?: number;
    readonly min_p?: number;
    readonly repetition_penalty?: number;
    readonly presence_penalty?: number;
  };
  /** Must not be a value that switches the reasoning off, such as `none`. */
  readonly reasoningEffort: string | undefined;
  /**
   * False once the connection was edited in any way, removed, or is no longer Local since the
   * target was read. Choosing another model for private chat does not count. Must not throw: that
   * ends the watch on `changes`, and an edit would no longer cut off a running answer.
   */
  readonly stillHolds: Effect.Effect<boolean>;
}

/** Something is chosen, but there is no address to talk to. */
export class PrivateTargetError extends Schema.TaggedError<PrivateTargetError>()(
  "PrivateTargetError",
  { reason: Schema.Literals(["not_local", "down"]), connectionName: Schema.String },
) {}

/** Where private chat gets its model. */
export class PrivateModel extends Context.Service<
  PrivateModel,
  {
    /** Used for → Private chat, as it is now; undefined when nothing is chosen. */
    readonly chosen: Effect.Effect<PrivateTarget | undefined, PrivateTargetError>;
    /** False also while no voice is chosen. */
    readonly speakLocal: Effect.Effect<boolean>;
    /** Emits after an edit of any connection, once `stillHolds` can see it. Must never end or fail. */
    readonly changes: Stream.Stream<void>;
  }
>()("t3/privateChat/PrivateModel") {}
