import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClientRequest } from "effect/http";
import { fakeServer } from "./testing.ts";
import { HostLookup, isPrivateAddress, parseAddress, send, sendTo } from "./address.ts";

describe("AI addresses", () => {
  it.each([
    ["http://192.0.2.20:8000", "http://192.0.2.20:8000", "http://192.0.2.20:8000"],
    ["https://gate.example/v2/", "https://gate.example/v2", "https://gate.example:443"],
    ["HTTP://Shed", "http://shed", "http://shed:80"],
    ["http://[::1]:8000", "http://[::1]:8000", "http://[::1]:8000"],
  ])("reads %s", (written, base, server) => {
    const address = parseAddress(written);
    assert.strictEqual(address?.base, base);
    assert.strictEqual(address?.server, server);
  });

  it.each([
    "shed",
    "http:shed",
    "ftp://shed",
    "http://me:secret@shed",
    "http://shed/?key=1",
    "http://shed/#part",
  ])("refuses %s", (written) => assert.isUndefined(parseAddress(written)));

  it.each([
    ["127.0.0.1", true],
    ["10.1.2.3", true], // leak-scan: allow
    ["172.31.0.1", true], // leak-scan: allow
    ["192.168.1.1", true], // leak-scan: allow
    ["100.100.1.1", true], // leak-scan: allow
    ["::ffff:10.0.0.1", true], // leak-scan: allow
    ["fd00::1", true],
    ["fe80::1%eth0", true],
    ["172.32.0.1", false],
    ["8.8.8.8", false],
    ["198.18.0.7", false],
    ["::ffff:8.8.8.8", false],
    ["64:ff9b::a00:1", false],
    ["2001:4860:4860::8888", false],
  ])("%s is private: %s", (address, expected) =>
    assert.strictEqual(isPrivateAddress(address), expected),
  );

  it.live("sends to the looked-up address, follows no redirect and refuses public http", () =>
    Effect.gen(function* () {
      const elsewhere = yield* fakeServer({ key: undefined });
      const moved = yield* fakeServer({
        key: undefined,
        redirectTo: elsewhere.at("moved.example"),
      });
      const names: Record<string, ReadonlyArray<string>> = {
        "moved.example": ["127.0.0.1"],
        // One public address behind the name is enough.
        "both.example": ["127.0.0.1", "203.0.113.5"],
      };
      const request = (url: string) =>
        HttpClientRequest.get(`${url}/v1/models`).pipe(
          HttpClientRequest.setHeader("authorization", "Bearer not-a-real-key-4c2e"),
        );
      const ask = (url: string) =>
        send(request(url)).pipe(
          Effect.provideService(HostLookup, (host) => Effect.succeed(names[host] ?? [])),
          Effect.flip,
          Effect.map(({ code, message }) => [code, message]),
        );

      assert.deepStrictEqual(yield* ask(moved.at("moved.example")), [
        "wrong_api",
        "Something answered, but it is not a model server.",
      ]);
      assert.lengthOf(moved.requests, 1);
      const both = parseAddress(elsewhere.at("both.example"))!;
      const refused = yield* sendTo(
        both,
        { addresses: names["both.example"]!, public: true },
        request(both.base),
      ).pipe(Effect.flip);
      assert.strictEqual(refused.code, "address_insecure");
      assert.deepStrictEqual(yield* ask("http://nowhere.example"), [
        "connection_timeout",
        "nowhere.example did not answer.",
      ]);
      assert.deepStrictEqual(yield* ask("http://127.0.0.1:1"), [
        "connection_refused",
        "Connection refused. Nothing is listening on port 1.",
      ]);
      assert.lengthOf(elsewhere.requests, 0);
    }).pipe(Effect.scoped),
  );
});
