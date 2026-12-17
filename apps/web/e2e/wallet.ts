// TEST-ONLY Wallet Standard wallet for browser tests. It registers through
// the public Wallet Standard event protocol, exactly as a browser extension
// does; the app has no test switch. The secret key never enters the page:
// the page asks the Node test process (exposeFunction) for each signature,
// and the test decides to sign, reject or delay. Keys are isolated devnet
// harness keys (keys/harness, gitignored).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import nacl from "tweetnacl";
import { Keypair, Transaction, VersionedTransaction } from "@solana/web3.js";
import type { Page } from "@playwright/test";

export const ROOT = resolve(import.meta.dirname, "../../..");
export function harnessKey(name: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(resolve(ROOT, `keys/harness/${name}.json`), "utf8"))));
}

/** Local combined chain keys (keys/local, gitignored): valueless local SOL only. */
export function localKey(name: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(resolve(ROOT, `keys/local/${name}.json`), "utf8"))));
}

export interface WalletControl {
  /** Next transaction signature request is rejected as if the user declined. */
  rejectNextTx: boolean;
  /** Never answer transaction requests (offer expiry tests). */
  ignoreTx: boolean;
  chains: string[];
  log: { kind: "message" | "transaction"; at: number; decision: string }[];
}

export async function installTestWallet(page: Page, kp: Keypair, opts: Partial<WalletControl> = {}): Promise<WalletControl> {
  const ctl: WalletControl = { rejectNextTx: false, ignoreTx: false, chains: ["solana:devnet"], log: [], ...opts };
  await page.exposeFunction("__orbTestWalletSign", async (kind: "message" | "transaction", b64: string) => {
    const bytes = Buffer.from(b64, "base64");
    if (kind === "message") {
      ctl.log.push({ kind, at: Date.now(), decision: "signed" });
      return { ok: true, b64: Buffer.from(nacl.sign.detached(bytes, kp.secretKey)).toString("base64") };
    }
    if (ctl.ignoreTx) {
      ctl.log.push({ kind, at: Date.now(), decision: "ignored" });
      return new Promise(() => {}); // never answers
    }
    if (ctl.rejectNextTx) {
      ctl.rejectNextTx = false;
      ctl.log.push({ kind, at: Date.now(), decision: "rejected" });
      return { ok: false, error: "User rejected the request." };
    }
    ctl.log.push({ kind, at: Date.now(), decision: "signed" });
    let out: Uint8Array;
    try {
      const tx = Transaction.from(bytes);
      tx.partialSign(kp);
      out = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    } catch {
      const v = VersionedTransaction.deserialize(bytes);
      v.sign([kp]);
      out = v.serialize();
    }
    return { ok: true, b64: Buffer.from(out).toString("base64") };
  });
  await page.addInitScript(({ address, pk, chains }) => {
    const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
    const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const sign = async (kind: string, bytes: Uint8Array) => {
      const r = await (window as unknown as { __orbTestWalletSign: (k: string, b: string) => Promise<{ ok: boolean; b64?: string; error?: string }> }).__orbTestWalletSign(kind, toB64(bytes));
      if (!r.ok) throw Object.assign(new Error(r.error), { code: 4001 });
      return fromB64(r.b64!);
    };
    const account = { address, publicKey: Uint8Array.from(pk), chains, features: ["solana:signMessage", "solana:signTransaction"] };
    const listeners: ((p: unknown) => void)[] = [];
    const wallet = {
      version: "1.0.0", name: "Orbshot Test Wallet", chains,
      icon: "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" fill="#9ae6b4"/></svg>'),
      accounts: [] as unknown[],
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => ((wallet.accounts = [account]), { accounts: wallet.accounts }) },
        "standard:disconnect": { version: "1.0.0", disconnect: async () => void (wallet.accounts = []) },
        "standard:events": { version: "1.0.0", on: (_e: string, l: (p: unknown) => void) => (listeners.push(l), () => void listeners.splice(listeners.indexOf(l), 1)) },
        "solana:signMessage": { version: "1.0.0", signMessage: async (...ins: { message: Uint8Array }[]) => Promise.all(ins.map(async (i) => ({ signedMessage: i.message, signature: await sign("message", i.message) }))) },
        "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: ["legacy", 0], signTransaction: async (...ins: { transaction: Uint8Array }[]) => Promise.all(ins.map(async (i) => ({ signedTransaction: await sign("transaction", i.transaction) }))) },
      },
    };
    (window as unknown as { __orbTestWalletChange: () => void }).__orbTestWalletChange = () => listeners.forEach((l) => l({ accounts: wallet.accounts }));
    const cb = ({ register }: { register: (w: unknown) => void }) => register(wallet);
    try {
      window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: cb }));
    } catch { /* ignore */ }
    window.addEventListener("wallet-standard:app-ready", ((e: CustomEvent) => cb(e.detail)) as EventListener);
  }, { address: kp.publicKey.toBase58(), pk: Array.from(kp.publicKey.toBytes()), chains: ctl.chains });
  return ctl;
}
