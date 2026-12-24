import { describe, expect, it } from "vite-plus/test";
import { type FilterKind, sandboxFilter } from "./sandboxFilter.ts";

const MEANING = new Map([
  [0x7fff0000, "allowed"],
  [0x00050001, "refused"],
  [0x00050026, "unknown"],
  [0x80000000, "killed"],
]);

/** What the kernel does with the filter, for a call and its first three arguments. */
const answer = (
  filter: Uint8Array,
  arch: number,
  call: number,
  args: ReadonlyArray<number> = [],
) => {
  const code = new DataView(filter.buffer);
  const data = new DataView(new ArrayBuffer(64));
  data.setUint32(0, call, true);
  data.setUint32(4, arch, true);
  for (const [index, value] of args.entries()) data.setUint32(16 + 8 * index, value, true);
  let value = 0;
  for (let at = 0; at < filter.length; at += 8) {
    const k = code.getUint32(at + 4, true);
    const jump = (holds: boolean) => {
      at += 8 * code.getUint8(at + (holds ? 2 : 3));
    };
    switch (code.getUint16(at, true)) {
      case 0x20:
        value = data.getUint32(k, true);
        break;
      case 0x54:
        value = (value & k) >>> 0;
        break;
      case 0x15:
        jump(value === k);
        break;
      case 0x35:
        jump(value >= k);
        break;
      case 0x45:
        jump((value & k) !== 0);
        break;
      case 0x06:
        return MEANING.get(k) ?? k;
      default:
        return `no such step at ${at}`;
    }
  }
  return "ran off the end";
};

const X64 = 0xc000003e;
const ARM64 = 0xc00000b7;

describe("sandboxFilter", () => {
  // Name, x86-64 number, arm64 number, arguments, for a bot, for its browser.
  it.each([
    ["read", 0, 63, [], "allowed", "allowed"],
    ["connect", 42, 203, [], "allowed", "allowed"],
    ["listen", 50, 201, [3, 1], "refused", "allowed"],
    ["socket unix", 41, 198, [1, 1, 0], "refused", "allowed"],
    ["socket inet", 41, 198, [2, 1, 6], "allowed", "allowed"],
    ["socket inet6", 41, 198, [10, 0x80002, 0], "allowed", "allowed"],
    ["socket netlink route", 41, 198, [16, 3, 0], "allowed", "allowed"],
    ["socket netlink usersock", 41, 198, [16, 3, 2], "refused", "refused"],
    ["socket packet", 41, 198, [17, 3, 0], "refused", "refused"],
    ["socket vsock", 41, 198, [40, 1, 0], "refused", "refused"],
    ["pair of streams", 53, 199, [1, 0x80001, 0], "allowed", "allowed"],
    ["pair of seqpackets", 53, 199, [1, 5, 0], "allowed", "allowed"],
    ["pair of datagrams", 53, 199, [1, 0x80002, 0], "refused", "refused"],
    ["clone of a thread", 56, 220, [0x3d0f00], "allowed", "allowed"],
    ["clone into a user namespace", 56, 220, [0x10000011], "refused", "refused"],
    ["unshare files", 272, 97, [0x400], "allowed", "allowed"],
    ["unshare a user namespace", 272, 97, [0x10020000], "refused", "refused"],
    ["setns", 308, 268, [3, 0], "refused", "refused"],
    ["clone3", 435, 435, [], "unknown", "unknown"],
    ["add_key", 248, 217, [], "refused", "refused"],
    ["request_key", 249, 218, [], "refused", "refused"],
    ["keyctl", 250, 219, [], "refused", "refused"],
    ["io_uring_setup", 425, 425, [], "refused", "refused"],
    ["an x32 call", 0x40000000 + 41, 0x40000000 + 198, [1], "killed", "killed"],
  ] as const)("%s", (_name, x64, arm64, args, bot, browser) => {
    const found = (kind: FilterKind) => [
      answer(sandboxFilter("x64", kind)!, X64, x64, args),
      answer(sandboxFilter("arm64", kind)!, ARM64, arm64, args),
    ];
    expect(found("bot")).toEqual([bot, bot]);
    expect(found("browser")).toEqual([browser, browser]);
  });

  it("ends a program that calls with another processor's numbers", () => {
    expect(answer(sandboxFilter("x64", "bot")!, 0x40000003, 4)).toBe("killed");
    expect(answer(sandboxFilter("arm64", "bot")!, 0x40000028, 4)).toBe("killed");
    expect(sandboxFilter("riscv64", "bot")).toBeUndefined();
  });
});
