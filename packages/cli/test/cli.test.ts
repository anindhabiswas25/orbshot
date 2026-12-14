import assert from "node:assert/strict";
import { test } from "node:test";
import { programError, sol } from "../src/lib.ts";

test("programError maps custom codes from objects, JSON text and escaped messages", () => {
  assert.equal(programError({ InstructionError: [0, { Custom: 6015 }] }), "InputClosed");
  assert.equal(programError('PER transaction failed: {"InstructionError":[0,{"Custom":6019}]}'), "InvalidRevision");
  assert.equal(programError(JSON.stringify('x {"Custom":6004}')), "LobbyFull");
  assert.equal(programError("blockhash not found"), null);
});

test("sol formats lamports exactly", () => {
  assert.equal(sol(150_000_000n), "0.150000000 SOL");
  assert.equal(sol("1000000001"), "1.000000001 SOL");
});
