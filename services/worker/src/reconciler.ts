// Reconciler (PRD §11.1): compares what the chain owes with what the vaults
// hold. It alerts and pauses new rounds on a shortfall; it never "corrects"
// anything, because only the program moves money.
import { cancelledEntitlement, finalizedEntitlement } from "@orbshot/sdk";
import type { PublicKey } from "@solana/web3.js";
import type { Chain } from "./chain.ts";
import { alert, resolveAlert, setPause, type Db } from "./db.ts";
import { vaultDiscrepancy } from "./metrics.ts";

export interface VaultCheck {
  round: string;
  expected: bigint;
  actual: bigint;
  outstanding: bigint;
  unclaimedEntitlements: bigint | null;
}

/** Pure invariant: vault = rent minimum + gross − claimed (surplus is only a donation). */
export function vaultInvariant(rentMin: bigint, gross: bigint, claimed: bigint, actual: bigint) {
  const expected = rentMin + gross - claimed;
  return { expected, shortfall: actual < expected, surplus: actual > expected };
}

export class Reconciler {
  private rentMin = new Map<number, bigint>();

  constructor(
    private db: Db,
    private chain: Chain,
    private minKeeperLamports = BigInt(process.env.KEEPER_MIN_LAMPORTS ?? 200_000_000),
  ) {}

  async checkRound(roundKey: PublicKey, now: number): Promise<VaultCheck | null> {
    const read = await this.chain.readRound(roundKey);
    if (!read) return null;
    const key = roundKey.toBase58();
    const r = read.round;
    const phase = Object.keys(r.status)[0]!;
    const big = (v: any) => BigInt(v.toString());
    const gross = big(r.grossDeposits);
    const claimed = big(r.claimedTotal);
    const outstanding = gross - claimed;

    // Unresolved past its deadline.
    const terminal = phase === "finalized" || phase === "cancelled";
    const deadline = Number(r.settleDeadline);
    if (!terminal && deadline > 0 && now > deadline + 60) await alert(this.db, "round_past_deadline", "warning", `phase ${phase}`, key);
    else await resolveAlert(this.db, "round_past_deadline", key);

    // Records still delegated well after t_end.
    const stuck = read.shots.filter((s) => s?.owner.equals(this.chain.cfg.delegationProgram)).length;
    if (stuck && Number(r.tEnd) > 0 && now > Number(r.tEnd) + 120)
      await alert(this.db, "stuck_delegation", "warning", `${stuck} record(s) still delegated`, key);
    else await resolveAlert(this.db, "stuck_delegation", key);

    if (!read.vault) {
      vaultDiscrepancy.remove({ round_id: r.roundId.toString() });
      if (outstanding !== 0n) await alert(this.db, "vault_missing", "critical", `vault closed with ${outstanding} outstanding`, key);
      return null;
    }
    const len = read.vault.data.length;
    if (!this.rentMin.has(len)) this.rentMin.set(len, BigInt(await this.chain.conn.getMinimumBalanceForRentExemption(len)));
    const actual = BigInt(read.vault.lamports);
    const inv = vaultInvariant(this.rentMin.get(len)!, gross, claimed, actual);
    vaultDiscrepancy.set({ round_id: r.roundId.toString() }, Number(actual - inv.expected));

    // Terminal rounds: the SDK's entitlements must account for exactly what is outstanding.
    let unclaimed: bigint | null = null;
    if (terminal) {
      const entry = big(r.entryLamports);
      unclaimed = 0n;
      for (const [seat, e] of read.entries.entries()) {
        if (!e || e.claimed) continue;
        unclaimed +=
          phase === "cancelled" ? cancelledEntitlement(entry) : finalizedEntitlement(seat, r.entryCount, entry, r.validBitmap, r.winnerBitmap);
      }
      if (unclaimed !== outstanding)
        await alert(this.db, "liability_mismatch", "critical", `entitlements ${unclaimed} != outstanding ${outstanding}`, key);
      else await resolveAlert(this.db, "liability_mismatch", key);
    }

    if (inv.shortfall) {
      await alert(this.db, "vault_shortfall", "critical", `vault ${actual} < expected ${inv.expected}`, key);
      await setPause(this.db, `vault_shortfall ${key}`);
    } else {
      await resolveAlert(this.db, "vault_shortfall", key);
      if (inv.surplus) await alert(this.db, "vault_surplus", "info", `vault ${actual} > expected ${inv.expected}`, key);
    }
    return { round: key, expected: inv.expected, actual, outstanding, unclaimedEntitlements: unclaimed };
  }

  async checkBalances() {
    for (const [name, kp] of [
      ["keeper", this.chain.cfg.keeper],
      ["sponsor", this.chain.cfg.sponsor],
    ] as const) {
      const bal = BigInt(await this.chain.conn.getBalance(kp.publicKey, "confirmed"));
      if (bal < this.minKeeperLamports) await alert(this.db, `${name}_low_balance`, "warning", `${name} has ${bal} lamports`);
      else await resolveAlert(this.db, `${name}_low_balance`);
    }
  }
}
