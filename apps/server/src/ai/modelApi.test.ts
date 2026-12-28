import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { parseAddress } from "./address.ts";
import { findModel, onceEach, readsPictures } from "./modelApi.ts";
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

describe("models listed under other names", () => {
  // The real id written backwards: `oak-2.1`.
  const other = "claude-fable-5-dd-1.2-kao";
  const entry = (id: string, name = id) => ({ id, name });
  it.each([
    ["a double of an entry", [entry(other, "Oak"), entry("oak-2.1", "Oak")], [], ["oak-2.1"]],
    // `via/oak-2.1`
    ["a double by a route", [entry("oak-2.1"), entry(`${other}/aiv`, "Oak")], [], ["oak-2.1"]],
    ["only so, named after itself", [entry(other, "oak-2.1")], [], ["oak-2.1"]],
    ["twice so", [entry(`${other}/aiv`, "oak-2.1"), entry(other, "oak-2.1")], [], ["oak-2.1"]],
    [
      "a name written out",
      [entry("claude-fable-5-dd-los-6-mle", "Elm 6.0 Sol")],
      [],
      ["elm-6-sol"],
    ],
    ["the other name of an own one", [entry(other, "Big Oak")], [entry("oak-2.1")], ["oak-2.1"]],
    ["an own one under its other name", [], [entry(other, "oak-2.1")], ["oak-2.1"]],
    ["own ones the list lacks", [entry("oak-2.1")], [entry("yew-1")], ["oak-2.1", "yew-1"]],
    ["a model really called so", [entry(other, "Birch")], [], [other]],
  ] as const)("%s", (_, listed, own, expected) => {
    const ids = onceEach(listed, own).map(({ id }) => id);
    assert.deepStrictEqual(ids, [...expected]);
    // A choice saved under the other name still finds its model.
    if (ids[0] === "oak-2.1")
      assert.strictEqual(findModel(onceEach(listed, own), other)?.id, ids[0]);
  });
});
