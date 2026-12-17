// Wallet Standard connection (ORB-UX-001 §6). Any wallet that registers
// through the standard protocol and supports the pinned chain, message
// signing and transaction signing is listed. Nothing signs on page load. No
// seed phrase is ever requested. The app holds no wallet secret.
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";

export const F = {
  connect: "standard:connect",
  disconnect: "standard:disconnect",
  events: "standard:events",
  signMessage: "solana:signMessage",
  signTransaction: "solana:signTransaction",
} as const;

export interface WalletInfo {
  name: string;
  icon: string;
  wallet: Wallet;
  supportsChain: boolean;
}

type Feat<T> = { [k: string]: T };

export function listWallets(chain: string): WalletInfo[] {
  return getWallets()
    .get()
    .filter((w) => F.connect in w.features && F.signMessage in w.features && F.signTransaction in w.features)
    .map((w) => ({ name: w.name, icon: w.icon, wallet: w, supportsChain: w.chains.includes(chain as `${string}:${string}`) }));
}

export function onWalletsChanged(cb: () => void): () => void {
  const api = getWallets();
  const a = api.on("register", cb);
  const b = api.on("unregister", cb);
  return () => (a(), b());
}

export class ConnectedWallet {
  private off: (() => void) | null = null;
  constructor(readonly wallet: Wallet, readonly account: WalletAccount, readonly chain: string) {}

  get address() {
    return this.account.address;
  }

  static async connect(w: Wallet, chain: string): Promise<ConnectedWallet> {
    if (!w.chains.includes(chain as `${string}:${string}`)) throw new Error(`${w.name} does not support ${chain}`);
    const c = (w.features as Feat<{ connect: (i?: { silent?: boolean }) => Promise<{ accounts: readonly WalletAccount[] }> }>)[F.connect]!;
    const { accounts } = await c.connect();
    const acc = accounts.find((a) => a.chains.includes(chain as `${string}:${string}`)) ?? accounts[0];
    if (!acc) throw new Error("the wallet returned no account");
    return new ConnectedWallet(w, acc, chain);
  }

  /** Account or chain change: the caller drops sessions and sockets. */
  onChange(cb: () => void) {
    const ev = (this.wallet.features as Feat<{ on: (e: "change", l: (p: unknown) => void) => () => void }>)[F.events];
    if (ev) this.off = ev.on("change", () => cb());
  }

  async signMessage(message: Uint8Array): Promise<Uint8Array> {
    const f = (this.wallet.features as Feat<{ signMessage: (...i: { account: WalletAccount; message: Uint8Array }[]) => Promise<readonly { signature: Uint8Array }[]> }>)[F.signMessage]!;
    const [out] = await f.signMessage({ account: this.account, message });
    if (!out) throw new Error("no signature returned");
    return out.signature;
  }

  /** Signs (does not send) a serialized transaction for the pinned chain. */
  async signTransaction(tx: Uint8Array): Promise<Uint8Array> {
    const f = (this.wallet.features as Feat<{ signTransaction: (...i: { account: WalletAccount; transaction: Uint8Array; chain: string }[]) => Promise<readonly { signedTransaction: Uint8Array }[]> }>)[F.signTransaction]!;
    const [out] = await f.signTransaction({ account: this.account, transaction: tx, chain: this.chain });
    if (!out) throw new Error("no signed transaction returned");
    return out.signedTransaction;
  }

  async disconnect() {
    this.off?.();
    const d = (this.wallet.features as Feat<{ disconnect: () => Promise<void> }>)[F.disconnect];
    await d?.disconnect().catch(() => {});
  }
}

/** A wallet rejection (user declined) vs other failures. */
export function isRejection(e: unknown): boolean {
  const m = String((e as Error)?.message ?? e).toLowerCase();
  const c = (e as { code?: number })?.code;
  return c === 4001 || /reject|declin|denied|cancel/.test(m);
}
