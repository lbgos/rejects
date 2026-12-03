// @effect-diagnostics nodeBuiltinImport:off - mtcute's crypto provider and transport take Node's primitives.
/**
 * Crypto, TCP transport and platform for mtcute, ported from `@mtcute/node` 0.32.8
 * (`utils/crypto.js`, `utils/tcp.js`, `utils/platform.js`). Reread those three on every bump.
 * That package statically imports better-sqlite3, which the vault does without.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeZlib from "node:zlib";
import { connectTcp } from "@fuman/node";
import {
  IntermediatePacketCodec,
  type ICorePlatform,
  Long,
  type TelegramTransport,
} from "@mtcute/core";
import { BaseCryptoProvider, type IAesCtr, type IEncryptionScheme } from "@mtcute/core/utils.js";
import { SIMD_AVAILABLE, ige256Decrypt, ige256Encrypt, initSync } from "@mtcute/wasm";

export class NodeCryptoProvider extends BaseCryptoProvider {
  async initialize() {
    const file = SIMD_AVAILABLE ? "mtcute-simd.wasm" : "mtcute.wasm";
    const wasm = NodeModule.createRequire(import.meta.url).resolve(`@mtcute/wasm/${file}`);
    initSync(await NodeFSP.readFile(wasm));
  }
  createAesCtr(key: Uint8Array, iv: Uint8Array): IAesCtr {
    const cipher = NodeCrypto.createCipheriv(`aes-${key.length * 8}-ctr`, key, iv);
    return { process: (data) => cipher.update(data) };
  }
  createAesIge(key: Uint8Array, iv: Uint8Array): IEncryptionScheme {
    return {
      encrypt: (data) => ige256Encrypt(data, key, iv),
      decrypt: (data) => ige256Decrypt(data, key, iv),
    };
  }
  pbkdf2(password: Uint8Array, salt: Uint8Array, iterations: number, keylen = 64, algo = "sha512") {
    return new Promise<Uint8Array>((resolve, reject) =>
      NodeCrypto.pbkdf2(password, salt, iterations, keylen, algo, (error, buf) =>
        error === null ? resolve(buf) : reject(error),
      ),
    );
  }
  sha1(data: Uint8Array) {
    return NodeCrypto.createHash("sha1").update(data).digest();
  }
  sha256(data: Uint8Array) {
    return NodeCrypto.createHash("sha256").update(data).digest();
  }
  hmacSha256(data: Uint8Array, key: Uint8Array) {
    return NodeCrypto.createHmac("sha256", key).update(data).digest();
  }
  gzip(data: Uint8Array, maxSize: number) {
    try {
      return NodeZlib.deflateSync(data, { maxOutputLength: maxSize });
    } catch (error) {
      if ((error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") return null;
      throw error;
    }
  }
  gunzip(data: Uint8Array) {
    return NodeZlib.gunzipSync(data);
  }
  inflate(data: Uint8Array, maxSize: number) {
    return NodeZlib.inflateSync(data, { maxOutputLength: maxSize });
  }
  randomFill(buf: Uint8Array) {
    NodeCrypto.randomFillSync(buf);
  }
}

export const tcpTransport: TelegramTransport = {
  connect: async (dc, abortSignal) => {
    const connection = await connectTcp({ address: dc.ipAddress, port: dc.port }, abortSignal);
    connection.setNoDelay(true);
    connection.setKeepAlive(true);
    return connection;
  },
  packetCodec: () => new IntermediatePacketCodec(),
};

const WARN = 2;

/** mtcute's printf-like format, enough for its warnings. */
const format = (fmt: string, args: ReadonlyArray<unknown>) => {
  let index = 0;
  return fmt.replace(/%[a-zA-Z]/g, () => {
    const value = args[index++];
    return value instanceof Error ? value.message : String(value);
  });
};

/**
 * No exit hook: the vault closes every client in a finalizer. `rejects` is the device name the
 * account's owner sees under Devices in Telegram.
 */
export const vaultPlatform = (log: (line: string) => void): ICorePlatform => ({
  getDeviceModel: () => "rejects",
  getDefaultLogLevel: () => WARN,
  log: (_color, level, tag, fmt, args) => {
    if (level <= WARN) log(`mtcute ${tag}: ${format(fmt, args)}`);
  },
  beforeExit: () => () => undefined,
});

/**
 * The message random id for a send key: the same on every retry, so Telegram refuses a second copy
 * of a message that already landed (`RANDOM_ID_DUPLICATE`).
 */
export const sendRandomId = (sendKey: string) =>
  Long.fromString(
    NodeCrypto.createHash("sha256").update(sendKey).digest("hex").slice(0, 15),
    false,
    16,
  );
