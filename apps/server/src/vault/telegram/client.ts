/**
 * The one file that calls Telegram: twelve mtcute methods and no raw call (`client.test.ts` pins
 * them). Everything leaves as plain data. Chats are marked numeric ids, which mtcute resolves from
 * the session's peer cache; a string would make it look up a username.
 */
import type { TgChatKind } from "@t3tools/contracts";
import {
  DeleteMessageUpdate,
  type Dialog,
  Message,
  MtPeerNotFoundError,
  networkMiddlewares,
  type Peer,
  type User,
} from "@mtcute/core";
import { BaseTelegramClient } from "@mtcute/core/client.js";
import {
  checkPassword,
  getHistory,
  getMe,
  getMessages,
  iterDialogs,
  logOut,
  readHistory,
  sendCode,
  sendText,
  sendTyping,
  signIn,
  signInQr,
} from "@mtcute/core/methods.js";
import { faultOf, isTgFault, type TgFault, tgFault } from "./limits.ts";
import { sessionStorage } from "./nodeSqlite.ts";
import { NodeCryptoProvider, sendRandomId, tcpTransport, vaultPlatform } from "./platform.ts";

export interface TgUser {
  readonly id: number;
  readonly name: string;
  readonly username: string | null;
  readonly phone: string | null;
}

export interface TgDialogInfo {
  readonly chatId: number;
  readonly kind: TgChatKind;
  readonly title: string;
  readonly members: number | null;
  readonly lastAt: number | null;
  /** A broadcast channel, gigagroup or forum: nobody answers there. */
  readonly capped: boolean;
  readonly bot: boolean;
  readonly self: boolean;
}

export interface TgMessage {
  readonly chatId: number;
  readonly messageId: number;
  readonly at: number;
  readonly outgoing: boolean;
  readonly senderId: number;
  readonly senderName: string;
  readonly text: string;
  readonly media: string | null;
  readonly replyTo: number | null;
  readonly mentioned: boolean;
  readonly edited: boolean;
  readonly forwarded: boolean;
}

export type TgUpdate =
  | { readonly type: "message"; readonly message: TgMessage }
  | {
      readonly type: "deleted";
      readonly chatId: number | null;
      readonly messageIds: ReadonlyArray<number>;
    };

export interface TgSentCode {
  readonly hash: string;
  readonly via: "app" | "sms" | "other";
  readonly length: number;
}

/** `before` pages back from a message id; `minId` pages forward from one, oldest first. */
export interface TgHistoryQuery {
  readonly limit: number;
  readonly before?: number | undefined;
  readonly minId?: number | undefined;
}

/** Every method rejects with a `TgFault`. */
export interface TgClient {
  readonly signInQr: (input: {
    readonly onUrl: (url: string, expiresAt: number) => void;
    readonly password: () => Promise<string>;
    readonly onWrongPassword: () => void;
    readonly signal: AbortSignal;
  }) => Promise<TgUser>;
  readonly sendCode: (phone: string, signal: AbortSignal) => Promise<TgSentCode>;
  readonly signIn: (input: {
    readonly phone: string;
    readonly hash: string;
    readonly code: string;
    readonly signal: AbortSignal;
  }) => Promise<TgUser>;
  readonly checkPassword: (password: string, signal: AbortSignal) => Promise<TgUser>;
  readonly logOut: () => Promise<void>;
  readonly dialogs: () => Promise<ReadonlyArray<TgDialogInfo>>;
  readonly history: (chatId: number, query: TgHistoryQuery) => Promise<ReadonlyArray<TgMessage>>;
  /** One message, or null when it is gone. */
  readonly message: (chatId: number, messageId: number) => Promise<TgMessage | null>;
  readonly markRead: (chatId: number, maxId: number) => Promise<void>;
  readonly typing: (chatId: number) => Promise<void>;
  /** Text only; `replyTo` quotes that message. Resolves to the new message's id. */
  /** `sendKey` fixes the message's random id, so a resend of a landed message is refused. */
  readonly sendText: (
    chatId: number,
    text: string,
    replyTo: number | null,
    sendKey: string,
  ) => Promise<number>;
  /** Resumes the stored session and starts delivering updates. */
  readonly listen: (
    onUpdate: (update: TgUpdate) => void,
    onFault: (fault: TgFault) => void,
  ) => Promise<TgUser>;
  readonly close: () => Promise<void>;
}

export interface TgClientOptions {
  readonly sessionFile: string;
  readonly apiId: number;
  readonly apiHash: string;
  readonly appVersion: string;
  readonly log: (line: string) => void;
}

export type TgClientFactory = (options: TgClientOptions) => Promise<TgClient>;

const toFault = (error: unknown): TgFault => {
  if (isTgFault(error)) return error;
  if (error instanceof MtPeerNotFoundError)
    return tgFault("peer_missing", "That chat is not in this account's list.");
  const rpc = error as { readonly text?: unknown; readonly seconds?: unknown };
  if (error instanceof Error && typeof rpc.text === "string")
    return faultOf(rpc.text, typeof rpc.seconds === "number" ? rpc.seconds : undefined);
  return tgFault("failed", error instanceof Error ? error.message : String(error));
};

const guard = <A>(promise: Promise<A>) =>
  promise.catch((error: unknown) => {
    throw toFault(error);
  });

const userOf = (user: User): TgUser => ({
  id: user.id,
  name: user.displayName,
  username: user.username,
  phone: user.phoneNumber,
});

const CAPPED_TYPES = new Set(["channel", "gigagroup", "monoforum", "community"]);

const dialogOf = (dialog: Dialog): TgDialogInfo => {
  const peer: Peer = dialog.peer;
  const base = {
    chatId: peer.id,
    title: peer.displayName,
    lastAt: dialog.lastMessage?.date.getTime() ?? null,
  };
  return peer.type === "user"
    ? { ...base, kind: "dm", members: null, capped: false, bot: peer.isBot, self: peer.isSelf }
    : {
        ...base,
        kind: peer.chatType === "channel" ? "channel" : "group",
        members: peer.membersCount,
        capped: CAPPED_TYPES.has(peer.chatType) || peer.isForum,
        bot: false,
        self: false,
      };
};

const messageOf = (message: Message, edited: boolean): TgMessage => ({
  chatId: message.chat.id,
  messageId: message.id,
  at: message.date.getTime(),
  outgoing: message.isOutgoing,
  senderId: message.sender.id,
  senderName: message.sender.displayName,
  text: message.text,
  media: message.media?.type ?? null,
  replyTo: message.replyToMessage?.id ?? null,
  mentioned: message.isMention,
  edited,
  forwarded: message.forward !== null,
});

const codeVia = (type: string): TgSentCode["via"] =>
  type === "app" ? "app" : type.startsWith("sms") ? "sms" : "other";

export const makeClient: TgClientFactory = async (options) => {
  const client = new BaseTelegramClient({
    apiId: options.apiId,
    apiHash: options.apiHash,
    storage: sessionStorage(options.sessionFile),
    crypto: new NodeCryptoProvider(),
    transport: tcpTransport,
    platform: vaultPlatform(options.log),
    initConnectionOptions: { appVersion: options.appVersion, systemVersion: "Linux" },
    updates: { catchUp: true },
    // A flood wait comes back as an error at once; the vault records it and nothing retries.
    network: {
      middlewares: networkMiddlewares.basic({ floodWaiter: { maxWait: 0, maxRetries: 0 } }),
    },
  });
  return {
    signInQr: (input) =>
      guard(
        signInQr(client, {
          onUrlUpdated: (url, expires) => input.onUrl(url, expires.getTime()),
          password: input.password,
          invalidPasswordCallback: input.onWrongPassword,
          abortSignal: input.signal,
        }).then(userOf),
      ),
    sendCode: (phone, signal) =>
      guard(
        sendCode(client, { phone, abortSignal: signal }).then((sent) => {
          if (!("phoneCodeHash" in sent))
            throw tgFault("failed", "Telegram signed in without a code.");
          return { hash: sent.phoneCodeHash, via: codeVia(sent.type), length: sent.length };
        }),
      ),
    signIn: (input) =>
      guard(
        signIn(client, {
          phone: input.phone,
          phoneCodeHash: input.hash,
          phoneCode: input.code,
          abortSignal: input.signal,
        }).then(userOf),
      ),
    checkPassword: (password, signal) =>
      guard(checkPassword(client, { password, abortSignal: signal }).then(userOf)),
    logOut: () => guard(logOut(client).then(() => undefined)),
    dialogs: () =>
      guard(
        (async () => {
          const rows: Array<TgDialogInfo> = [];
          for await (const dialog of iterDialogs(client, { archived: "keep", limit: 1_000 }))
            rows.push(dialogOf(dialog));
          return rows;
        })(),
      ),
    history: (chatId, query) =>
      guard(
        getHistory(
          client,
          chatId,
          query.minId !== undefined
            ? {
                limit: query.limit,
                minId: query.minId,
                reverse: true,
                offset: { id: query.minId + 1, date: 0 },
              }
            : query.before !== undefined
              ? { limit: query.limit, offset: { id: query.before, date: 0 } }
              : { limit: query.limit },
        ).then((page) =>
          page.filter((message) => !message.isService).map((message) => messageOf(message, false)),
        ),
      ),
    message: (chatId, messageId) =>
      guard(
        getMessages(client, chatId, [messageId]).then(([found]) =>
          found === undefined || found === null || found.isService ? null : messageOf(found, false),
        ),
      ),
    markRead: (chatId, maxId) => guard(readHistory(client, chatId, { maxId })),
    typing: (chatId) => guard(sendTyping(client, chatId, "typing")),
    sendText: (chatId, text, replyTo, sendKey) =>
      guard(
        sendText(client, chatId, text, {
          ...(replyTo === null ? {} : { replyTo }),
          disableWebPreview: true,
          randomId: sendRandomId(sendKey),
        }).then((sent) => sent.id),
      ),
    listen: (onUpdate, onFault) =>
      guard(
        (async () => {
          const me = await getMe(client);
          await client.notifyLoggedIn(me.raw);
          client.onError.add((error) => onFault(toFault(error)));
          // New, edited and deleted messages; every other update stops here.
          client.onRawUpdate.add(({ update, peers }) => {
            switch (update._) {
              case "updateNewMessage":
              case "updateNewChannelMessage":
              case "updateEditMessage":
              case "updateEditChannelMessage": {
                if (update.message._ === "messageEmpty") return;
                const message = new Message(update.message, peers);
                if (message.isService) return;
                const edited =
                  update._ === "updateEditMessage" || update._ === "updateEditChannelMessage";
                onUpdate({ type: "message", message: messageOf(message, edited) });
                return;
              }
              case "updateDeleteMessages":
              case "updateDeleteChannelMessages": {
                const deleted = new DeleteMessageUpdate(update);
                onUpdate({
                  type: "deleted",
                  chatId: deleted.channelId,
                  messageIds: deleted.messageIds,
                });
                return;
              }
            }
          });
          await client.startUpdatesLoop();
          return userOf(me);
        })(),
      ),
    close: () => client.destroy(),
  };
};
