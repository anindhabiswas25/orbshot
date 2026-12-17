// Clock offset and uncertainty (ORB-LAB-001 §C): local wall clock vs devnet
// and PER block time, plus the host's NTP state. Block times have 1 s
// resolution, so each sample's offset is only known to within ±(0.5 s + RTT/2);
// the median over many samples is reported with that bound.
//
//   tsx --env-file=../.env src/lab/clock.ts [--samples 20] > clock.json
import { execFileSync } from "node:child_process";
import { Connection } from "@solana/web3.js";
import { conn, now, sleep, TEE } from "./common.ts";

const n = Number(process.argv[process.argv.indexOf("--samples") + 1] || 20);
const tee = new Connection(TEE, "confirmed");
const sample = async (c: Connection) => {
  const a = now();
  const slot = await c.getSlot("confirmed");
  const bt = await c.getBlockTime(slot);
  const b = now();
  return { offset_ms: bt === null ? null : bt * 1000 - (a + b) / 2, rtt_ms: b - a };
};
const med = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)] ?? null;
const out: Record<string, unknown> = { measured_at: new Date().toISOString(), samples: n };
for (const [name, c] of [["devnet", conn], ["per", tee]] as const) {
  const s: { offset_ms: number | null; rtt_ms: number }[] = [];
  for (let i = 0; i < n; i++) {
    s.push(await sample(c).catch(() => ({ offset_ms: null, rtt_ms: NaN })));
    await sleep(250);
  }
  const offs = s.map((x) => x.offset_ms).filter((x): x is number => x !== null);
  const rtts = s.map((x) => x.rtt_ms).filter((x) => Number.isFinite(x));
  out[name] = {
    median_offset_ms: med(offs) === null ? null : Math.round(med(offs)!), min_offset_ms: Math.round(Math.min(...offs)), max_offset_ms: Math.round(Math.max(...offs)),
    median_rtt_ms: Math.round(med(rtts) ?? NaN), uncertainty_ms: Math.round(500 + (med(rtts) ?? 0) / 2), note: "chain/PER block time (1 s resolution) minus local wall clock at the request midpoint",
  };
}
try {
  out.host_ntp = execFileSync("timedatectl", ["show", "-p", "NTPSynchronized", "-p", "NTP", "-p", "Timezone"], { encoding: "utf8" }).trim().split("\n");
} catch {
  out.host_ntp = "timedatectl unavailable";
}
console.log(JSON.stringify(out, null, 2));
process.exit(0);
