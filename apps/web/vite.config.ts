// orbshot. web (ORB-UX-001 v2.0). Same-origin dev and preview servers: the
// API (/v1, /v2 including the /v2/stream WebSocket) is proxied, so the
// browser never needs a CORS exception or a server secret.
//
// The deployment profile is pinned at build time (VITE_ORB_DEPLOYMENT,
// default devnet-lab) and validated at runtime against the API's genesis,
// program id and profile. There is no URL switch to another network.
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const api = process.env.ORB_WEB_API ?? "http://127.0.0.1:8090";
const proxy = {
  "/v1": { target: api, changeOrigin: false },
  "/v2/stream": { target: api.replace(/^http/, "ws"), ws: true, changeOrigin: false },
  "/v2": { target: api, changeOrigin: false },
};

export default defineConfig({
  plugins: [react()],
  define: { "process.env.NODE_DEBUG": "false" },
  resolve: { alias: { buffer: "buffer/" } },
  server: { host: "127.0.0.1", port: 5173, strictPort: true, proxy },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true, proxy },
  build: { target: "es2022", sourcemap: true },
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
