// Browser tests (ORB-UX-001 §7).
//   fixtures: deterministic fixture page, labelled screenshots, a11y, keyboard
//   live:     the real app against the local lab services on devnet
//             (two wallets, observer, refresh, expiry, rejection, wrong network)
// Uses the installed Google Chrome (channel "chrome"); CI sets
// PW_BUNDLED_CHROMIUM=1 and installs Playwright's own Chromium instead.
import { defineConfig, devices } from "@playwright/test";

const channel = process.env.PW_BUNDLED_CHROMIUM ? undefined : "chrome";

const out = process.env.ORB_WEB_EVIDENCE ?? "test-results";

export default defineConfig({
  testDir: "e2e",
  outputDir: `${out}/playwright`,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"], ["json", { outputFile: `${out}/playwright-report.json` }]],
  use: { channel, baseURL: "http://127.0.0.1:5173", trace: "retain-on-failure", actionTimeout: 30_000 },
  webServer: [
    { command: "pnpm exec vite --bypass-lock", url: "http://127.0.0.1:5173/", reuseExistingServer: true, timeout: 60_000 },
    {
      // Same API, but the build is pinned to the mainnet preview profile: the app must refuse it.
      command: "pnpm exec vite --port 5174 --bypass-lock",
      env: { VITE_ORB_DEPLOYMENT: "mainnet-preview" },
      url: "http://127.0.0.1:5174/",
      reuseExistingServer: true,
      timeout: 60_000,
    },
  ],
  projects: [
    { name: "fixtures", testMatch: /fixtures\.spec\.ts/, use: { ...devices["Desktop Chrome"], channel } },
    { name: "live", testMatch: /live\.spec\.ts/, timeout: 600_000, use: { ...devices["Desktop Chrome"], channel } },
    // Track B: the local-combined build served by scripts/local/local-combined.sh (port 5180).
    { name: "combined", testMatch: /combined\.spec\.ts/, timeout: 600_000, use: { ...devices["Desktop Chrome"], channel, baseURL: process.env.ORB_COMBINED_URL ?? "http://127.0.0.1:5180", trace: "on" } },
  ],
});
