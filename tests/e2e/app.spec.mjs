// End-to-end checks of the main flows. The fixture has 4 exercises (daily new limit 2) and a
// White repertoire with 2 lines; see tests/e2e/serve_fixture.py.
import { test, expect, solveCurrent, clickMove, wrongMove, currentId, waitForNewDrill } from "./fixtures.mjs";

test("exercises: solve, reach the daily new limit, keep going", async ({ app: page }) => {
  await expect(page.locator("#drill-summary-text")).toContainText("4 exercises");

  const first = await currentId(page);
  await solveCurrent(page);
  await expect(page.locator("#feedback-box")).toHaveClass(/\bgood\b/);

  await page.click("#btn-next");
  await waitForNewDrill(page, first);
  const second = await currentId(page);
  await solveCurrent(page);
  await expect(page.locator("#feedback-box")).toHaveClass(/\bgood\b/);

  // Two new exercises done: the daily limit panel offers to keep going
  await page.click("#btn-next");
  await expect(page.locator("#coach-title")).toHaveText("Daily new limit reached");
  await expect(page.locator("#btn-keep-going")).toBeVisible();

  await page.click("#btn-keep-going");
  await waitForNewDrill(page, second);
  await expect(page.locator("#coach-title")).not.toHaveText("Daily new limit reached");
  await expect(page.locator("#btn-keep-going")).toBeHidden();
  await solveCurrent(page);
  await expect(page.locator("#feedback-box")).toHaveClass(/\bgood\b/);
});

test("exercises: wrong move, show answer, step through the explorer", async ({ app: page }) => {
  const move = await wrongMove(page);
  expect(move).not.toBeNull();
  await clickMove(page, move);
  await expect(page.locator("#feedback-box")).toHaveClass(/\bbad\b/);

  await page.click("#btn-answer");
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#var-tree")).not.toBeEmpty();

  const fenAt = () => page.evaluate(() => window.app._activePosition().fen);
  await page.click("#btn-var-start");
  const start = await fenAt();
  await page.click("#btn-var-end");
  const end = await fenAt();
  expect(end).not.toEqual(start);
  await page.click("#btn-var-back");
  const back = await fenAt();
  expect(back).not.toEqual(end);
  await page.click("#btn-var-fwd");
  expect(await fenAt()).toEqual(end);

  // The missed exercise stays highlighted in the queue, now marked as a miss
  const row = page.locator(`#queue-body tr.active[data-id="${await currentId(page)}"]`);
  await expect(row).toBeVisible();
  await expect(row.locator(".res-bad")).toBeVisible();
});

test("openings: play a repertoire line to the end", async ({ app: page }) => {
  await page.click("#nav-openings");
  await page.waitForFunction(() => window.app.isOpeningMode() && window.app.currentRow?.id?.startsWith("rep:"));
  await expect(page.locator("#drill-summary-text")).toContainText("2 lines");
  await solveCurrent(page);
  await expect(page.locator("#feedback-box")).toHaveClass(/\bgood\b/);
});

test("stats, databases and settings pages render", async ({ app: page }) => {
  await page.click("#nav-stats");
  await expect(page.locator("#page-stats")).toBeVisible();
  await expect(page.locator("#stats-kpi-grid")).not.toBeEmpty();
  await expect(page.locator("#stats-forecast-chart")).not.toBeEmpty();

  await page.click("#nav-databases");
  await expect(page.locator("#db-cards-grid")).toContainText("Endgames");
  await expect(page.locator("#db-cards-grid")).toContainText("White Repertoire");

  await page.click("#btn-open-settings");
  await expect(page.locator("#settings-modal")).toBeVisible();
  await expect(page.locator("#set-new-cap")).toHaveValue("2");
  await page.click("#btn-cancel-settings");
  await expect(page.locator("#settings-modal")).toBeHidden();
});
