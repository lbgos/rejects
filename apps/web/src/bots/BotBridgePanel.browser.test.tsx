import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type BotBridgeRequest,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import { BotBridgePanel, decideProposal, useBridgeState } from "./BotBridgePanel";

const environmentId = EnvironmentId.make("env");
const mocks = vi.hoisted(() => ({
  connected: false,
  denied: false,
  environments: [] as ReadonlyArray<unknown>,
  /** The server's access: another device may change it without this screen. */
  access: "operate" as string | null,
  granted: [] as Array<unknown>,
}));

vi.mock("../state/session", () => ({
  usePreparedConnection: () => (mocks.connected ? Option.some({}) : Option.none()),
}));
vi.mock("./http", () => ({
  botRequest: async (
    _environmentId: unknown,
    endpoint: { readonly path: string },
    payload: unknown,
  ) => {
    if (!mocks.connected) throw new Error("Not connected to the environment.");
    if (endpoint.path.endsWith("/grant")) {
      mocks.granted.push(payload);
      throw new Error("changed elsewhere");
    }
    if (endpoint.path.endsWith("/decide")) {
      mocks.denied = true;
      return { ...request, status: "denied" };
    }
    return {
      environments: mocks.environments,
      grants:
        mocks.access === null
          ? []
          : [{ botThreadId: "agents", environmentId: "main", access: mocks.access }],
      requests: [{ ...request, status: mocks.denied ? "denied" : "pending" }],
      audit: [],
    };
  },
}));

const request: BotBridgeRequest = {
  id: "r1",
  botThreadId: ThreadId.make("agents"),
  proposal: {
    kind: "start",
    environmentId: EnvironmentId.make("main"),
    projectId: ProjectId.make("scratch"),
    title: "Bridge check",
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-haiku-5-5",
    },
    prompt: "Reply with pong.",
  },
  status: "pending",
  createdAt: "2026-11-05T21:37:27.000Z",
  decidedAt: null,
  threadId: null,
  runId: null,
  error: null,
};

function setup() {
  mocks.connected = false;
  mocks.denied = false;
  mocks.environments = [];
  mocks.access = "operate";
  mocks.granted = [];
}

function Pending() {
  const state = useBridgeState(environmentId, "");
  const pending = state?.requests.filter((r) => r.status === "pending").length;
  return <p>{pending === undefined ? "no state" : `${pending} pending`}</p>;
}

it("loads the bridge state once the connection is ready", async () => {
  setup();
  await using screen = await render(<Pending />);
  mocks.connected = true;
  await screen.rerender(<Pending />);
  await expect.element(screen.getByText("1 pending")).toBeVisible();
});

it("refetches in every view after a decision made in another", async () => {
  setup();
  mocks.connected = true;
  await using screen = await render(<Pending />);
  await expect.element(screen.getByText("1 pending")).toBeVisible();
  await decideProposal(environmentId, request, false);
  await expect.element(screen.getByText("0 pending")).toBeVisible();
});

it("says which access it showed, and shows the real one after a refusal", async () => {
  setup();
  mocks.connected = true;
  mocks.environments = [
    { environmentId: "main", label: "Main", linkAccess: "read-only", writes: true },
  ];
  await using screen = await render(
    <BotBridgePanel target={{ environmentId, threadId: ThreadId.make("agents") }} />,
  );
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await expect.element(button("Operate")).toHaveAttribute("aria-pressed", "true");
  mocks.access = null;
  await button("Read only").click();
  await expect.element(button("None")).toHaveAttribute("aria-pressed", "true");
  expect(mocks.granted).toEqual([
    { botThreadId: "agents", environmentId: "main", access: "read", shown: "operate" },
  ]);
});
