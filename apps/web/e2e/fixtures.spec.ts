// Fixture project: deterministic, labelled FIXTURE on every screenshot.
// Visual states at 1440×900, 390×844 and 320×700; axe accessibility checks;
// layout checks (no horizontal overflow, sticky action never covers the
// board); keyboard-only picking; dialog Escape and focus restore.
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT = process.env.ORB_WEB_EVIDENCE ?? "test-results";
const SHOTS = join(OUT, "screenshots", "fixtures");
mkdirSync(SHOTS, { recursive: true });
const VIEWPORTS = [
  { name: "desktop-1440x900", width: 1440, height: 900 },
  { name: "phone-390x844", width: 390, height: 844 },
  { name: "phone-320x700", width: 320, height: 700 },
];
const SCENARIOS: [string, string][] = [
  ["idle", "/"], ["idle", "/play"], ["queued", "/play"], ["offered", "/play"], ["confirming", "/play"], ["preparing", "/play"],
  ["picking", "/play"], ["picking-pending", "/play"], ["locked", "/play"], ["lost-edit", "/play"], ["stale", "/play"], ["unavailable", "/play"],
  ["offboard", "/play"], ["session-lost", "/play"], ["spectator", "/play"], ["results", "/play"], ["cancelled", "/play"],
  ["combined-offered", "/play"], ["combined-picking", "/play"], ["combined-mining", "/play"], ["combined-settled", "/play"], ["recovery", "/play"],
  ["wrong-network", "/play"], ["idle", "/how-it-works"], ["idle", "/recovery"],
];
const a11y: Record<string, unknown>[] = [];
const layout: Record<string, unknown>[] = [];

async function open(page: Page, s: string, path: string) {
  await page.goto(`/e2e/fixtures/?s=${s}&path=${encodeURIComponent(path)}`);
  await expect(page.locator(".fixture-label")).toContainText("FIXTURE");
  await page.waitForTimeout(250);
}

for (const vp of VIEWPORTS) {
  test.describe(vp.name, () => {
    test.use({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.width < 500, isMobile: vp.width < 500 });
    for (const [s, path] of SCENARIOS) {
      test(`${s} ${path}`, async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await open(page, s, path);
        const file = `${vp.name}__${s}__${path.replace(/\//g, "_") || "root"}.png`;
        await page.screenshot({ path: join(SHOTS, file.replace(".png", "__viewport.png")) });
        await page.screenshot({ path: join(SHOTS, file), fullPage: true });
        // No horizontal overflow at any width.
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, "horizontal overflow").toBeLessThanOrEqual(0);
        // Sticky action never hides the board on phones: with the board scrolled to the top,
        // it must end above the fixed action bar whenever it fits in the remaining height.
        let overlap = false;
        const sticky = page.locator(".sticky-action").first();
        if (vp.width < 960 && (await page.locator(".board").count()) && (await sticky.count())) {
          await page.evaluate(() => { const b = document.querySelector(".board")!.getBoundingClientRect(); window.scrollBy(0, b.top - 8); });
          const b = (await page.locator(".board").first().boundingBox())!;
          const st = (await sticky.boundingBox())!;
          const fixed = await sticky.evaluate((e) => getComputedStyle(e).position === "fixed");
          if (fixed && b.height <= vp.height - st.height - 16) overlap = b.y + b.height > st.y + 1;
        }
        expect(overlap, "sticky action covers the board").toBe(false);
        layout.push({ viewport: vp.name, scenario: s, path, overflow_px: overflow, sticky_overlaps_board: overlap });
        expect(errors, errors.join("\n")).toEqual([]);
        if (vp.name !== "phone-320x700" || path === "/play") {
          const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).exclude(".fixture-label").analyze();
          a11y.push({ viewport: vp.name, scenario: s, path, violations: r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help })) });
          expect(r.violations.filter((v) => v.impact === "critical" || v.impact === "serious"), JSON.stringify(r.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), null, 1)).toEqual([]);
        }
      });
    }
  });
}

test.describe("interaction", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("keyboard-only picking: arrows, Enter, Space, move and remove", async ({ page }) => {
    await open(page, "picking-empty", "/play");
    // Tab from the top of the page until the board cell has focus.
    let reached = false;
    for (let i = 0; i < 40 && !reached; i++) {
      await page.keyboard.press("Tab");
      reached = await page.evaluate(() => !!document.activeElement?.closest(".cells"));
    }
    expect(reached, "board reachable by Tab").toBe(true);
    await expect(page.locator(":focus")).toHaveAttribute("data-cell", "40");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowLeft");
    await expect(page.locator(":focus")).toHaveAttribute("data-cell", "30");
    await page.keyboard.press("Enter");
    await expect(page.locator('[data-cell="30"]')).toHaveAttribute("aria-label", /shot 1, sending/);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press(" ");
    await expect(page.locator('[data-cell="48"]')).toHaveAttribute("aria-label", /shot 2/);
    // Full: a third cell asks for an explicit replace, nothing is silently replaced.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await expect(page.getByText("Both shots are placed. Select shot 1 or 2 to replace it.")).toBeVisible();
    // Select shot 1 by keyboard, move it to the focused cell.
    await page.keyboard.press("ArrowUp"); // 40
    await page.keyboard.press("ArrowLeft"); // 39
    await page.keyboard.press("ArrowUp"); // 30 (shot 1)
    await page.keyboard.press("Enter");
    await expect(page.locator('[data-cell="30"]')).toHaveAttribute("aria-label", /selected to move/);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await expect(page.locator('[data-cell="31"]')).toHaveAttribute("aria-label", /shot 1/);
    await expect(page.locator('[data-cell="30"]')).toHaveAttribute("aria-label", /empty/);
    await expect(page.getByLabel("Your selected cells")).toContainText("D5");
    await page.screenshot({ path: join(SHOTS, "desktop-1440x900__keyboard-picking.png") });
    // Remove via the list buttons (keyboard reachable).
    const remove = page.getByRole("button", { name: "Remove" }).first();
    await remove.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("shots-left")).toContainText("1 of 2");
  });

  test("touch: one tap places one shot (no double trigger)", async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    await open(page, "picking-empty", "/play");
    await page.locator('[data-cell="22"]').tap();
    await expect(page.getByTestId("shots-left")).toContainText("1 of 2");
    await page.locator('[data-cell="58"]').tap();
    await expect(page.getByTestId("shots-left")).toContainText("0 of 2");
    await ctx.close();
  });

  test("wallet dialog: Escape closes and focus returns to the opener", async ({ page }) => {
    await open(page, "idle", "/play");
    const opener = page.locator("header").getByRole("button", { name: "Connect wallet" });
    await opener.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "Connect a wallet" })).toBeVisible();
    await expect(page.getByRole("dialog")).toContainText("never asks for a seed phrase");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  test("results show verified endpoint, tie rule and separate receipt lines", async ({ page }) => {
    await open(page, "results", "/play");
    await expect(page.getByTestId("result")).toContainText("One winner of 3 valid players. You won.");
    await expect(page.getByTestId("receipt")).toContainText("Market payout");
    await expect(page.getByTestId("receipt")).toContainText("not in lab");
    await expect(page.getByTestId("receipt")).toContainText("Nothing here is an ORE settlement");
    await expect(page.locator("svg [data-endpoint]")).toHaveCount(1);
    await expect(page.getByTestId("queue-btn")).toContainText("Play again (free, new consent)");
  });

  test("combined settlement keeps SOL and ORE raw units separate", async ({ page }) => {
    await open(page, "combined-settled", "/play");
    const r = page.getByTestId("receipt");
    await expect(r).toContainText("Unused reserve returned");
    await expect(r).toContainText("0.21 ORE");
    await expect(r).toContainText("21,000,000,000 raw units, 11 decimals");
  });

  test("offer shows exact maximum debit and needs explicit review", async ({ page }) => {
    await open(page, "offered", "/play");
    await expect(page.getByTestId("max-debit")).toHaveText("0.10157404 Test SOL");
    await expect(page.getByTestId("sign-entry")).toBeDisabled();
    await page.getByRole("checkbox").check();
    await expect(page.getByTestId("sign-entry")).toBeEnabled();
    await expect(page.getByTestId("offer")).toContainText("deposit size is public on chain");
  });

  test("wrong network disables signing", async ({ page }) => {
    await open(page, "wrong-network", "/play");
    await expect(page.getByTestId("wrong-network")).toContainText("Wrong network");
    await expect(page.locator("header").getByRole("button", { name: "Connect wallet" })).toBeDisabled();
  });

});

test.afterAll(() => {
  writeFileSync(join(OUT, "a11y-fixtures.json"), JSON.stringify(a11y, null, 1));
  writeFileSync(join(OUT, "layout-fixtures.json"), JSON.stringify(layout, null, 1));
});
