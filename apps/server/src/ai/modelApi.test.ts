import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { parseAddress } from "./address.ts";
import { readsPictures } from "./modelApi.ts";
import { fakeServer } from "./testing.ts";

describe("pictures", () => {
  const vision = { modalities: { vision: true } };
  it.live.each([
    ["the list", { input_modalities: ["text", "image"] }, undefined, true],
    [
      "the list, one level down",
      { architecture: { input_modalities: ["image"] } },
      undefined,
      true,
    ],
    ["modalities as a list", { modalities: ["text", "image"] }, undefined, true],
    ["modalities by direction", { modalities: { input: ["text", "image"] } }, undefined, true],
    ["capabilities", { capabilities: { image_input: { supported: true } } }, undefined, true],
    ["llama.cpp's own page", {}, vision, true],
    ["a list that says text only", { input_modalities: ["text"] }, vision, false],
    ["nothing", {}, undefined, false],
    ["a page that says no", {}, { modalities: { vision: false } }, false],
    ["pictures it makes", { modalities: { output: ["image"] } }, undefined, false],
  ] as const)("%s", ([, said, props, expected]) =>
    Effect.gen(function* () {
      const read = Effect.fn("read")(function* (others: ReadonlyArray<object>) {
        const { at } = yield* fakeServer({
          key: undefined,
          // A name proves nothing.
          models: [{ id: "oak-vision", ...said }, ...others],
          ...(props === undefined ? {} : { props }),
        });
        const address = parseAddress(at("127.0.0.1"))!;
        const server = { address, found: { addresses: ["127.0.0.1"], public: false }, headers: {} };
        return yield* readsPictures(server, "oak-vision");
      });
      assert.strictEqual(yield* read([]), expected);
      // With a second model, llama.cpp's page no longer says which one it means.
      assert.strictEqual(yield* read([{ id: "elm-3b" }]), expected && props === undefined);
    }).pipe(Effect.scoped),
  );
});
