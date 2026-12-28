import { CARD_WITHDRAWN, EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import type { TimelineEntry } from "../session-logic";
import { BotTurnOffers } from "./BotTurnOffers";

const mocks = vi.hoisted(() => ({ open: null as unknown }));
vi.mock("./http", () => ({ botRequest: async () => mocks.open }));

const createdAt = "2026-12-28T10:00:00.000Z";
const entries = [
  {
    id: "propose",
    kind: "work",
    createdAt,
    entry: {
      id: "propose",
      createdAt,
      label: "propose_bots",
      tone: "tool",
      structuredPayload: {
        type: "dynamic_tool",
        toolName: "mcp__t3-code__propose_bots",
        input: { templates: ["mail"] },
        status: "completed",
        output: { proposalId: "p1" },
      },
    },
  },
  {
    id: "stop",
    kind: "event",
    createdAt,
    projectedItem: { item: { type: "run_interrupt_request", runId: null } },
  },
] as unknown as ReadonlyArray<TimelineEntry>;

it("after a stop, Create is replaced by the reason only when the server closed the proposal", async () => {
  const offers = (id: string) => (
    <BotTurnOffers
      key={id}
      environmentId={EnvironmentId.make("env")}
      entries={entries}
      onSend={vi.fn()}
    />
  );
  mocks.open = null;
  using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(createdAt));
  await using screen = await render(offers("closed"));
  await expect.element(screen.getByText(CARD_WITHDRAWN)).toBeVisible();
  expect(screen.getByRole("button").elements()).toHaveLength(0);

  mocks.open = { id: "p1", nonce: "n1", bots: ["Mail"] };
  await screen.rerender(offers("open"));
  await expect.element(screen.getByRole("button", { name: "Create" })).toBeVisible();
  expect(screen.getByText(CARD_WITHDRAWN).elements()).toHaveLength(0);
});
