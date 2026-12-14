// Advisory base-layer clock for the tick's display phase (pre_start/active/
// locked/ended) and the freeze at t_end. The program's Clock is the only
// authority for input windows; this never gates anything on-chain.
import type { Connection } from "@solana/web3.js";

export class ChainClock {
  private offsets: number[] = [];
  constructor(private conn: Connection) {}

  /** Samples (block time - local time); block time has 1 s resolution, so take the median of recent samples. */
  async sync() {
    const slot = await this.conn.getSlot("confirmed");
    const t = await this.conn.getBlockTime(slot);
    if (t === null) return;
    this.offsets.push(t * 1000 + 500 - Date.now());
    if (this.offsets.length > 9) this.offsets.shift();
  }

  get offsetMs() {
    if (!this.offsets.length) return 0;
    const s = [...this.offsets].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)]!;
  }

  nowMs() {
    return Date.now() + this.offsetMs;
  }
}
