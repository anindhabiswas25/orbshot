// RulesV2 fixed 288-byte encoding and hash (crates/orbshot-spec/src/rules.rs).

import { concat, hashv, i64, le, readLe, u16, u32, u64, u8, utf8 } from "./bytes.ts";

export const RULES_LEN = 288;
/** Product-approved ceiling for first-time mining setup (lamports). */
export const MAX_APPROVED_SETUP_LAMPORTS = 8_000_000n;
export const MAX_ASSETS = 8;

export interface Asset {
  assetId: number;
  ticker: string;
  lazerFeedId: number;
  exponent: number;
  cellStepPpb: bigint;
}

export interface RulesV2 {
  version: number;
  entryLamports: bigint;
  minPlayers: number;
  maxPlayers: number;
  maxMarketShots: number;
  maxExtras: number;
  offerS: number;
  prepTimeoutS: number;
  startLeadS: number;
  predictionS: number;
  suspenseS: number;
  settlementWindowS: number;
  extraUnitLamports: bigint;
  setupCapMax: bigint;
  admissionMinSlots: bigint;
  deployGuardSlots: bigint;
  channel: number;
  maxConfBps: number;
  maxStalenessUs: bigint;
  maxPriceMantissa: bigint;
  maxAbsReturnPpb: bigint;
  settlementPolicy: number;
  miningPolicy: number;
  queuePolicy: number;
  mapVersion: number;
  assets: Asset[];
}

export function encodeRules(r: RulesV2): Uint8Array {
  if (r.assets.length > MAX_ASSETS) throw new RangeError("too many assets");
  const parts: Uint8Array[] = [
    u32(r.version),
    u64(r.entryLamports),
    Uint8Array.of(r.minPlayers, r.maxPlayers, r.maxMarketShots, r.maxExtras),
    ...[r.offerS, r.prepTimeoutS, r.startLeadS, r.predictionS, r.suspenseS].map(u16),
    u32(r.settlementWindowS),
    ...[r.extraUnitLamports, r.setupCapMax, r.admissionMinSlots, r.deployGuardSlots].map(u64),
    u8(r.channel),
    u16(r.maxConfBps),
    ...[r.maxStalenessUs, r.maxPriceMantissa, r.maxAbsReturnPpb].map(u64),
    ...[r.settlementPolicy, r.miningPolicy, r.queuePolicy].map(u16),
    Uint8Array.of(r.mapVersion, r.assets.length),
  ];
  for (let i = 0; i < MAX_ASSETS; i++) {
    const a = r.assets[i];
    const ticker = new Uint8Array(8);
    if (a) ticker.set(utf8(a.ticker).slice(0, 8));
    parts.push(u16(a?.assetId ?? 0), ticker, u32(a?.lazerFeedId ?? 0), le(a?.exponent ?? 0, 1, true), u64(a?.cellStepPpb ?? 0n));
  }
  const body = concat(...parts);
  const out = new Uint8Array(RULES_LEN);
  out.set(body);
  return out;
}

export function decodeRules(b: Uint8Array): RulesV2 {
  if (b.length !== RULES_LEN) throw new RangeError("rules length");
  let o = 0;
  const n = (size: number, signed = false) => {
    const v = readLe(b, o, size, signed);
    o += size;
    return v;
  };
  const num = (size: number) => Number(n(size));
  const r: RulesV2 = {
    version: num(4),
    entryLamports: n(8),
    minPlayers: num(1),
    maxPlayers: num(1),
    maxMarketShots: num(1),
    maxExtras: num(1),
    offerS: num(2),
    prepTimeoutS: num(2),
    startLeadS: num(2),
    predictionS: num(2),
    suspenseS: num(2),
    settlementWindowS: num(4),
    extraUnitLamports: n(8),
    setupCapMax: n(8),
    admissionMinSlots: n(8),
    deployGuardSlots: n(8),
    channel: num(1),
    maxConfBps: num(2),
    maxStalenessUs: n(8),
    maxPriceMantissa: n(8),
    maxAbsReturnPpb: n(8),
    settlementPolicy: num(2),
    miningPolicy: num(2),
    queuePolicy: num(2),
    mapVersion: num(1),
    assets: [],
  };
  const count = num(1);
  for (let i = 0; i < MAX_ASSETS; i++) {
    const assetId = num(2);
    const t = b.slice(o, o + 8);
    o += 8;
    const lazerFeedId = num(4);
    const exponent = Number(n(1, true));
    const cellStepPpb = n(8);
    if (i < count) r.assets.push({ assetId, ticker: new TextDecoder().decode(t).replace(/\0+$/, ""), lazerFeedId, exponent, cellStepPpb });
  }
  return r;
}

export const rulesHash = (r: RulesV2 | Uint8Array) => hashv(utf8("orbshot:rules:v2"), r instanceof Uint8Array ? r : encodeRules(r));

/** Private-beta rules version (2-5 seats, allowlist, ordered pair). */
export const RULES_VERSION_BETA = 3;
/** One reserved waiting seat under contention (replaces the 5-seat reservation). */
export const QUEUE_POLICY_V2 = 2;
/** Seats enforced on every beta admission path; internal capacity stays 20. */
export const BETA_MAX_SEATS = 5;
export const INTERNAL_MAX_SEATS = 20;
export const MIN_VALID_PREDICTORS = 2;

/** The isolated non-beta capacity profile (mirrors `capacity_profile_example`). */
export const capacityProfile = (): RulesV2 => ({ ...launchProfile(), maxPlayers: INTERNAL_MAX_SEATS });

/** The single launch profile (mirrors `launch_profile_example`). */
export function launchProfile(): RulesV2 {
  const asset = (assetId: number, ticker: string, lazerFeedId: number, step: bigint): Asset => ({ assetId, ticker, lazerFeedId, exponent: -8, cellStepPpb: step });
  return {
    version: RULES_VERSION_BETA,
    entryLamports: 100_000_000n,
    minPlayers: 2,
    maxPlayers: BETA_MAX_SEATS,
    maxMarketShots: 2,
    maxExtras: 3,
    offerS: 15,
    prepTimeoutS: 60,
    startLeadS: 8,
    predictionS: 12,
    suspenseS: 6,
    settlementWindowS: 120,
    extraUnitLamports: 10_000_000n,
    setupCapMax: MAX_APPROVED_SETUP_LAMPORTS,
    admissionMinSlots: 150n,
    deployGuardSlots: 8n,
    channel: 1,
    maxConfBps: 100,
    maxStalenessUs: 2_000_000n,
    maxPriceMantissa: 1_000_000_000_000_000n,
    maxAbsReturnPpb: 100_000_000n,
    settlementPolicy: 1,
    miningPolicy: 1,
    queuePolicy: QUEUE_POLICY_V2,
    mapVersion: 1,
    assets: [
      asset(1, "BTC", 1, 400_000n),
      asset(2, "ETH", 2, 500_000n),
      asset(3, "SOL", 6, 700_000n),
      asset(4, "DOGE", 13, 900_000n),
      asset(5, "XRP", 14, 800_000n),
      asset(6, "BNB", 15, 500_000n),
    ],
  };
}

export const _i64 = i64;
