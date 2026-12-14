// Event extraction from transaction logs.
//
// Anchor's EventParser drops events our program emits when it is invoked by
// another program first (the MagicBlock VRF callback: Vrf1… invoke [1] ->
// orbshot invoke [2] -> "Program data: …"). This walks the invoke stack and
// returns every "Program data:" payload logged while `programId` is the
// executing program, at any depth. Anchor `emit!` writes events that way.

const INVOKE = /^Program (\S+) invoke \[(\d+)\]$/;
const EXIT = /^Program (\S+) (success|failed)/;
const DATA = "Program data: ";

/** Base64 event payloads emitted by `programId`, in log order. */
export function programEventData(logs: readonly string[], programId: string): string[] {
  const stack: string[] = [];
  const out: string[] = [];
  for (const line of logs) {
    const inv = INVOKE.exec(line);
    if (inv) {
      // Depth is authoritative: resync if a truncated log skipped an exit.
      stack.length = Number(inv[2]) - 1;
      stack.push(inv[1]!);
      continue;
    }
    if (EXIT.test(line)) {
      stack.pop();
      continue;
    }
    if (line.startsWith(DATA) && stack[stack.length - 1] === programId) out.push(line.slice(DATA.length));
  }
  return out;
}

/** Decode with an Anchor-style coder (`coder.events.decode`); unknown payloads are skipped. */
export function decodeProgramEvents<E extends { name: string; data: unknown }>(
  logs: readonly string[],
  programId: string,
  decode: (b64: string) => E | null,
): E[] {
  const out: E[] = [];
  for (const b64 of programEventData(logs, programId)) {
    const ev = decode(b64);
    if (ev) out.push(ev);
  }
  return out;
}
