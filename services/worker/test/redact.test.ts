import { test } from "node:test";
import assert from "node:assert/strict";
import { logLine, redact } from "../src/redact.ts";
import { errorCode } from "../src/tx.ts";

test("TEE token, RPC api-key and DB password are redacted", () => {
  const s = redact(
    'request to https://devnet-tee.magicblock.app?token=eyJhbGciOi.abc-123 failed; ' +
      "https://devnet.helius-rpc.com/?api-key=0123abcd-ef&x=1 postgres://orbshot:s3cr3t@127.0.0.1:54329/orbshot",
  );
  for (const secret of ["eyJhbGciOi", "0123abcd", "s3cr3t"]) assert.ok(!s.includes(secret), s);
  assert.ok(s.includes("token=***") && s.includes("api-key=***&x=1") && s.includes("orbshot:***@127.0.0.1"));
});

test("log lines and stored error codes are redacted", () => {
  assert.ok(!logLine({ error: "fetch https://x?token=SECRET" }).includes("SECRET"));
  assert.ok(!errorCode(new Error("FetchError: https://x/?token=SECRET timed out")).includes("SECRET"));
  assert.equal(errorCode(new Error("Error Code: InputClosed. ?token=SECRET")), "InputClosed");
});
