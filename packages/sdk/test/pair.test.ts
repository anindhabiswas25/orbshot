// Pair selection and VRF seed vectors from fixtures/reference_model.py.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { selectPair, vrfCallerSeed } from "../src/index.ts";

const V = JSON.parse(readFileSync(new URL("../../../fixtures/scoring_vectors.json", import.meta.url), "utf8"));
const unhex = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));

test("pair selection matches the reference model", () => {
  for (const c of V.pair) {
    assert.deepEqual(selectPair(unhex(c.round_hex), unhex(c.randomness_hex), c.asset_ids), c.expect, JSON.stringify(c));
  }
});

test("VRF caller seed matches the reference model", () => {
  for (const c of V.vrf_caller_seed) {
    assert.equal(Buffer.from(vrfCallerSeed(unhex(c.round_hex), unhex(c.rules_hash_hex))).toString("hex"), c.expect_hex);
  }
});
