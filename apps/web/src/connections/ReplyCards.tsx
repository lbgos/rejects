import {
  CARD_WITHDRAWN,
  type EnvironmentId,
  TELEGRAM_DESK_ENDPOINTS as TG,
  TG_REPLY_MAX_LENGTH,
  type TgHeldReason,
  type TgReply,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { ReplyIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { botRequest } from "../bots/http";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { t, uiLocales, type UiText } from "../i18n";
import { usePreparedConnection } from "../state/session";
import { END_UNKNOWN, failed } from "./rows";

function useReplies(environmentId: EnvironmentId, threadId: ThreadId, key: string | null) {
  const [replies, setReplies] = useState<ReadonlyArray<TgReply>>([]);
  const connected = Option.isSome(usePreparedConnection(environmentId));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the bot's reply cards; key marks when they may have changed
  useEffect(() => {
    if (key === null || !connected) return;
    const controller = new AbortController();
    botRequest(environmentId, TG.replies, { threadId }, controller.signal).then(
      setReplies,
      () => undefined,
    );
    return () => controller.abort();
  }, [environmentId, threadId, key, connected]);
  return replies;
}

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString(uiLocales.length > 0 ? [...uiLocales] : undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });

/** Why autopilot left a reply in an Auto chat to the owner. */
const HELD: Record<TgHeldReason, UiText> = {
  no_draft: "Autopilot had no reply it could send.",
  topic: "Autopilot never answers this topic.",
  basis: "None of your notes covers this.",
  contact: "The reply has a link, a phone number or an amount.",
  first: "The first message in this chat.",
  cooldown: "You wrote in this chat less than 2 hours ago.",
  chat_cap: "Autopilot already answered 5 times here today.",
  old: "The message is more than 2 hours old.",
  veto: "The safety check stopped it.",
  offline: "The safety check was offline.",
  limit: "Telegram’s or the account’s limits held it.",
};

const waiting = (reply: TgReply): string | null => {
  const why =
    reply.error === null
      ? reply.held === null
        ? null
        : t(HELD[reply.held])
      : reply.retryAt === null
        ? reply.error
        : t("Held by Telegram’s limits until {time}", { time: clock(reply.retryAt) });
  const holding =
    reply.holdingAt === null
      ? null
      : t("Holding reply sent at {time}", { time: clock(reply.holdingAt) });
  return (
    [reply.endUnknown ? t(END_UNKNOWN) : null, why, holding]
      .filter((part) => part !== null)
      .join(" · ") || null
  );
};

const outcome = (reply: TgReply): string | null => {
  if (reply.endUnknown && reply.status !== "pending") return t(END_UNKNOWN);
  switch (reply.status) {
    case "pending":
      return waiting(reply);
    case "sending":
      return t("Sending…");
    case "sent":
      return (
        reply.error ??
        (reply.auto ? t("Sent by autopilot") : reply.edited ? t("Sent as you wrote it") : t("Sent"))
      );
    case "skipped":
      return t("Skipped");
    case "superseded":
      return reply.error === CARD_WITHDRAWN
        ? t(CARD_WITHDRAWN)
        : t("Closed: a newer message, your own answer or a move replaced it");
    case "lapsed":
      return t("Closed: the parent’s message is too old to answer");
    case "failed":
      return t("Not sent: {error}", { error: reply.error ?? "" });
  }
};

/**
 * Replies the bot drafted for parents' messages in Telegram: the chat, the parent's words and the
 * draft, with Send, Edit and Skip. Only Send here makes the account write, and only that text.
 */
export function ReplyCards({
  environmentId,
  botThreadId,
  refreshKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  /** Changes when the bot notifies, which a new card does. */
  readonly refreshKey: string | null;
}) {
  const [handled, setHandled] = useState(0);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const replies = useReplies(
    environmentId,
    botThreadId,
    refreshKey === null ? null : `${refreshKey}:${handled}`,
  );
  const phone = useMediaQuery("max-md");
  if (replies.length === 0) return null;
  const decide = (reply: TgReply, action: "send" | "skip", text?: string) => {
    setDeciding(reply.id);
    botRequest(environmentId, TG.decideReply, {
      id: reply.id,
      action,
      version: reply.version,
      ...(text === undefined ? {} : { text }),
    })
      .then(() => setEditing(null), failed)
      .finally(() => {
        setDeciding(null);
        setHandled((n) => n + 1);
      });
  };
  const size = phone ? "pill" : "sm";
  return (
    <>
      {replies.map((reply) => {
        const open = reply.status === "pending";
        const edit = editing?.id === reply.id ? editing.text : null;
        const text =
          edit ?? (reply.status === "sent" ? (reply.sentText ?? reply.draft) : reply.draft);
        const note = outcome(reply);
        return (
          <div
            key={reply.id}
            data-reply-card={reply.status}
            className="flex w-full max-w-[88%] flex-col rounded-2xl bg-bot-bubble px-3.75 pt-3.5 pb-3.75 md:max-w-md md:rounded-lg md:border md:bg-transparent md:p-3"
          >
            <div className="flex min-w-0 items-center gap-2">
              <ReplyIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-sm font-medium max-md:text-bot-body max-md:font-semibold">
                {reply.chatTitle}
              </span>
            </div>
            <blockquote className="mt-1.5 line-clamp-4 border-s-2 ps-2 text-xs whitespace-pre-line wrap-anywhere text-muted-foreground max-md:text-bot-callout">
              {reply.excerpt}
            </blockquote>
            {edit !== null ? (
              <div className="mt-2.5">
                <Textarea
                  aria-label={t("Reply")}
                  value={edit}
                  maxLength={TG_REPLY_MAX_LENGTH}
                  onChange={(event) => setEditing({ id: reply.id, text: event.target.value })}
                />
              </div>
            ) : text ? (
              <p className="mt-2.5 text-sm whitespace-pre-line wrap-anywhere max-md:text-bot-body">
                {text}
              </p>
            ) : null}
            {open && edit === null && reply.why ? (
              <p className="mt-1 text-xs wrap-anywhere text-muted-foreground max-md:text-bot-footnote">
                {reply.why}
              </p>
            ) : null}
            {note ? (
              <p
                className={
                  reply.status === "failed" || (open && reply.error !== null)
                    ? "mt-1.5 text-xs text-destructive max-md:text-bot-footnote"
                    : "mt-1.5 text-xs text-muted-foreground max-md:text-bot-footnote"
                }
              >
                {note}
              </p>
            ) : null}
            {open ? (
              <div className="mt-3.5 flex gap-2 md:mt-2.5">
                <Button
                  size={size}
                  className="max-md:flex-1"
                  disabled={deciding !== null || (edit ?? reply.draft).trim() === ""}
                  // The text on screen, even if a newer draft reached the server meanwhile.
                  onClick={() => decide(reply, "send", edit ?? reply.draft)}
                >
                  {deciding === reply.id ? t("Sending…") : t("Send")}
                </Button>
                {edit === null ? (
                  <>
                    <Button
                      size={size}
                      variant="secondary"
                      className="max-md:flex-1"
                      disabled={deciding !== null}
                      onClick={() => setEditing({ id: reply.id, text: reply.draft })}
                    >
                      {t("Edit")}
                    </Button>
                    <Button
                      size={size}
                      variant="secondary"
                      className="max-md:flex-1"
                      disabled={deciding !== null}
                      onClick={() => decide(reply, "skip")}
                    >
                      {t("Skip")}
                    </Button>
                  </>
                ) : (
                  <Button
                    size={size}
                    variant="secondary"
                    className="max-md:flex-1"
                    disabled={deciding !== null}
                    onClick={() => setEditing(null)}
                  >
                    {t("Cancel")}
                  </Button>
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </>
  );
}
