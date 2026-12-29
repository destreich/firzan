// Focused Playwright tests for Stockfish UI workflows: Live Engine on Viewer,
// Eval Graph edge cases, book-exercise alternative grading, and Engine Settings.
import { test, expect, clickMove, wrongMove } from "./fixtures.mjs";

test("viewer live engine: renders lines, plays PV moves, and auto-resumes when stopped", async ({ app: page }) => {
  let calls = 0;
  await page.route("**/api/engine/live", (route) => {
    const body = route.request().postDataJSON();
    calls++;
    if (calls === 2 && !body.start) {
      // Simulate server idle-stopped response; panel must automatically restart with start=true
      return route.fulfill({ json: { available: true, name: "Stockfish 19", stopped: true } });
    }
    route.fulfill({
      json: {
        available: true,
        name: "Stockfish 19",
        done: calls >= 3,
        target: 26,
        depth: calls >= 3 ? 26 : 16,
        lines: [
          { cp: 40, mate: null, pv: [{ uci: "e2e4", san: "e4" }, { uci: "e7e5", san: "e5" }] },
          { cp: 20, mate: null, pv: [{ uci: "d2d4", san: "d4" }] },
        ],
      },
    });
  });

  await page.click("#nav-viewer");
  await page.waitForFunction(() => Boolean(window.app.gv.open));
  await page.click("#gv-engine .switch");

  // First response shows depth 16, second triggers stopped -> auto-restart -> depth 26 finished
  await expect(page.locator("#gv-engine-info")).toContainText("Stockfish 19 · depth 26 · finished");
  await expect(page.locator("#gv-engine-lines .xp-pv")).toHaveCount(2);
  await expect(page.locator("#gv-evalbar")).toBeVisible();

  // Clicking a move in the PV plays it onto the board
  await page.locator('#gv-engine-lines [data-pv="0 0"]').click();
  await expect(page.locator("#gv-moves")).toContainText("e4");
  // Eval bar must not get literal title="undefined" from setHud(bar, payload)
  expect(await page.locator("#gv-evalbar").getAttribute("title")).not.toBe("undefined");

  await page.click("#gv-engine .switch");
  await expect(page.locator("#gv-engine-on")).not.toBeChecked();
});

test("eval graph: displays engine error cleanly", async ({ app: page }) => {
  await page.route("**/api/game/analysis", (route) => {
    route.fulfill({ json: { available: false, error: "No engine found" } });
  });
  await page.click("#nav-games");
  await page.locator("#queue-body tr", { hasText: "Patzer" }).click();
  await page.waitForFunction(() => window.app.drillState === "game_setup");
  await page.click("#btn-game-start");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game?.live?.san === "f3");
  await page.keyboard.press("s");
  await page.waitForFunction(() => window.app.awaitingReply);
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game?.live?.san === "g4");
  await page.keyboard.press("s");
  await page.waitForFunction(() => window.app.drillState === "completed");

  await expect(page.locator("#eval-graph")).toBeVisible();
  await expect(page.locator("#eval-graph-status")).toHaveText("No engine found");
  await expect(page.locator("#eval-graph-status")).toHaveClass(/is-error/);
});

test("eval graph: pauses polling when leaving Games and resumes cleanly on return", async ({ app: page }) => {
  let polls = 0;
  let stops = 0;
  await page.route("**/api/game/analysis", (route) => {
    polls++;
    route.fulfill({ json: { available: true, done: false, total: 5, count: 1, evals: [{ cp: 0, mate: null }, null, null, null, null] } });
  });
  await page.route("**/api/game/analysis/stop", (route) => {
    stops++;
    route.fulfill({ json: { stopped: true } });
  });

  await page.click("#nav-games");
  await page.locator("#queue-body tr", { hasText: "Patzer" }).click();
  await page.waitForFunction(() => window.app.drillState === "game_setup");
  await page.click("#btn-game-start");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game?.live?.san === "f3");
  await page.keyboard.press("s");
  await page.waitForFunction(() => window.app.awaitingReply);
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game?.live?.san === "g4");
  await page.keyboard.press("s");
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect.poll(() => polls).toBeGreaterThanOrEqual(1);

  // Navigate to Stats: analysis must be stopped and polling must halt
  await page.click("#nav-stats");
  await expect.poll(() => stops).toBe(1);
  const pollsAtLeave = polls;
  await page.waitForTimeout(900);
  expect(polls).toBe(pollsAtLeave);

  // Returning to Games resumes polling cleanly
  await page.evaluate(() => window.app.showPage("games"));
  await expect.poll(() => polls).toBeGreaterThan(pollsAtLeave);
});

test("drills: book-exercise alternative grading (retry and accept) and engine unavailable toast", async ({ app: page }) => {
  await page.evaluate(() => {
    window.app.state.engine = { path: "stockfish-fake", detected: null, thread_choices: [1, 2] };
  });

  // Default alternative policy is "retry": equal move lets you try again without penalty
  await page.route("**/api/game/grade", (route) => {
    const body = route.request().postDataJSON();
    route.fulfill({
      json: {
        available: true,
        verdict: "equal",
        loss: 1.0,
        gain: 0.0,
        move: { uci: body.move, san: body.move, cp: 30, mate: null, mover_cp: 30, mover_mate: null },
        game: { uci: body.game_move, san: body.game_move, cp: 35, mate: null, mover_cp: 35, mover_mate: null },
        best: { uci: body.game_move, san: body.game_move, cp: 35, mate: null, mover_cp: 35, mover_mate: null },
      },
    });
  });

  const alt = await wrongMove(page);
  await clickMove(page, alt);
  await expect(page.locator("#feedback-box")).toContainText("Equivalent alternative");
  expect(await page.evaluate(() => window.app.drillRecorded)).toBe(false);

  // Switch book policy to "accept": the same equal alternative now solves the card
  await page.evaluate(() => {
    const book = window.app.currentDetail.db_name;
    window.app.state.settings.training = window.app.state.settings.training || {};
    window.app.state.settings.training.books = {
      ...(window.app.state.settings.training.books || {}),
      [book]: { grade: "hybrid", sideline: "retry", alternative: "accept" },
    };
  });
  await clickMove(page, alt);
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#feedback-box")).toContainText("Equivalent alternative");

  // On next exercise, unavailable engine shows a single warning toast and falls back to book move
  await page.unroute("**/api/game/grade");
  await page.route("**/api/game/grade", (route) => {
    route.fulfill({ json: { available: false, error: "Engine crashed" } });
  });
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.drillState === "awaiting_first");
  const bad = await wrongMove(page);
  await clickMove(page, bad);
  await expect(page.locator("#toast-stack")).toContainText("Engine crashed");
});

test("settings engine tab: shows path hint, persists depths and threads, and keeps custom depth", async ({ app: page }) => {
  await page.evaluate(() => {
    window.app.state.engine = { path: "/usr/bin/stockfish", detected: "/usr/bin/stockfish", thread_choices: [1, 2, 4] };
    window.app.state.settings.engine_check_depth = 15; // non-preset custom depth
  });
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="engine"]');

  await expect(page.locator("#engine-hint")).toContainText("/usr/bin/stockfish");
  await expect(page.locator("#set-engine-check-depth")).toHaveValue("15");
  await page.selectOption("#set-engine-check-depth", "14");
  await page.selectOption("#set-engine-depth", "20");
  await page.selectOption("#set-engine-live-depth", "24");
  await page.selectOption("#set-engine-threads", "2");
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.ok());
  await page.click("#btn-save-settings");
  await saved;
  await expect(page.locator("#settings-modal")).toHaveClass(/hidden/);

  await page.reload();
  await page.waitForFunction(() => window.app?.state && !window.app._starting);
  const cfg = await page.evaluate(() => window.app.state.settings);
  expect(cfg.engine_check_depth).toBe(14);
  expect(cfg.engine_depth).toBe(20);
  expect(cfg.engine_live_depth).toBe(24);
  expect(cfg.engine_threads).toBeGreaterThanOrEqual(1);
});

test("calculate mode: respects practicePly start node, decisive_ply stop, and requires matching move 1", async ({ app: page }) => {
  // Practice 3-ply exercise (b8c6, b1c3, d7d6) from ply 2 (expects d7d6) with decisive_ply = 2:
  // a wrong first move in Calculate mode must NOT be graded "Full line found."
  await page.evaluate(async () => {
    const app = window.app;
    const ex = app.state.exercises[1];
    app.state.settings.training = { ...(app.state.settings.training || {}), stop_decisive: true };
    await app._practice(ex.id, 2);
    app.currentDetail.decisive_ply = 2;
  });
  await page.waitForFunction(() => window.app.study?.practicePly === 2 && window.app.drillState === "awaiting_first");

  await page.getByText("Calculate", { exact: true }).click();
  const bad = await wrongMove(page);
  await clickMove(page, bad);
  await page.getByText("Check line", { exact: true }).click();
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#feedback-box")).not.toContainText("Full line found");

  // Retry from ply 2 and enter the expected move d7d6 -> matches line[0] start node & finishes cleanly
  await page.evaluate(async () => {
    const app = window.app;
    await app._practice(app.state.exercises[1].id, 2);
    app.currentDetail.decisive_ply = 2;
  });
  await page.waitForFunction(() => window.app.study?.practicePly === 2 && window.app.drillState === "awaiting_first");
  await page.getByText("Calculate", { exact: true }).click();
  const expectedUci = await page.evaluate(() => window.app.currentNode.children[0].uci);
  await clickMove(page, expectedUci);
  await page.getByText("Check line", { exact: true }).click();
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#feedback-box")).toContainText("Full line found");
});

test("games: review last attempt flips the board to the side you actually played", async ({ app: page }) => {
  await page.click("#nav-games");
  await page.locator("#queue-body tr", { hasText: "Patzer" }).click();
  await page.waitForFunction(() => window.app.drillState === "game_setup");
  // Play Patzer as Black (board flipped) and finish
  await page.click('[data-game-side="Black"]');
  await page.click("#btn-game-start");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game?.live?.san === "f3");
  await page.keyboard.press("s");
  await page.waitForFunction(() => window.app.awaitingReply);
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game?.live?.san === "g4");
  await page.keyboard.press("s");
  await page.waitForFunction(() => window.app.drillState === "completed");
  await page.waitForFunction(() => window.app.state.games.find((g) => g.white === "Patzer")?.attempts === 1);

  // Return to game setup via Restart, toggle setup side to White, then click Review last attempt
  await page.click("#btn-restart");
  await page.waitForFunction(() => window.app.drillState === "game_setup");
  await page.click('[data-game-side="White"]');
  expect(await page.evaluate(() => window.app.board.flipped)).toBe(false);
  await page.click("#btn-game-review");
  await page.waitForFunction(() => window.app.drillState === "completed");
  expect(await page.evaluate(() => window.app.board.flipped)).toBe(true);
});
