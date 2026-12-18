// Early cryptographic verification of the t0 baseline (ORB-LAB-001 §B).
//
// Fetches the exact-time signed Pyth Pro update for t0 with the round's
// (x, y) feeds — the same request the keeper submits — verifies the Ed25519
// signature, that the signer is trusted and unexpired in the on-chain Pyth
// storage account, and the program's check_payload rules. The result is a
// PROVISIONAL baseline: shown as such, timed separately, and promoted to
// chain_confirmed only when the on-chain evidence stores the same payload
// hash. It is never counted as chain-confirmed.
import { createPublicKey, verify } from "node:crypto";
import { type Connection, PublicKey } from "@solana/web3.js";
import { checkBoundaryPayload, hex, parsePythMessage, parsePythPayload, type RulesV2 } from "@orbshot/sdk/v2";

export interface SignedSource {
  url: string;
  key: string;
}

/** POST the price endpoint for the exact boundary; 404 right after the boundary = not aggregated yet. */
export async function fetchBoundary(src: SignedSource, timestampUs: bigint, feeds: number[], deadlineMs: number): Promise<{ message: Uint8Array; attempts: number }> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(src.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${src.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: "fixed_rate@200ms", formats: ["solana"], properties: ["price", "exponent", "confidence", "feedUpdateTimestamp"],
        timestamp: Number(timestampUs), priceFeedIds: feeds, ignoreInvalidFeeds: false, jsonBinaryEncoding: "base64", parsed: false,
      }),
    }).catch(() => null);
    if (res?.ok) {
      const body = (await res.json()) as { solana?: { data: string } };
      if (!body.solana) throw new Error("Pyth response without a solana payload");
      return { message: Uint8Array.from(Buffer.from(body.solana.data, "base64")), attempts: attempt };
    }
    if (res && (res.status === 401 || res.status === 403)) throw new Error(`Pyth HTTP ${res.status}`);
    const wait = res?.status === 404 ? 100 : Math.min(2000, 200 * attempt);
    if (Date.now() + wait > deadlineMs) throw new Error(`signed boundary unavailable (last HTTP ${res?.status ?? "network"})`);
    await new Promise((r) => setTimeout(r, wait));
  }
}

/** Trusted signers (base58 -> expiry unix s) from the Pyth storage account (pyth_lazer_solana_contract::Storage). */
export async function trustedSigners(conn: Connection, storage: PublicKey) {
  const a = await conn.getAccountInfo(storage, "confirmed");
  if (!a) throw new Error("Pyth storage account missing");
  const d = a.data;
  const n = d[8 + 72]!;
  const out = new Map<string, bigint>();
  for (let i = 0; i < n; i++) {
    const o = 8 + 73 + i * 40;
    out.set(new PublicKey(d.subarray(o, o + 32)).toBase58(), d.readBigInt64LE(o + 32));
  }
  return out;
}

export interface Verified {
  prices: [bigint, bigint];
  payloadSha256: string;
  signer: string;
}

/** Full local verification of a Solana-format message for (t0, x, y). Throws on any failure. */
export function verifyBoundary(message: Uint8Array, trusted: Map<string, bigint>, nowS: number, rules: RulesV2, t0: bigint, assetX: number, assetY: number): Verified {
  const m = Buffer.from(message);
  const { signer, payload, payloadHash } = parsePythMessage(message);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), m.subarray(68, 100)]);
  if (!verify(null, payload, createPublicKey({ key: spki, format: "der", type: "spki" }), m.subarray(4, 68))) throw new Error("pyth signature invalid");
  const exp = trusted.get(signer.toBase58());
  if (exp === undefined) throw new Error(`pyth signer ${signer.toBase58()} is not trusted`);
  if (exp <= BigInt(nowS)) throw new Error("pyth signer expired");
  const p = parsePythPayload(payload);
  checkBoundaryPayload(rules, p, t0 * 1_000_000n, assetX, assetY);
  return { prices: [p.feeds[0].price, p.feeds[1].price], payloadSha256: hex(payloadHash), signer: signer.toBase58() };
}

/**
 * The same signed boundary from the Pyth Pro stream: a dedicated
 * subscription for exactly the round's two feeds, channel fixed_rate@200ms,
 * Solana format and the same properties as the HTTP request (so the signed
 * payload is the same bytes the keeper submits). Opened before t0; resolves
 * with the first message whose payload timestamp is exactly `timestampUs`.
 * The caller verifies it like a fetched one; the on-chain evidence hash is
 * still the only promotion to chain_confirmed.
 */
export function streamBoundary(o: { urls: string[]; apiKey: string; feeds: number[]; timestampUs: bigint; deadlineMs: number }): { done: Promise<{ message: Uint8Array; receivedMs: number; url: string }>; close: () => void } {
  let ws: import("ws").WebSocket | null = null;
  let timer: NodeJS.Timeout | null = null;
  let settled = false;
  const close = () => {
    settled = true;
    if (timer) clearTimeout(timer);
    try {
      ws?.close();
    } catch {
      /* closed */
    }
  };
  const done = new Promise<{ message: Uint8Array; receivedMs: number; url: string }>((resolve, reject) => {
    void (async () => {
      const { WebSocket } = await import("ws");
      let i = 0;
      const open = () => {
        if (settled) return;
        const url = o.urls[i++ % o.urls.length]!;
        const s = new WebSocket(url, { headers: { Authorization: `Bearer ${o.apiKey}` }, handshakeTimeout: 5_000 });
        ws = s;
        s.on("open", () => s.send(JSON.stringify({
          type: "subscribe", subscriptionId: 1, priceFeedIds: o.feeds, properties: ["price", "exponent", "confidence", "feedUpdateTimestamp"],
          formats: ["solana"], deliveryFormat: "json", channel: "fixed_rate@200ms", jsonBinaryEncoding: "base64", parsed: false,
        })));
        s.on("message", (raw) => {
          const receivedMs = Date.now();
          let m: any;
          try {
            m = JSON.parse(String(raw));
          } catch {
            return;
          }
          if (m?.type !== "streamUpdated" || !m.solana?.data) return;
          const message = Uint8Array.from(Buffer.from(m.solana.data, "base64"));
          let ts: bigint;
          try {
            ts = parsePythPayload(parsePythMessage(message).payload).timestampUs;
          } catch {
            return;
          }
          if (ts === o.timestampUs) {
            close();
            resolve({ message, receivedMs, url });
          } else if (ts > o.timestampUs) {
            close();
            reject(new Error(`stream passed the boundary (first ${ts} > ${o.timestampUs})`));
          }
        });
        s.on("error", () => undefined);
        s.on("close", () => {
          if (!settled) setTimeout(open, 200);
        });
      };
      open();
      timer = setTimeout(() => {
        close();
        reject(new Error("stream boundary deadline"));
      }, Math.max(0, o.deadlineMs - Date.now()));
    })();
  });
  return { done, close };
}
