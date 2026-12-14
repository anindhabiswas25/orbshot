// Generates openapi.json (OpenAPI 3.1) from the route table below and the
// JSON Schemas in schemas/. The checked-in file must match: test/contracts.test.ts.
import { readFileSync, writeFileSync } from "node:fs";

type Route = {
  method: "get" | "post";
  path: string;
  summary: string;
  data?: string; // schema ref for `data`
  list?: boolean; // data is an array + page cursor
  auth?: boolean;
  body?: string;
  params?: string[];
  query?: string[];
  status?: number;
  /** Error statuses beyond those implied by auth/params (e.g. 404 for a round named in the body). */
  errors?: number[];
};

const D = (name: string) => `domain.schema.json#/$defs/${name}`;
const routes: Route[] = [
  { method: "get", path: "/health/live", summary: "Process alive" },
  { method: "get", path: "/health/ready", summary: "Dependencies and startup checks passed" },
  { method: "get", path: "/v1/config", summary: "Network, program IDs, active rules, assets, endpoints, IDL hash", data: D("PublicConfig") },
  { method: "get", path: "/v1/rounds/current", summary: "Current lobby or round", data: D("RoundSummary"), errors: [404] },
  { method: "get", path: "/v1/rounds", summary: "Public round history", data: D("RoundSummary"), list: true, query: ["cursor", "status", "limit"] },
  { method: "get", path: "/v1/rounds/{round}", summary: "Public rules and current state", data: D("RoundSummary"), params: ["round"] },
  { method: "get", path: "/v1/rounds/{round}/entries", summary: "Wallets, seats and deposits; cells only after reveal", data: D("PublicEntry"), params: ["round"], list: true },
  { method: "get", path: "/v1/rounds/{round}/market", summary: "Latest indicative coordinate and quality", data: D("MarketState"), params: ["round"] },
  { method: "get", path: "/v1/rounds/{round}/result", summary: "Terminal outcome; 409 if not terminal", data: D("RoundResult"), params: ["round"] },
  { method: "get", path: "/v1/rounds/{round}/proof", summary: "Proof bundle; 409 if not terminal", data: D("ProofBundle"), params: ["round"] },
  { method: "get", path: "/v1/wallets/{wallet}/entries", summary: "A wallet's on-chain history", data: D("PublicEntry"), params: ["wallet"], list: true, query: ["cursor", "limit"] },
  { method: "post", path: "/v1/auth/challenge", summary: "Sign-In with Solana challenge (5 min nonce)", body: D("AuthChallengeRequest"), data: D("AuthChallenge") },
  { method: "post", path: "/v1/auth/verify", summary: "Verify signed challenge; issue 15 min token", body: D("AuthVerifyRequest"), data: D("AuthToken"), errors: [401] },
  { method: "post", path: "/v1/auth/logout", summary: "Revoke the presented token", auth: true },
  { method: "post", path: "/v1/tx/join", summary: "Unsigned join transaction template for the authenticated wallet", body: D("TxJoinRequest"), data: D("TransactionTemplate"), auth: true, errors: [404] },
  { method: "post", path: "/v1/tx/claim", summary: "Unsigned claim to the canonical wallet only", body: D("TxClaimRequest"), data: D("TransactionTemplate"), errors: [404] },
  { method: "post", path: "/v1/tx/cancel-timeout", summary: "Unsigned cancel_timeout if eligible", body: D("TxCancelRequest"), data: D("TransactionTemplate"), errors: [404] },
  { method: "get", path: "/v1/transactions/{signature}", summary: "Chain status of a base-layer signature", data: D("TxStatus"), params: ["signature"] },
];

const ref = (r: string) => ({ $ref: `./schemas/${r}` });
const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: ref("common.schema.json#/$defs/ErrorEnvelope") } },
});

function envelope(r: Route) {
  const data = r.data ? ref(r.data) : { type: "object" };
  const props: Record<string, unknown> = r.list
    ? { data: { type: "array", maxItems: 100, items: data }, page: ref("common.schema.json#/$defs/Page") }
    : { data };
  props.meta = ref("common.schema.json#/$defs/Meta");
  return { type: "object", required: Object.keys(props), properties: props };
}

const paramSchema: Record<string, unknown> = {
  round: ref("common.schema.json#/$defs/Pubkey"),
  wallet: ref("common.schema.json#/$defs/Pubkey"),
  signature: ref("common.schema.json#/$defs/Signature"),
  cursor: { type: "string" },
  status: ref("common.schema.json#/$defs/RoundStatus"),
  limit: { type: "integer", minimum: 1, maximum: 100 },
};

const paths: Record<string, Record<string, unknown>> = {};
for (const r of routes) {
  const parameters = [
    ...(r.params ?? []).map((name) => ({ name, in: "path", required: true, schema: paramSchema[name] })),
    ...(r.query ?? []).map((name) => ({ name, in: "query", required: false, schema: paramSchema[name] })),
  ];
  const op: Record<string, unknown> = {
    summary: r.summary,
    operationId: `${r.method}${r.path.replace(/[/{}-]+(\w)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ""))}`,
    responses: {
      [String(r.status ?? 200)]: { description: "OK", content: { "application/json": { schema: envelope(r) } } },
      "400": errorResponse("Validation error"),
      ...(r.auth || r.errors?.includes(401) ? { "401": errorResponse("Unauthenticated") } : {}),
      ...(r.params || r.errors?.includes(404) ? { "404": errorResponse("Unknown resource") } : {}),
      "409": errorResponse("Conflict, wrong phase or revision"),
      "429": errorResponse("Rate limited"),
      "503": errorResponse("Dependency unavailable"),
    },
  };
  if (parameters.length) op.parameters = parameters;
  if (r.body) op.requestBody = { required: true, content: { "application/json": { schema: ref(r.body) } } };
  if (r.auth) op.security = [{ walletToken: [] }];
  (paths[r.path] ??= {})[r.method] = op;
}

const doc = {
  openapi: "3.1.0",
  info: {
    title: "Orbshot API",
    version: "0.1.0",
    description:
      "Public read API and unsigned transaction builders (PRD §12). Shot cells never pass through this API: replace_shots is built and signed client-side (@orbshot/sdk/client) and sent to the authenticated TEE. WebSocket: GET /v1/stream (ws.schema.json).",
  },
  servers: [{ url: "http://localhost:8080" }],
  components: {
    securitySchemes: { walletToken: { type: "http", scheme: "bearer", description: "15-minute token from /v1/auth/verify" } },
  },
  paths,
};

const out = new URL("../openapi.json", import.meta.url);
const text = JSON.stringify(doc, null, 2) + "\n";
if (process.argv.includes("--check")) {
  if (readFileSync(out, "utf8") !== text) {
    console.error("openapi.json is stale: run pnpm --filter @orbshot/contracts build");
    process.exit(1);
  }
} else {
  writeFileSync(out, text);
  console.log(`wrote openapi.json (${routes.length} routes)`);
}
