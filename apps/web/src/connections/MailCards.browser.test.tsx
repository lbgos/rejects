import {
  CARD_WITHDRAWN,
  EnvironmentId,
  type MailSendRequest,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import { MailSendCards } from "./MailCards";

const inbox = ThreadId.make("inbox");
const mocks = vi.hoisted(() => ({ sends: [] as ReadonlyArray<unknown> }));
vi.mock("../state/session", () => ({ usePreparedConnection: () => Option.some({}) }));
vi.mock("../bots/http", () => ({
  botRequest: async () => ({ accounts: [], sends: mocks.sends }),
}));

const send = (id: string, fields: Partial<MailSendRequest>): MailSendRequest => ({
  id,
  botThreadId: inbox,
  accountId: "a",
  address: "home@example.com",
  draftId: id,
  messageId: id,
  to: "anna@example.com",
  subject: id,
  openedBy: { threadId: inbox, runId: RunId.make("r1") },
  status: "denied",
  createdAt: "2026-12-28T10:00:00.000Z",
  decidedAt: "2026-12-28T10:05:00.000Z",
  error: null,
  ...fields,
});

it("a withdrawn email and one with an unknown end say so, without buttons, until the chat goes on", async () => {
  mocks.sends = [
    send("Lost mail", { status: "failed", error: "Gmail did not answer.", endUnknown: true }),
    send("Refused mail", { status: "failed", error: "Gmail refused.", endUnknown: false }),
    send("Withdrawn mail", { error: CARD_WITHDRAWN }),
    send("Declined mail", {}),
    send("Waiting mail", { status: "pending", decidedAt: null }),
  ];
  const cards = (since: string) => (
    <MailSendCards
      environmentId={EnvironmentId.make("env")}
      botThreadId={inbox}
      refreshKey="1"
      since={since}
    />
  );
  await using screen = await render(cards("2026-12-28T10:00:00.000Z"));
  await expect.element(screen.getByText("Withdrawn mail")).toBeVisible();
  await expect.element(screen.getByText(CARD_WITHDRAWN)).toBeVisible();
  await expect.element(screen.getByText("Lost mail")).toBeVisible();
  expect(screen.getByText("It is not known whether this happened.").elements()).toHaveLength(1);
  expect(screen.getByText("Refused mail").elements()).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Send", exact: true }).elements()).toHaveLength(1);
  expect(screen.getByText("Declined mail").elements()).toHaveLength(0);

  await screen.rerender(cards("2026-12-28T10:06:00.000Z"));
  await expect.element(screen.getByText("Withdrawn mail")).not.toBeInTheDocument();
  expect(screen.getByText("Lost mail").elements()).toHaveLength(0);
  await expect.element(screen.getByText("Waiting mail")).toBeVisible();
});
