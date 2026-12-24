/**
 * The seccomp filter bwrap loads around every sandboxed process. A sandbox shares this machine's network
 * namespace, and the network rule sees only what goes out over IP; this takes the rest.
 */
export type FilterKind =
  | "bot"
  /**
   * Chromium does not start without its profile lock, a Unix socket it listens on. A `listen` that
   * only looks as if it worked keeps it from ever closing. No page can call either.
   */
  | "browser";

const NUMBERS = {
  x64: {
    arch: 0xc000003e,
    socket: 41,
    socketpair: 53,
    listen: 50,
    clone: 56,
    unshare: 272,
    setns: 308,
    addKey: 248,
    requestKey: 249,
    keyctl: 250,
  },
  arm64: {
    arch: 0xc00000b7,
    socket: 198,
    socketpair: 199,
    listen: 201,
    clone: 220,
    unshare: 97,
    setns: 268,
    addKey: 217,
    requestKey: 218,
    keyctl: 219,
  },
} as const;
// The same number everywhere.
const IO_URING_SETUP = 425;
const CLONE3 = 435;

// Abstract Unix names, and netlink's protocols for programs, belong to the whole machine.
const AF_UNIX = 1;
const AF_INET = 2;
const AF_INET6 = 10;
const AF_NETLINK = 16;
const NETLINK_ROUTE = 0;
const SOCK_STREAM = 1;
const SOCK_SEQPACKET = 5;
const CLONE_NEWUSER = 0x10000000;
const X32_CALLS = 0x40000000;

/** What a call ends in. */
const RESULTS = {
  allowed: 0x7fff0000,
  /** "Operation not permitted" */
  refused: 0x00050001,
  /** "Function not implemented" */
  unknown: 0x00050026,
  killed: 0x80000000,
} as const;
type Result = keyof typeof RESULTS;

// Classic BPF: load a word of `struct seccomp_data`, mask it, compare it, return.
const LOAD = 0x20;
const AND = 0x54;
const EQUAL = 0x15;
const AT_LEAST = 0x35;
const ANY_BIT = 0x45;
const RETURN = 0x06;
const CALL = 0;
const ARCH = 4;
const argument = (index: number) => 16 + 8 * index;

interface Step {
  readonly at?: string;
  readonly code: number;
  readonly k: number;
  /** Where to go on; the next step without a name. */
  readonly yes?: string;
  readonly no?: string;
}

const steps = (arch: keyof typeof NUMBERS, kind: FilterKind): ReadonlyArray<Step> => {
  const calls = NUMBERS[arch];
  const refused = [calls.setns, calls.addKey, calls.requestKey, calls.keyctl, IO_URING_SETUP];
  const families = [AF_INET, AF_INET6, ...(kind === "browser" ? [AF_UNIX] : [])];
  const results: ReadonlyArray<Result> = ["allowed", "refused", "unknown", "killed"];
  return [
    // 32-bit calls have other numbers.
    { code: LOAD, k: ARCH },
    { code: EQUAL, k: calls.arch, no: "killed" },
    { code: LOAD, k: CALL },
    { code: AT_LEAST, k: X32_CALLS, yes: "killed" },
    { code: EQUAL, k: calls.socket, yes: "socket" },
    { code: EQUAL, k: calls.socketpair, yes: "pair" },
    { code: EQUAL, k: calls.clone, yes: "namespace" },
    { code: EQUAL, k: calls.unshare, yes: "namespace" },
    // Its flags lie in memory, where a filter cannot look; libc then takes `clone`.
    { code: EQUAL, k: CLONE3, yes: "unknown" },
    { code: EQUAL, k: calls.listen, yes: kind === "browser" ? "allowed" : "refused" },
    // A ring makes sockets that no filter sees; all sandboxes would share the server's keyring.
    ...refused.map((k) => ({ code: EQUAL, k, yes: "refused" })),
    { code: RETURN, k: RESULTS.allowed },

    { at: "socket", code: LOAD, k: argument(0) },
    ...families.map((k) => ({ code: EQUAL, k, yes: "allowed" })),
    { code: EQUAL, k: AF_NETLINK, no: "refused" },
    { code: LOAD, k: argument(2) },
    // `getaddrinfo` asks it for this machine's addresses.
    { code: EQUAL, k: NETLINK_ROUTE, yes: "allowed", no: "refused" },

    // Pipes between a program's own processes; a datagram pair could still send to any name.
    { at: "pair", code: LOAD, k: argument(1) },
    { code: AND, k: 0xf },
    { code: EQUAL, k: SOCK_STREAM, yes: "allowed" },
    { code: EQUAL, k: SOCK_SEQPACKET, yes: "allowed", no: "refused" },

    { at: "namespace", code: LOAD, k: argument(0) },
    { code: ANY_BIT, k: CLONE_NEWUSER, yes: "refused", no: "allowed" },

    ...results.map((at) => ({ at, code: RETURN, k: RESULTS[at] })),
  ];
};

/** Undefined for a processor whose call numbers this file does not list. */
export const sandboxFilter = (
  arch: NodeJS.Architecture,
  kind: FilterKind,
): Uint8Array | undefined => {
  if (arch !== "x64" && arch !== "arm64") return undefined;
  const program = steps(arch, kind);
  const bytes = new DataView(new ArrayBuffer(program.length * 8));
  const jump = (from: number, to: string | undefined) =>
    to === undefined ? 0 : program.findIndex((step) => step.at === to) - from - 1;
  for (const [index, step] of program.entries()) {
    bytes.setUint16(index * 8, step.code, true);
    bytes.setUint8(index * 8 + 2, jump(index, step.yes));
    bytes.setUint8(index * 8 + 3, jump(index, step.no));
    bytes.setUint32(index * 8 + 4, step.k, true);
  }
  return new Uint8Array(bytes.buffer);
};
