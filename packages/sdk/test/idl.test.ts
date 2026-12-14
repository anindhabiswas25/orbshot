// The SDK's error list and program ID must match the generated IDL.
// Run `anchor build` first; CI does.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { ERROR_CODE_OFFSET, ORBSHOT_ERRORS, ORBSHOT_PROGRAM_ID } from "../src/index.ts";

const idlPath = new URL("../../../target/idl/orbshot.json", import.meta.url);

test("errors and program ID match the IDL", { skip: !existsSync(idlPath) && "run anchor build first" }, () => {
  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  assert.equal(idl.address, ORBSHOT_PROGRAM_ID);
  const fromIdl = idl.errors.map((e: { code: number; name: string }) => [e.code, e.name]);
  const fromSdk = ORBSHOT_ERRORS.map((name, i) => [ERROR_CODE_OFFSET + i, name]);
  assert.deepEqual(fromSdk, fromIdl);
});

// Services load the checked-in IDL; it must equal the build output.
test("checked-in IDL matches the build", { skip: !existsSync(idlPath) && "run anchor build first" }, () => {
  const built = JSON.parse(readFileSync(idlPath, "utf8"));
  const shipped = JSON.parse(readFileSync(new URL("../idl/orbshot.json", import.meta.url), "utf8"));
  assert.deepEqual(shipped, built, "run: cp target/idl/orbshot.json packages/sdk/idl/");
});
