import "../index.css";

import { EnvironmentId, ThreadId, type TgAccount } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { TelegramAutopilot } from "./TelegramAutopilot";

const mocks = vi.hoisted(() => ({ sent: [] as Array<unknown> }));
vi.mock("../bots/http", () => ({
  botRequest: async (_environmentId: unknown, _endpoint: unknown, payload: unknown) => {
    mocks.sent.push(payload);
    throw new Error("Autopilot has already ended. Open the screen again.");
  },
}));

const account: TgAccount = {
  key: "desk",
  role: "desk",
  userId: 1,
  name: "Desk",
  username: null,
  phoneTail: null,
  status: "connected",
  error: null,
  paused: false,
  connectedAt: null,
  botThreadId: ThreadId.make("bot"),
  autopilot: {
    until: "2999-01-01T00:00:00.000Z",
    paused: false,
    holding: "Thanks",
    fallbackMinutes: 60,
  },
};

it("Pause leaves the end to the server, and a refusal shows the real state", async () => {
  mocks.sent = [];
  const environmentId = EnvironmentId.make("environment-local");
  const onChanged = vi.fn();
  await using screen = await render(
    <TelegramAutopilot environmentId={environmentId} account={account} onChanged={onChanged} />,
  );
  await screen.getByRole("button", { name: "Pause", exact: true }).click();
  await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  expect(mocks.sent).toEqual([{ accountKey: "desk", paused: true }]);
});
