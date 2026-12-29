// Playwright E2E test for opt-in Live MultiPV and SyzygyPath settings.
import { test, expect } from "./fixtures.mjs";

test("settings: live lines (1-3) and optional Syzygy tablebases folder persist across reloads", async ({ app: page }) => {
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="engine"]');

  // Defaults stay unchanged (3 lines, empty Syzygy path)
  await expect(page.locator("#set-engine-live-lines")).toHaveValue("3");
  await expect(page.locator("#set-engine-syzygy-path")).toHaveValue("");

  await page.selectOption("#set-engine-live-lines", "1");
  await page.fill("#set-engine-syzygy-path", "/tmp/syzygy-tb");
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.ok());
  await page.click("#btn-save-settings");
  await saved;
  await expect(page.locator("#settings-modal")).toHaveClass(/hidden/);

  await page.reload();
  await page.waitForFunction(() => window.app?.state && !window.app._starting);
  const cfg = await page.evaluate(() => window.app.state.settings);
  expect(cfg.engine_live_lines).toBe(1);
  expect(cfg.engine_syzygy_path).toBe("/tmp/syzygy-tb");
});
