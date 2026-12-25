// @effect-diagnostics nodeBuiltinImport:off - Effect's FileSystem has no descriptor that outlives the file's name.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const RAM_DIR = "/dev/shm";
const TMPFS_MAGIC = 0x01021994;

export class RamFileError extends Schema.TaggedError<RamFileError>()("RamFileError", {}) {}

/**
 * A path a child process can open and seek while the scope lasts. The bytes live in RAM under no
 * name, so the kernel frees them with the descriptor, also when this process is killed.
 */
export const makeRamFile = (bytes: Uint8Array) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        if (NodeFS.statfsSync(RAM_DIR).type !== TMPFS_MAGIC) throw new RamFileError();
        const name = `${RAM_DIR}/t3-voice-${NodeCrypto.randomUUID()}`;
        const fd = NodeFS.openSync(name, "wx", 0o600);
        try {
          NodeFS.unlinkSync(name);
          NodeFS.writeFileSync(fd, bytes);
          return fd;
        } catch (error) {
          NodeFS.closeSync(fd);
          throw error;
        }
      },
      catch: () => new RamFileError(),
    }),
    (fd) => Effect.sync(() => NodeFS.closeSync(fd)),
  ).pipe(Effect.map((fd) => `/proc/${process.pid}/fd/${fd}`));
