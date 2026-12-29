// Focused Playwright tests for Lichess blunder scanning UI on Stats and Library pages.
import { test, expect } from "./fixtures.mjs";

test("blunder scan UI: triggers scan, shows scanning progress, stops cleanly, and renders error state", async ({ app: page }) => {
  let scanState = {
    state: "idle", done: 0, total: 0, found: 0, error: "",
    enabled: true, cards: 0, unchecked: 0, unanalyzed: 3, engine_available: true, speeds: ["rapid", "classical"],
  };

  const lichessPayload = () => ({
    enabled: true, username: "tester", state: "idle", games: 10, in_book: 5,
    fetched: 10, last_fetch: Date.now() / 1000, version: 1, blunders: scanState,
  });

  await page.route("**/api/state", async (route) => {
    const resp = await route.fetch();
    const json = await resp.json();
    json.lichess = lichessPayload();
    route.fulfill({ response: resp, json });
  });
  await page.route("**/api/lichess/status", (route) => {
    route.fulfill({ json: lichessPayload() });
  });
  await page.route("**/api/lichess/blunders/scan", (route) => {
    scanState = { ...scanState, state: "scanning", done: 1, total: 3, found: 2 };
    route.fulfill({ json: { started: true, lichess: lichessPayload() } });
  });
  await page.route("**/api/lichess/blunders/stop", (route) => {
    scanState = { ...scanState, state: "idle" };
    route.fulfill({ json: { lichess: lichessPayload() } });
  });

  // Enable Lichess account and inject engine-available blunder state on Library page
  await page.evaluate(async () => {
    const app = window.app;
    app.applyServerState(await apiPost("/api/settings", { lichess_username: "tester" }));
    app.state.lichess = {
      ...(app.state.lichess || {}),
      enabled: true,
      username: "tester",
      state: "idle",
      games: 10,
      in_book: 5,
      blunders: {
        state: "idle", done: 0, total: 0, found: 0, error: "",
        enabled: true, cards: 0, unchecked: 0, unanalyzed: 3, engine_available: true, speeds: ["rapid", "classical"],
      },
    };
  });

  await page.click("#nav-databases");
  const scanBtn = page.locator('[data-lichess="scan"]');
  await expect(scanBtn).toHaveText("Scan 3 unanalyzed");
  await scanBtn.click();

  await expect(page.locator("#library")).toContainText("scanning 1/3 (2 blunders)");
  const stopBtn = page.locator('[data-lichess="stop"]');
  await expect(stopBtn).toBeVisible();
  await stopBtn.click();
  await expect(page.locator('[data-lichess="scan"]')).toBeVisible();

  // Error state from scanner shows an error toast
  await page.unroute("**/api/lichess/blunders/scan");
  await page.route("**/api/lichess/blunders/scan", (route) => {
    scanState = { ...scanState, state: "error", error: "Stockfish stopped during scan" };
    route.fulfill({ json: { started: false, lichess: lichessPayload() } });
  });
  await page.locator('[data-lichess="scan"]').click();
  await expect(page.locator("#toast-stack")).toContainText("Stockfish stopped during scan");

  // Settings blunder toggle persists cleanly
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="lichess"]');
  await page.uncheck("#set-lichess-blunders");
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.ok());
  await page.click("#btn-save-settings");
  await saved;
  await expect(page.locator("#settings-modal")).toHaveClass(/hidden/);
  expect(await page.evaluate(() => window.app.state.settings.lichess_blunders_enabled)).toBe(false);
});
