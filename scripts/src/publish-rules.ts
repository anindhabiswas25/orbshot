// Publishes the next rules version from deployments/rules-v<N>.devnet.json
// (admin = operator key). Checks the SDK config hash against the program's
// own check_rules first, publishes only if the chain's active version is
// N-1, then verifies the stored hash. Rounds created afterwards use v<N>;
// existing rounds keep the rules they committed to.
//
//   pnpm --filter @orbshot/scripts publish-rules -- 2
import { readFileSync } from "node:fs";
import { SystemProgram } from "@solana/web3.js";
import { configHash } from "@orbshot/sdk";
import { accounts, assertDevnet, configPda, log, m, operator, root, rulesArg, rulesFromWire, rulesPda } from "./devnet.ts";

const version = Number(process.argv[process.argv.length - 1]);
if (!Number.isInteger(version) || version < 2) throw new Error("usage: publish-rules <version>=2..");
await assertDevnet();
const wire = JSON.parse(readFileSync(new URL(`deployments/rules-v${version}.devnet.json`, root), "utf8"));
const rules = rulesFromWire(wire);
if (rules.version !== version) throw new Error(`file says version ${rules.version}`);
const sdkHash = Buffer.from(configHash(rules)).toString("hex");
const programHash = Buffer.from(await m.checkRules(rulesArg(rules)).accounts({}).view()).toString("hex");
if (sdkHash !== programHash) throw new Error(`hash mismatch: sdk ${sdkHash} program ${programHash}`);

const config = await accounts.config.fetch(configPda);
if (config.activeRulesVersion === version) log("already_published", { version });
else if (config.activeRulesVersion !== version - 1) throw new Error(`active rules v${config.activeRulesVersion}; publish v${version - 1} first`);
else {
  const sig = await m
    .publishRules(rulesArg(rules))
    .accountsStrict({ config: configPda, rulesAccount: rulesPda(version), admin: operator.publicKey, systemProgram: SystemProgram.programId })
    .rpc();
  log("publish_rules", { version, sig });
}
const stored = await accounts.rules.fetch(rulesPda(version));
const chainHash = Buffer.from(stored.configHash).toString("hex");
if (chainHash !== sdkHash) throw new Error(`stored hash ${chainHash} != ${sdkHash}`);
log("rules_active", { version: (await accounts.config.fetch(configPda)).activeRulesVersion, hash: chainHash, rules: rulesPda(version).toBase58() });
process.exit(0);
