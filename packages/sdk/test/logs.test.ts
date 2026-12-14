import { test } from "node:test";
import assert from "node:assert/strict";
import { programEventData } from "../src/logs.ts";

const P = "7sLK3cgx5uFiBTUzpba3jAbnw73JnADz2xJ1iKKLhZFh";
const VRF = "Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz";
const CB = "ComputeBudget111111111111111111111111111111";

test("top-level events", () => {
  const logs = [`Program ${P} invoke [1]`, "Program log: x", "Program data: AAA=", `Program ${P} consumed 1 of 2 compute units`, `Program ${P} success`];
  assert.deepEqual(programEventData(logs, P), ["AAA="]);
});

test("event from a CPI into the program (VRF callback) is kept", () => {
  const logs = [
    `Program ${CB} invoke [1]`, `Program ${CB} success`,
    `Program ${VRF} invoke [1]`,
    `Program ${P} invoke [2]`, "Program data: CALLBACK=", `Program ${P} success`,
    `Program ${VRF} success`,
  ];
  assert.deepEqual(programEventData(logs, P), ["CALLBACK="]);
});

test("data logged by other programs, including ones we call, is ignored", () => {
  const logs = [
    `Program ${P} invoke [1]`, "Program data: OURS1=",
    `Program ${VRF} invoke [2]`, "Program data: THEIRS=", `Program ${VRF} success`,
    "Program data: OURS2=", `Program ${P} success`,
    `Program ${VRF} invoke [1]`, "Program data: THEIRS2=", `Program ${VRF} success`,
  ];
  assert.deepEqual(programEventData(logs, P), ["OURS1=", "OURS2="]);
});

test("a failed inner call pops the stack", () => {
  const logs = [`Program ${VRF} invoke [1]`, `Program ${P} invoke [2]`, `Program ${P} failed: custom program error: 0x1`, "Program data: X=", `Program ${VRF} failed`];
  assert.deepEqual(programEventData(logs, P), []);
});
