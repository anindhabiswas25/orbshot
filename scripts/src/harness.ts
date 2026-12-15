// Shared devnet-gate harness: run the services as real processes, drive the
// CLI, wait on conditions. Used by devnet-step7 and devnet-step8.
import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import type { Keypair } from "@solana/web3.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { log, root, sleep } from "./devnet.ts";

export const RPC = process.env.SOLANA_RPC_URL!;

// ------------------------------------------------------------- schemas

const schemaDir = new URL("packages/contracts/schemas/", root);
export const ajv = new Ajv2020({ strict: false, allErrors: true });
for (const f of readdirSync(schemaDir)) ajv.addSchema(JSON.parse(readFileSync(new URL(f, schemaDir), "utf8")));
export const serverEvent = ajv.getSchema("https://orbshot.dev/schemas/ws.schema.json#/$defs/ServerEvent")!;

// ------------------------------------------------------------ services

export interface Service {
  name: string;
  child: ChildProcess;
  lines: any[];
  exited: Promise<void>;
}

export class Harness {
  readonly services: Service[] = [];
  readonly runDir: URL;
  readonly api: string;

  /**
   * GATE_EXTERNAL=1: the services already run (e.g. the docker compose
   * stack); `start` spawns nothing and the gate talks to GATE_API_URL.
   */
  readonly external = process.env.GATE_EXTERNAL === "1";

  constructor(name: string, readonly apiPort = 18080) {
    this.runDir = new URL(`var/${name}/`, root);
    mkdirSync(this.runDir, { recursive: true });
    this.api = this.external ? (process.env.GATE_API_URL ?? "http://127.0.0.1:8080") : `http://127.0.0.1:${apiPort}`;
  }

  start(name: string, dir: string, env: Record<string, string> = {}): Service {
    if (this.external) {
      log("service_external", { name });
      return { name, child: { pid: undefined } as any, lines: [], exited: Promise.resolve() };
    }
    const out = createWriteStream(new URL(`${name}.log`, this.runDir), { flags: "a" });
    const child = spawn("npx", ["tsx", "--env-file=../../.env", "src/main.ts"], {
      cwd: new URL(dir, root),
      env: { ...process.env, ...env }, // set values win over --env-file
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const s: Service = { name, child, lines: [], exited: new Promise((r) => child.on("exit", () => r())) };
    let buf = "";
    child.stdout!.on("data", (d: Buffer) => {
      out.write(d);
      buf += d.toString();
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          s.lines.push(JSON.parse(line));
        } catch {
          /* not JSON */
        }
      }
    });
    child.stderr!.on("data", (d: Buffer) => out.write(d));
    this.services.push(s);
    log("service_started", { name, env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, /KEY|SECRET|TOKEN|PASSWORD/i.test(k) ? "(set)" : v])) });
    return s;
  }

  worker(name = "worker", env: Record<string, string> = {}) {
    return this.start(name, "services/worker/", env);
  }
  apiService(name = "api") {
    return this.start(name, "services/api/", { API_PORT: String(this.apiPort), API_PUBLIC_URL: this.api });
  }
  gateway(name = "gateway") {
    return this.start(name, "services/market-gateway/");
  }

  async stop(s: Service, signal: NodeJS.Signals = "SIGTERM") {
    if (this.external) return;
    try {
      process.kill(-s.child.pid!, signal);
    } catch {
      /* gone */
    }
    await Promise.race([s.exited, sleep(15_000)]);
    try {
      process.kill(-s.child.pid!, "SIGKILL");
    } catch {
      /* gone */
    }
    const i = this.services.indexOf(s);
    if (i >= 0) this.services.splice(i, 1);
    log("service_stopped", { name: s.name, signal });
  }

  async stopAll() {
    for (const s of [...this.services]) await this.stop(s);
  }

  async apiReady() {
    await until("api ready", async () => (await fetch(`${this.api}/health/ready`)).ok, 120_000);
  }

  // --------------------------------------------------------------- CLI

  static readonly CLI = new URL("packages/cli/bin/orbshot", root).pathname;

  /** One CLI invocation with --json; returns its JSON lines and exit code. */
  cli(args: string[], timeoutMs = 600_000): Promise<{ code: number; out: any[]; err: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(Harness.CLI, [...args, "--json", "--api", this.api, "--rpc", RPC], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      const t = setTimeout(() => (child.kill("SIGKILL"), reject(new Error(`orbshot ${args[0]} timed out`))), timeoutMs);
      child.on("exit", (code) => {
        clearTimeout(t);
        const lines = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
        resolve({ code: code ?? -1, out: lines, err });
      });
    });
  }

  async ok(args: string[]) {
    const r = await this.cli(args);
    if (r.code !== 0) throw new Error(`orbshot ${args.join(" ")} failed (${r.code}): ${JSON.stringify(r.out)} ${r.err.slice(0, 500)}`);
    return r.out;
  }

  async status(ref: string) {
    return (await this.ok(["status", ref]))[0];
  }

  async get(path: string) {
    return (await (await fetch(this.api + path)).json()) as any;
  }

  /** `orbshot watch` as a background process collecting every message. */
  watch(roundId: string) {
    const msgs: { at: number; m: any }[] = [];
    const child = spawn(Harness.CLI, ["watch", roundId, "--json", "--api", this.api], { stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        msgs.push({ at: Date.now(), m: JSON.parse(buf.slice(0, i)) });
        buf = buf.slice(i + 1);
      }
    });
    return { msgs, stop: () => child.kill("SIGTERM") };
  }

  keyFile(name: string, k: Keypair) {
    const p = new URL(`${name}-keypair.json`, this.runDir);
    writeFileSync(p, JSON.stringify(Array.from(k.secretKey)), { mode: 0o600 });
    return p.pathname;
  }
}

export async function until<T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 300_000, every = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

export const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]!;
