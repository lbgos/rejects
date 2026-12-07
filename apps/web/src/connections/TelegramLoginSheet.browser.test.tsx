import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../test/render";
import { TelegramLoginSheet } from "./TelegramLoginSheet";

const environmentId = EnvironmentId.make("env");
const BOT = ThreadId.make("bot-1");
const calls = vi.hoisted(() => ({
  log: [] as Array<{ path: string; body: Record<string, unknown> }>,
  seq: 0,
  /** Answers the step poll that is waiting, as the vault does when the login moves on. */
  deliver: null as ((wait: unknown) => void) | null,
  refuse: new Set<string>(),
}));

vi.mock("../bots/http", () => ({
  botRequest: (
    _environmentId: unknown,
    endpoint: { readonly path: string },
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const name = endpoint.path.split("/").pop() ?? "";
    calls.log.push({ path: name, body });
    if (name === "start") return Promise.resolve({ loginId: "login-2" });
    if (name === "wait")
      return new Promise((resolve, reject) => {
        calls.deliver = resolve;
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    if (calls.refuse.delete(name)) return Promise.reject(new Error("That did not work."));
    return Promise.resolve({});
  },
}));

const setup = async (width: number) => {
  calls.log.length = 0;
  calls.seq = 0;
  calls.deliver = null;
  calls.refuse.clear();
  await page.viewport(width, width < 768 ? 844 : 900);
};

const step = async (next: Record<string, unknown>) => {
  await vi.waitFor(() => expect(calls.deliver).not.toBeNull());
  const deliver = calls.deliver;
  calls.deliver = null;
  calls.seq += 1;
  deliver?.({ seq: calls.seq, step: next });
};

const sent = (path: string) => calls.log.filter((call) => call.path === path).map((c) => c.body);

it("walks the phone steps and empties the code and password after each submit", async () => {
  await setup(390);
  const onClose = vi.fn();
  // The sheet reads no route; it is opened from a page that already has one.
  await using _screen = await render(
    <TelegramLoginSheet
      environmentId={environmentId}
      role="observe"
      botThreadId={BOT}
      initialLoginId={null}
      onClose={onClose}
    />,
    { router: false },
  );
  await userEvent.type(page.getByLabelText("Phone number"), "+380 50 123 45 12");
  await page.getByRole("button", { name: "Send code" }).click();
  expect(sent("start")).toEqual([
    { role: "observe", botThreadId: BOT, method: "phone", phone: "+380501234512" },
  ]);

  await step({ step: "code", via: "app", length: 5, wrong: false });
  const code = page.getByLabelText("Code");
  await userEvent.type(code, "12345");
  await page.getByRole("button", { name: "Next" }).click();
  await vi.waitFor(() => expect(sent("code")).toEqual([{ loginId: "login-2", code: "12345" }]));
  await expect.element(code).toHaveValue("");

  await step({ step: "password", wrong: false });
  const password = page.getByLabelText("Password");
  calls.refuse.add("password");
  await userEvent.type(password, "hunter2");
  await page.getByRole("button", { name: "Next" }).click();
  await vi.waitFor(() => expect(sent("password")).toHaveLength(1));
  await expect.element(password).toHaveValue("");

  await step({ step: "confirm", name: "Olena", username: "olena", phoneTail: "12" });
  await expect
    .element(page.getByText("Connect as Olena, @olena, number ending 12?"))
    .toBeInTheDocument();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await vi.waitFor(() => expect(sent("confirm")).toEqual([{ loginId: "login-2" }]));

  await step({ step: "done", accountKey: "account-1", deviceLeft: false });
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith("account-1"));
});

it("shows each QR code and cancels it when switching to the phone number", async () => {
  await setup(1440);
  // The sheet reads no route; it is opened from a page that already has one.
  await using _screen = await render(
    <TelegramLoginSheet
      environmentId={environmentId}
      role="desk"
      botThreadId={BOT}
      initialLoginId="login-1"
      onClose={() => undefined}
    />,
    { router: false },
  );
  await expect.element(page.getByText("Starting…")).toBeInTheDocument();
  await step({ step: "qr", url: "tg://login?token=first", expiresAt: "2027-01-15T08:00:30Z" });
  await expect.element(page.getByRole("img", { name: "Telegram login code" })).toBeVisible();
  await page.getByRole("button", { name: "Log in with a phone number instead" }).click();
  expect(sent("cancel")).toEqual([{ loginId: "login-1" }]);
  await expect.element(page.getByLabelText("Phone number")).toBeVisible();
});
