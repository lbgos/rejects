import {
  type EnvironmentId,
  type NoteProposal,
  TELEGRAM_DESK_ENDPOINTS as TG,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useEffect, useState } from "react";
import { t } from "../i18n";
import { usePreparedConnection } from "../state/session";
import { failure } from "./actions";
import { botRequest } from "./http";
import { notesChanged, useNotesRevision } from "./state";

/** What the nightly pass learned from the owner's Telegram answers and still waits for a decision. */
export function useProposals(environmentId: EnvironmentId, threadId: ThreadId) {
  const [proposals, setProposals] = useState<ReadonlyArray<NoteProposal>>([]);
  const connected = Option.isSome(usePreparedConnection(environmentId));
  const revision = useNotesRevision(environmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads proposals from the server; revision marks a decision
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    botRequest(environmentId, TG.proposals, { threadId }, controller.signal).then(
      setProposals,
      () => undefined,
    );
    return () => controller.abort();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a revision bump means notes or proposals changed on the server, so they are read again.
  }, [environmentId, threadId, revision, connected]);
  return proposals;
}

/** Accept writes the note, with `text` when the owner edited it first; Reject never offers it again. */
export async function decideProposal(
  environmentId: EnvironmentId,
  id: string,
  decision: { readonly accept: true; readonly text?: string } | { readonly accept: false },
) {
  try {
    if (decision.accept)
      await botRequest(environmentId, TG.acceptProposal, {
        id,
        ...(decision.text === undefined ? {} : { text: decision.text }),
      });
    else await botRequest(environmentId, TG.rejectProposal, { id });
  } catch (error) {
    failure(decision.accept ? t("Could not save the note") : t("Could not reject it"), error);
  }
  notesChanged(environmentId);
}
