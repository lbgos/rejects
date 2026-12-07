import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Login and read, plus the four a reply needs: getMessages, readHistory, sendTyping, sendText. */
const METHODS = [
  "checkPassword",
  "getHistory",
  "getMe",
  "getMessages",
  "iterDialogs",
  "logOut",
  "readHistory",
  "sendCode",
  "sendText",
  "sendTyping",
  "signIn",
  "signInQr",
];

const importsFrom = (source: string, specifier: string) =>
  [...source.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)"/g)]
    .filter((match) => match[2] === specifier)
    .flatMap((match) => match[1]!.split(","))
    .map((name) => name.trim().replace(/^type\s+/, ""))
    .filter((name) => name.length > 0)
    .toSorted();

it.layer(NodeServices.layer)("Telegram client boundary", (it) => {
  it.effect("calls Telegram through twelve login, read and reply methods and nothing else", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const source = yield* fs.readFileString(path.join(import.meta.dirname, "client.ts"));
      assert.deepStrictEqual(importsFrom(source, "@mtcute/core/methods.js"), METHODS);
      // The full TelegramClient carries every method, sends included.
      assert.deepStrictEqual(importsFrom(source, "@mtcute/core/client.js"), ["BaseTelegramClient"]);
      // A raw RPC would bypass the list above.
      assert.notMatch(source, /\.call\(/);
      assert.notMatch(source, /import\s+\*\s+as\s+\w+\s+from\s+"@mtcute/);
    }),
  );

  it.effect("keeps mtcute and fuman inside vault/telegram", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const src = path.resolve(import.meta.dirname, "../..");
      const files = (yield* fs.readDirectory(src, { recursive: true })).filter(
        (file) => /\.tsx?$/.test(file) && !file.startsWith(`vault${path.sep}telegram${path.sep}`),
      );
      const outside: Array<string> = [];
      for (const file of files) {
        const source = yield* fs.readFileString(path.join(src, file));
        if (/from\s+"@(?:mtcute|fuman)\/|import\("@(?:mtcute|fuman)\//.test(source))
          outside.push(file);
      }
      assert.deepStrictEqual(outside, []);
    }),
  );
});
