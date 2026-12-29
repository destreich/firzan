// End-to-end checks of the main flows. The fixture has 4 exercises (daily new limit 2) and a
// White repertoire with 2 lines; see tests/e2e/serve_fixture.py.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, expect, solveCurrent, clickMove, wrongMove, currentId, waitForNewDrill } from "./fixtures.mjs";

// The Library page's ⋯ menus, and importing the fixture's reference database
async function pickFromMenu(page, row, item) {
  await row.locator("[data-lib-menu]").click();
  await page.locator("#context-menu").getByRole("button", { name: item, exact: true }).click();
}
const libraryMenu = (page, book, item) => pickFromMenu(page, page.locator(`tr[data-book="${book}"]`), item);
const refdbMenu = (page, item) => pickFromMenu(page, page.locator("tr[data-refdb]"), item);
async function importReference(page) {
  await page.locator("#refdb-section [data-lib-add]").click();
  await page.locator(".lib-dialog [type=submit]").click();
}

test("exercises: solve, reach the daily new limit, keep going", async ({ app: page }) => {
  await expect(page.locator("#drill-summary-text")).toContainText("4 exercises");

  const first = await currentId(page);
  await expect(page.locator("#btn-next")).toBeHidden(); // Next only shows between items
  await solveCurrent(page);
  await expect(page.locator("#btn-next")).toBeVisible();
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
  await expect(row.locator(".col-hist .pip-sq.p1")).toBeVisible();
});

test("explorer: V folds the Solution & Variations card; solving the next item expands it again", async ({ app: page }) => {
  const card = page.locator("#variation-card");
  const first = await currentId(page);
  await solveCurrent(page);
  await expect(card).toBeVisible();
  await expect(card).not.toHaveClass(/is-collapsed/);
  await expect(page.locator("#var-tree")).toBeVisible();

  // V folds it to the header for this item; the step buttons still work
  await page.keyboard.press("v");
  await expect(card).toHaveClass(/is-collapsed/);
  await expect(page.locator("#var-tree")).toBeHidden();
  await expect(page.locator("#var-pos-label")).toBeVisible();
  await expect(page.locator("#btn-var-toggle")).toHaveAttribute("aria-expanded", "false");
  const fenAt = () => page.evaluate(() => window.app._activePosition().fen);
  const end = await fenAt();
  await page.click("#btn-var-start");
  expect(await fenAt()).not.toEqual(end);
  await expect(card).toHaveClass(/is-collapsed/);

  // Solving the next item always expands Solution & Variations again
  await page.click("#btn-next");
  await waitForNewDrill(page, first);
  await solveCurrent(page);
  await expect(card).not.toHaveClass(/is-collapsed/);
  await expect(page.locator("#var-tree")).toBeVisible();

  // Clicking the title toggles folding cleanly on the current item too
  await page.click("#btn-var-toggle");
  await expect(card).toHaveClass(/is-collapsed/);
  await page.click("#btn-var-toggle");
  await expect(card).not.toHaveClass(/is-collapsed/);
  await expect(page.locator("#var-tree")).toBeVisible();
});

// Open the Openings page and wait for its first line to finish loading
async function openOpenings(page) {
  await page.click("#nav-openings");
  await page.click("#btn-review-due");
  await page.waitForFunction(() => {
    const a = window.app;
    return a.isOpeningMode() && a.currentRow?.id?.startsWith("rep:") && a.currentDetail?.id === a.currentRow.id &&
      a.drillState !== "loading";
  });
}

// Collects the POSTs that save a result, so a test can check what was graded
function trackSaves(page) {
  const saves = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/api\/(opening\/)?record$/.test(req.url())) saves.push(req.url());
  });
  return saves;
}

test("openings: play a repertoire line to the end", async ({ app: page }) => {
  await openOpenings(page);
  await expect(page.locator("#drill-summary-text")).toContainText("2 lines");
  // A new line starts with its learn step; walk through it, then drill it
  await solveCurrent(page);
  await page.click("#btn-drill-now");
  await solveCurrent(page);
  await expect(page.locator("#feedback-box")).toHaveClass(/\bgood\b/);
});

test("openings: a new line is walked through once, ungraded, before it is drilled", async ({ app: page }) => {
  const saves = trackSaves(page);
  await openOpenings(page);
  expect(await page.evaluate(() => window.app.drillState)).toBe("learning_opening");
  await expect(page.locator("#btn-drill-now")).toBeVisible();
  await expect(page.locator("#btn-next")).toBeHidden();
  await expect(page.locator("#btn-answer")).toBeDisabled();
  // The next move is shown with an arrow
  const expected = await page.evaluate(() => getMainlineChild(window.app.currentNode).uci);
  expect(await page.evaluate(() => window.app.board.arrows.map((a) => a.from + a.to))).toEqual([expected.slice(0, 4)]);

  // A different move isn't graded: the position stays and the feedback names the right move
  const before = await page.evaluate(() => window.app.currentNode.nid);
  await clickMove(page, await wrongMove(page));
  await expect(page.locator("#feedback-box")).toContainText("isn't the repertoire move");
  expect(await page.evaluate(() => window.app.currentNode.nid)).toBe(before);

  // Arrow keys step forward and backward ply-by-ply during the learn walkthrough
  const startPly = await page.evaluate(() => window.app.currentNode.ply);
  await page.keyboard.press("ArrowRight");
  expect(await page.evaluate(() => window.app.currentNode.ply)).toBe(startPly + 1);
  expect(await page.evaluate(() => window.app.drillState)).toBe("learning_opening");
  await page.keyboard.press("ArrowLeft");
  expect(await page.evaluate(() => window.app.currentNode.ply)).toBe(startPly);
  expect(await page.evaluate(() => window.app.board.arrows.map((a) => a.from + a.to))).toEqual([expected.slice(0, 4)]);

  // Space plays the move for you
  await page.keyboard.press("Space");
  await page.waitForFunction((nid) => window.app.currentNode.nid !== nid, before);

  await solveCurrent(page);
  await expect(page.locator("#feedback-box")).toContainText("That's the whole line");
  expect(saves).toEqual([]);

  // At the end of the learn step, ← steps back into the line and → returns to the end
  const endPly = await page.evaluate(() => window.app.currentNode.ply);
  await page.keyboard.press("ArrowLeft");
  expect(await page.evaluate(() => window.app.drillState)).toBe("learning_opening");
  expect(await page.evaluate(() => window.app.currentNode.ply)).toBe(endPly - 1);
  await page.keyboard.press("ArrowRight");
  expect(await page.evaluate(() => window.app.drillState)).toBe("learned_opening");
  expect(await page.evaluate(() => window.app.currentNode.ply)).toBe(endPly);

  // Restart while learning replays the walkthrough from the start instead of starting the graded drill
  await page.click("#btn-restart");
  expect(await page.evaluate(() => window.app.drillState)).toBe("learning_opening");
  expect(await page.evaluate(() => window.app.currentNode.ply)).toBe(startPly);
  await page.keyboard.press("End");
  expect(await page.evaluate(() => window.app.drillState)).toBe("learned_opening");
  expect(await page.evaluate(() => window.app.currentNode.ply)).toBe(endPly);
  await page.keyboard.press("Home");
  expect(await page.evaluate(() => window.app.drillState)).toBe("learning_opening");
  expect(await page.evaluate(() => window.app.currentNode.ply)).toBe(startPly);
  await page.keyboard.press("End");

  // Space starts the graded drill; a restart after that doesn't repeat the learn step
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.drillState === "playing_opening");
  await expect(page.locator("#btn-drill-now")).toBeHidden();
  await expect(page.locator("#btn-next")).toBeHidden(); // only between items, not mid-drill
  await page.click("#btn-restart");
  expect(await page.evaluate(() => window.app.drillState)).toBe("playing_opening");
  await solveCurrent(page);
  await expect(page.locator("#feedback-box")).toHaveClass(/\bgood\b/);
  await expect(page.locator("#btn-next")).toBeVisible();
  expect(saves.length).toBe(1);
});

test("openings: the learn step can be turned off in Settings", async ({ app: page }) => {
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="opening"]');
  await page.locator("#set-opening-learn").uncheck();
  await page.click("#btn-save-settings");
  await expect(page.locator("#settings-modal")).toBeHidden();
  await openOpenings(page);
  expect(await page.evaluate(() => window.app.drillState)).toBe("playing_opening");
});

test("stats, databases and settings pages render", async ({ app: page }) => {
  await page.click("#nav-stats");
  await expect(page.locator("#page-stats")).toBeVisible();
  await expect(page.locator("#stats-kpi-grid")).not.toBeEmpty();
  await expect(page.locator("#stats-forecast-chart")).not.toBeEmpty();
  // The heatmap legend samples the single-hue Activity ramp: 1 review is --act-1, 250+ is --act-5
  const legend = page.locator("#stats-heatmap-legend .hm-cell");
  await expect(legend).toHaveCount(7);
  const bg = (i) => legend.nth(i).evaluate((el) => getComputedStyle(el).backgroundColor);
  const tokRgb = (name) => page.evaluate((v) => {
    const s = document.createElement("span");
    s.style.backgroundColor = `var(${v})`;
    document.body.appendChild(s);
    const rgb = getComputedStyle(s).backgroundColor;
    s.remove();
    return rgb;
  }, name);
  const act1 = await tokRgb("--act-1");
  const act5 = await tokRgb("--act-5");
  expect(act1).toMatch(/^rgb\(\d+, \d+, \d+\)$/);
  expect(act5).toMatch(/^rgb\(\d+, \d+, \d+\)$/);
  expect(await bg(1)).toBe(act1);
  expect(await bg(6)).toBe(act5);
  expect(new Set(await Promise.all([1, 2, 3, 4, 5, 6].map(bg))).size).toBe(6);
  // Last-5 hover HUD legend on Stats matches the Fjord Glass Easy cyan pip token
  await expect(page.locator("#page-stats th.col-hist")).toHaveAttribute("data-hud", /var\(--easy-pip\)/);

  await page.click("#nav-databases");
  await expect(page.locator("#library")).toContainText("Endgames");
  await expect(page.locator("#library")).toContainText("White Repertoire");

  await page.click("#btn-open-settings");
  await expect(page.locator("#settings-modal")).toBeVisible();
  await expect(page.locator("#set-new-cap")).toHaveValue("2");
  await page.click("#btn-cancel-settings");
  await expect(page.locator("#settings-modal")).toBeHidden();
});

test("exercises: a solve after a miss is not shown as a success", async ({ app: page }) => {
  await clickMove(page, await wrongMove(page));
  await expect(page.locator("#feedback-box")).toHaveClass(/\bbad\b/);
  await solveCurrent(page);
  const box = page.locator("#feedback-box");
  await expect(box).toHaveClass(/\bwarn\b/);
  await expect(box).toContainText("Counted as Again");
  await expect(box).not.toContainText("✓");
});

test("exercises: show answer puts the book move on the board", async ({ app: page }) => {
  const before = await page.evaluate(() => ({
    fen: window.app._activePosition().fen,
    answer: getMainlineChild(window.app.currentNode).move_label,
  }));
  await page.click("#btn-answer");
  await page.waitForFunction(() => window.app.drillState === "completed");
  expect(await page.evaluate(() => window.app._activePosition().fen)).not.toEqual(before.fen);
  await expect(page.locator("#feedback-box")).toContainText(before.answer);
});

test("settings: out-of-range numbers are refused, unsaved edits ask before closing", async ({ app: page }) => {
  await page.click("#btn-open-settings");
  await page.fill("#set-new-cap", "500");
  await page.click("#btn-save-settings");
  await expect(page.locator("#settings-modal")).toBeVisible();
  expect(await page.locator("#set-new-cap").evaluate((el) => el.validationMessage)).toContain("0 to 200");

  // Escape with unsaved edits asks first; dismissing keeps the window open
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    d.dismiss();
  });
  await page.keyboard.press("Escape");
  expect(asked).toContain("unsaved");
  await expect(page.locator("#settings-modal")).toBeVisible();

  await page.fill("#set-new-cap", "3");
  // Stockfish: depths, threads (1 up to half the cores) and strictness (Engine & Lichess tab)
  await page.click('[data-settings-tab="engine"]');
  await expect(page.locator("#set-engine-depth")).toHaveValue("18");
  await expect(page.locator("#set-engine-check-depth option:checked")).toHaveText("Depth 16");
  await expect(page.locator("#set-engine-threads option").first()).toHaveText("1");
  await page.selectOption("#set-engine-depth", "22");
  await page.selectOption("#set-engine-strictness", "strict");
  await page.click("#btn-save-settings");
  await expect(page.locator("#settings-modal")).toBeHidden();
  await page.waitForFunction(() => {
    const s = window.app.state.settings;
    return s.new_per_day === 3 && s.engine_depth === 22 && s.engine_live_depth === 26 && s.engine_strictness === "strict" && s.engine_threads === 1;
  });
});

test("shortcuts popover opens and closes", async ({ app: page }) => {
  await page.click("#btn-shortcuts-help");
  await expect(page.locator("#shortcuts-popover")).toBeVisible();
  // Opening the Limits popover dismisses Shortcuts (and vice versa)
  await page.click("#btn-session-cap");
  await expect(page.locator("#session-cap-popover")).toBeVisible();
  await expect(page.locator("#shortcuts-popover")).toBeHidden();
  await page.click("#btn-shortcuts-help");
  await expect(page.locator("#shortcuts-popover")).toBeVisible();
  await expect(page.locator("#session-cap-popover")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("#shortcuts-popover")).toBeHidden();
  await page.click("#btn-shortcuts-help");
  // A click anywhere else closes it
  await page.click("#drills-page-title");
  await expect(page.locator("#shortcuts-popover")).toBeHidden();
  await expect(page.locator("#btn-shortcuts-help")).not.toBeFocused();
});

test("library: rename a book, and the Book filter uses the new name", async ({ app: page }) => {
  await page.click("#nav-databases");
  // Verify formatBytes edge cases (0, sub-KB, KB/MB/GB rounding boundaries, null)
  const sizes = await page.evaluate(() => [
    null, 0, 400, 14_000, 999_500, 2_400_000, 9_950_000, 999_500_000, 1_250_000_000, 9_950_000_000, 9_995_000_000,
  ].map((n) => window.formatBytes(n)));
  expect(sizes).toEqual([
    "—", "0 B", "400 B", "14 KB", "1.0 MB", "2.4 MB", "10 MB", "1.00 GB", "1.25 GB", "9.95 GB", "10.0 GB",
  ]);
  await libraryMenu(page, "Endgames", "Rename…");
  await page.fill(".lib-dialog [name=title]", "My Endgames");
  await page.keyboard.press("Enter");
  await expect(page.locator("#library")).toContainText("My Endgames");
  await expect(page.locator('#filter-db option[value="My Endgames"]')).toHaveCount(1);
});

test("a move played while the next item loads is ignored, not saved under the new item", async ({ app: page }) => {
  // Hold the opening's position back so there's a window where the old exercise is still on screen
  await page.route("**/api/opening/**", async (route) => {
    await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  });
  const saves = trackSaves(page);
  const oldMove = await page.evaluate(() => getMainlineChild(window.app.currentNode).uci);

  await page.evaluate(() => window.app.showPage("openings"));
  await page.waitForFunction(() => window.app.currentRow?.id?.startsWith("rep:") && window.app.drillState === "loading");
  await clickMove(page, oldMove);
  await page.waitForFunction(() => window.app.currentDetail?.id === window.app.currentRow.id && window.app.drillState !== "loading");
  expect(saves).toEqual([]);

  // The opening itself plays and saves normally (after its learn step)
  await solveCurrent(page);
  await page.click("#btn-drill-now");
  await solveCurrent(page);
  await expect(page.locator("#feedback-box")).toHaveClass(/\bgood\b/);
});

test("queue search narrows the list, Enter opens a match, Escape clears it", async ({ app: page }) => {
  const onBoard = await currentId(page);
  await expect(page.locator("#queue-count")).toHaveText("4");

  // Typing narrows the list but leaves the item on the board alone
  await page.keyboard.press("/");
  await expect(page.locator("#queue-search")).toBeFocused();
  await page.keyboard.type("QUEEN");
  await expect(page.locator("#queue-count")).toHaveText("1");
  await expect(page.locator("#queue-body tr")).toHaveCount(1);
  await expect(page.locator("#queue-body tr").first()).toContainText("Queen and king");
  expect(await currentId(page)).toBe(onBoard);
  await expect(page.locator("#btn-next")).toBeEnabled();

  // Enter opens the first match; it's the only one, so Next has nowhere to go
  await page.keyboard.press("Enter");
  await waitForNewDrill(page, onBoard);
  await expect(page.locator("#queue-body tr.active")).toContainText("Queen and king");
  await expect(page.locator("#btn-next")).toBeDisabled();

  // Every word has to match
  await page.fill("#queue-search", "queen rank");
  await expect(page.locator("#queue-body")).toContainText("No exercises match");

  // Escape clears the search and the whole list comes back
  await page.locator("#queue-search").press("Escape");
  await expect(page.locator("#queue-search")).toHaveValue("");
  await expect(page.locator("#queue-count")).toHaveText("4");
});

test("memory strip: one slice per card the Book and Chapter filters pick, in both views", async ({ app: page }) => {
  const strip = page.locator("#memory-strip");
  const id = await currentId(page);
  await expect(strip).toHaveAttribute("title", "Memory of the 4 exercises here, strongest first: 4 new");
  await expect(strip).toHaveCSS("background-image", "none");
  await solveCurrent(page);
  await expect(strip).toHaveAttribute("title", "Memory of the 4 exercises here, strongest first: 1 learned · 3 new");
  // The first quarter is the learned card, in its tile's colour; its Memory value in the list has it too
  const colour = await page.evaluate((x) => memoryColor(window.app.state.exercises.find((e) => e.id === x)), id);
  await expect(page.locator(`#queue-body tr[data-id="${id}"] .heat-chip`)).toHaveAttribute("style", `--tile: ${colour}`);
  expect(await page.evaluate(() => stripBackground(memoryColors(window.app.state.exercises))))
    .toBe(`linear-gradient(90deg, ${colour} 0% 25%, transparent 25% 100%)`);
  await expect(strip).not.toHaveCSS("background-image", "none");
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  await expect(strip).toBeVisible();

  // Status and search leave it alone; Chapter narrows it
  await page.selectOption("#filter-status", "new");
  await page.fill("#queue-search", "queen");
  await expect(strip).toHaveAttribute("title", /the 4 exercises/);
  await page.fill("#queue-search", "");
  await page.selectOption("#filter-status", "all");
  const chapter = await page.evaluate((x) => window.app.state.exercises.find((e) => e.id === x).event, id);
  await page.selectOption("#filter-chapter", chapter);
  await expect(strip).toHaveAttribute("title", "Memory of the 1 exercise here, strongest first: 1 learned");
  await page.selectOption("#filter-chapter", "__all__");

  // A card to relearn is red, after the learned ones and before the new ones
  expect(await page.evaluate(() => memoryColors([{ status: null }, { status: "failed", stability: 9 },
    { status: "solved", stability: 1 }, { status: "solved", stability: 40, mastered: true }])))
    .toEqual(["var(--mat-mastered)", "var(--hm-s1)", "var(--bad)", ""]);
});

test("a graded result shows the card's memory before and after, and follows a changed grade", async ({ app: page }) => {
  const id = await currentId(page);
  const text = (days) => page.evaluate((d) => formatStability(d), days);
  await solveCurrent(page);
  const memory = page.locator("#feedback-box .fb-memory");
  const stability = () => page.evaluate((x) => window.app.state.exercises.find((e) => e.id === x).stability, id);
  // A new card had no memory before, so there is no tick
  await expect(memory.locator("b")).toHaveText(await text(await stability()));
  await expect(memory.locator(".fb-memory-was")).toHaveCount(0);
  const good = await stability();
  await page.getByRole("button", { name: "1 Again" }).click();
  await expect.poll(stability).not.toBe(good);
  await expect(memory).toHaveCount(1);
  await expect(memory.locator("b")).toHaveText(await text(await stability()));

  // Ungraded practice leaves the schedule alone, so it shows none
  await page.click("#btn-restart");
  await solveCurrent(page);
  await expect(page.locator("#feedback-box")).toContainText("Ungraded practice");
  await expect(memory).toHaveCount(0);

  // With a memory from before, the tick marks it
  await page.evaluate(() => {
    const app = window.app;
    app.study.replay = false;
    app._memoryBefore = { id: app.currentRow.id, stability: 5 };
    app.currentRow.stability = 21;
    app._renderMemoryChange();
  });
  await expect(memory).toContainText("5.0d → 21d");
  await expect(memory.locator(".fb-memory-was")).toHaveAttribute("style", "left: 48.1%");
});

test("queue grid: tiles by chapter, open one, search, and the choice is kept per page", async ({ app: page }) => {
  const tile = (id) => page.locator(`#queue-grid .qg-tile[data-id="${id}"]`);
  await expect(page.locator("#queue-grid")).toBeHidden();
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  await expect(page.locator("#queue-grid")).toBeVisible();
  await expect(page.locator(".queue-table-wrap")).toBeHidden();
  await expect(page.locator("#queue-grid .qg-tile")).toHaveCount(4);
  await expect(page.locator("#queue-grid .qg-chapter")).toHaveCount(4); // one exercise per chapter
  await expect(page.locator("#queue-grid .qg-book-name")).toHaveText(["Endgames"]);

  // The item on the board is the active tile; solving it turns its tile from new to learning
  const first = await currentId(page);
  await expect(tile(first)).toHaveClass(/\bactive\b/);
  await expect(tile(first)).toHaveClass(/\bis-new\b/);
  // The book's header counts what is due, new and there in all
  const newCount = page.locator("#queue-grid .qg-book-head .qg-count.new");
  await expect(newCount).toHaveText("4 new");
  await solveCurrent(page);
  await expect(tile(first)).toHaveClass(/\bis-later\b/);
  await expect(newCount).toHaveText("3 new");

  // A learned tile's colour is its memory: a stronger one is another colour, a due one keeps
  // its colour and gets a corner dot, and failed/mastered styles win over base tile specificity
  const looks = await page.evaluate((id) => {
    const app = window.app;
    const ex = app.state.exercises.find((e) => e.id === id);
    const old = { stability: ex.stability, state: ex.state, status: ex.status, mastered: ex.mastered };
    const look = (change, active = id) => {
      Object.assign(ex, change);
      app._renderQueueGrid(active);
      const t = document.querySelector(`#queue-grid .qg-tile[data-id="${id}"]`);
      const cs = getComputedStyle(t);
      return { fill: t.style.getPropertyValue("--tile"), due: t.classList.contains("is-due"), fw: cs.fontWeight, bg: cs.backgroundColor };
    };
    const out = [
      look({ stability: 1, mastered: false }),
      look({ stability: 12, mastered: false }),
      look({ stability: 12, state: "due", mastered: false }),
      look({ stability: 1, state: "due", status: "failed", mastered: false }, null),
      look({ stability: 30, state: "later", status: "solved", mastered: true }, null),
    ];
    look(old);
    return out;
  }, first);
  expect(looks[0]).toMatchObject({ fill: "var(--hm-s1)", due: false });
  expect(looks[1].fill).toContain("color-mix");
  expect(looks[1].due).toBe(false);
  expect(looks[2]).toMatchObject({ fill: looks[1].fill, due: true });
  expect(looks[3].fw).toBe("600");
  expect(looks[3].bg).not.toBe("rgba(0, 0, 0, 0)");
  expect(looks[4].bg).not.toBe("rgba(0, 0, 0, 0)");
  expect(looks[3].bg).not.toBe(looks[4].bg);
  // Last-5 hover HUD legend on Queue matches the Fjord Glass Easy cyan pip token
  await expect(page.locator("#queue-table th.col-hist")).toHaveAttribute("data-hud", /var\(--easy-pip\)/);

  // Clicking another tile opens it
  const other = await page.locator("#queue-grid .qg-tile:not(.active)").first().getAttribute("data-id");
  await tile(other).click();
  await waitForNewDrill(page, first);
  expect(await currentId(page)).toBe(other);
  await expect(tile(other)).toHaveClass(/\bactive\b/);
  await expect(tile(first)).not.toHaveClass(/\bactive\b/);

  // Search narrows the tiles too
  await page.fill("#queue-search", "queen");
  await expect(page.locator("#queue-grid .qg-tile")).toHaveCount(1);
  await expect(page.locator("#queue-grid .qg-ch-name")).toHaveText(["Queen and king"]);
  await page.fill("#queue-search", "queen rank");
  await expect(page.locator("#queue-grid")).toContainText("No exercises match");
  await page.locator("#queue-search").press("Escape");
  await expect(page.locator("#queue-grid .qg-tile")).toHaveCount(4);

  // Openings keeps its own choice (still the list); Games is always a list
  await openOpenings(page);
  await expect(page.locator(".queue-table-wrap")).toBeVisible();
  await expect(page.locator("#queue-grid")).toBeHidden();
  await page.click("#nav-games");
  await expect(page.locator("#queue-view-switch")).toBeHidden();
  await expect(page.locator(".queue-table-wrap")).toBeVisible();

  // The grid is still there after a restart
  await page.reload();
  await page.waitForFunction(() => window.app?.state && !window.app._starting && window.app._browsing);
  await expect(page.locator("#queue-grid .qg-tile")).toHaveCount(4);
  await expect(page.locator('.queue-view-btn[data-queue-view="grid"]')).toHaveAttribute("aria-pressed", "true");
});

test("queue grid: the item Next opens is scrolled into view, clear of the book name", async ({ app: page }) => {
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  await page.selectOption("#filter-order", "book");
  // A short grid, so only one chapter's tiles fit under the pinned book name
  await page.evaluate(() => Object.assign(document.getElementById("queue-grid").style, { flex: "none", height: "90px" }));
  const activeTileShows = () => page.evaluate(() => {
    const grid = document.getElementById("queue-grid");
    const g = grid.getBoundingClientRect();
    const t = grid.querySelector(".qg-tile.active").getBoundingClientRect();
    const head = grid.querySelector(".qg-book-head").getBoundingClientRect();
    return t.top >= head.bottom - 0.5 && t.bottom <= g.bottom + 0.5;
  });
  expect(await activeTileShows()).toBe(true);

  // Down the list with Next
  for (let i = 0; i < 2; i++) {
    const before = await currentId(page);
    await page.click("#btn-answer");
    await page.waitForFunction(() => window.app.drillState === "completed");
    await page.click("#btn-next");
    await waitForNewDrill(page, before);
    expect(await activeTileShows()).toBe(true);
  }

  // Back up (the review order can do this, e.g. when an earlier item comes due)
  const before = await currentId(page);
  await page.evaluate(() => window.app.loadExercise(window.app.filtered[0]));
  await waitForNewDrill(page, before);
  expect(await activeTileShows()).toBe(true);
});

test("queue grid: book and chapter names filter the queue, and clicking again widens it", async ({ app: page }) => {
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  const tiles = page.locator("#queue-grid .qg-tile");
  const chapter = (name) => page.locator("#queue-grid .qg-ch-name", { hasText: name });
  const book = page.locator("#queue-grid .qg-book-name");
  await expect(tiles).toHaveCount(4);

  // A chapter name: only that chapter, with the dropdowns to match
  await chapter("Queen and king").click();
  await expect(tiles).toHaveCount(1);
  await expect(page.locator("#filter-db")).toHaveValue("Endgames");
  await expect(page.locator("#filter-chapter")).toHaveValue("Queen and king");
  await expect(chapter("Queen and king")).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => window.app.currentRow.event)).toBe("Queen and king");

  // Again: back to the whole book
  await chapter("Queen and king").click();
  await expect(tiles).toHaveCount(4);
  await expect(page.locator("#filter-chapter")).toHaveValue("__all__");
  await expect(page.locator("#filter-db")).toHaveValue("Endgames");
  await expect(book).toHaveAttribute("aria-pressed", "true");

  // The book name in use widens to every book; the keyboard works too
  await book.click();
  await expect(page.locator("#filter-db")).toHaveValue("__all__");
  await chapter("Back rank").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#filter-chapter")).toHaveValue("Back rank");
  await expect(tiles).toHaveCount(1);

  // The choice is saved like the dropdowns
  await page.reload();
  await page.waitForFunction(() => window.app?.state && !window.app._starting && window.app._browsing);
  await expect(page.locator("#filter-chapter")).toHaveValue("Back rank");
  await expect(tiles).toHaveCount(1);
});

test("openings grid: a tile shows its line's own move, the same in any order", async ({ app: page }) => {
  await openOpenings(page);
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  // all: the chapter's lines; view: the ones shown, in the order given when sorted by hardest
  const show = (all, view = all, order = "review") => page.evaluate(([refs, shown, sort]) => {
    const base = window.app.state.openings[0];
    const lines = refs.map((ref, i) => ({ ...base, id: `line${i}`, order_index: i, ref, event: "E4 Italian - 4.c3 Nf6" }));
    window.app.state.openings = lines;
    window.app.filtered = shown.map((ref) => lines.find((l) => l.ref === ref));
    document.getElementById("filter-order").value = sort;
    window.app._renderQueueGrid(null);
  }, [all, view, order]);
  const tiles = page.locator("#queue-grid .qg-tile");
  await show(["main", "7.Nc3", "7.Nc3 / 9.bxc3", "4...d6", "4...d6 / 5...Bg4", "5...Bg4 / 6...Bh5", "4...d6 / 5...Nf6"]);
  await expect(tiles).toHaveText(["main", "7.Nc3", "9.bxc3", "4…d6", "5…Bg4", "6…Bh5", "5…Nf6"]);
  await expect(page.locator("#queue-grid .qg-branch")).toHaveText(["7.Nc39.bxc3", "4…d65…Bg46…Bh55…Nf6"]);
  // The chapter's code stands apart from its name
  await expect(page.locator("#queue-grid .qg-ch-code")).toHaveText("E4");
  await expect(page.locator("#queue-grid .qg-ch-title")).toHaveText("Italian - 4.c3 Nf6");

  // Uniform 1-cell matrix: every tile shows its single concise branch move with identical width
  // regardless of order, while the full disambiguated path stays in both title and hover HUD
  const lines = ["main", "5...b5", "5...b5 / 6...Bb7", "5...b5 / 7...O-O", "7...O-O"];
  await show(lines);
  await expect(tiles).toHaveText(["main", "5…b5", "6…Bb7", "7…O-O", "7…O-O"]);
  await expect(tiles.nth(3)).toHaveAttribute("title", /5\.\.\.b5 \/ 7\.\.\.O-O/);
  const hudTitle = await tiles.nth(3).evaluate((el) => JSON.parse(el.dataset.hud).title);
  expect(hudTitle).toContain("5...b5 / 7...O-O");
  const widths = await tiles.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
  expect(new Set(widths).size).toBe(1);
  await show(lines, ["5...b5 / 7...O-O", "7...O-O", "5...b5 / 6...Bb7", "main"], "hardest");
  await expect(tiles).toHaveText(["7…O-O", "7…O-O", "6…Bb7", "main"]);
  await expect(tiles.nth(0)).toHaveAttribute("title", /5\.\.\.b5 \/ 7\.\.\.O-O/);
  await expect(page.locator("#queue-grid .qg-branch")).toHaveCount(0);
  // Navigating from Openings grid directly into an empty Exercises grid clears .is-op via the empty early return
  await page.click("#nav-drills");
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  await page.selectOption("#filter-status", "retired");
  await expect(page.locator("#queue-grid .qg-empty")).toBeVisible();
  await page.click("#nav-openings");
  await expect(page.locator("#queue-grid")).toHaveClass(/\bis-op\b/);
  await page.click("#nav-drills");
  await expect(page.locator("#queue-grid .qg-empty")).toBeVisible();
  await expect(page.locator("#queue-grid")).not.toHaveClass(/\bis-op\b/);
  await page.selectOption("#filter-status", "all");
});

test("openings grid: a chapter name picks its whole opening family, then just itself", async ({ app: page }) => {
  // The family is the opening between the chapter code and " - "; no " - " means no family
  const families = await page.evaluate(() => [
    "E1 Ruy Lopez - Neo-Arkhangelsk (5.O-O)", "C2 Caro-Kann - Karpov (4...Nd7)", "Ruy Lopez - Exchange",
    "12. Queen endings - Basics", "E8 Four Knights (3.Nc3 Nf6)", "",
  ].map(openingFamily));
  expect(families).toEqual(["Ruy Lopez", "Caro-Kann", "Ruy Lopez", "Queen endings", null, null]);

  // The fixture's two lines share a chapter: give them a chapter each in one family
  await openOpenings(page);
  await page.evaluate(() => {
    const [a, b] = window.app.state.openings;
    a.event = "W1 Ruy Lopez - Main Line";
    b.event = "W2 Ruy Lopez - Berlin";
    window.app.refreshChapterOptions();
    window.app.rebuildQueueAndSelect();
  });
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  const tiles = page.locator("#queue-grid .qg-tile");
  const chapter = (name) => page.locator("#queue-grid .qg-ch-name", { hasText: name });
  const chapterSel = page.locator("#filter-chapter");
  // The dropdown lists families by side, never individual chapters
  await expect(chapterSel.locator("optgroup")).toHaveCount(1);
  await expect(chapterSel.locator("optgroup[label=White] option")).toHaveText(["Ruy Lopez (2 chapters)"]);
  await expect(chapterSel.locator("option[value='W1 Ruy Lopez - Main Line']")).toHaveCount(0);

  await chapter("Main Line").click();
  await expect(chapterSel).toHaveValue("family::White::Ruy Lopez");
  await expect(page.locator("#filter-db")).toHaveValue("White");
  await expect(tiles).toHaveCount(2);
  await expect(chapter("Main Line")).toHaveAttribute("aria-pressed", "true");
  await expect(chapter("Berlin")).toHaveAttribute("aria-pressed", "true");

  // Inside the family, a chapter narrows to itself; clicking it again goes back to the family
  await chapter("Berlin").click();
  await expect(chapterSel).toHaveValue("W2 Ruy Lopez - Berlin");
  await expect(chapterSel.locator("option:checked")).toHaveText("↳ Ruy Lopez - Berlin");
  await expect(tiles).toHaveCount(1);
  await chapter("Berlin").click();
  await expect(chapterSel).toHaveValue("family::White::Ruy Lopez");
  await expect(chapterSel.locator("option[value='W2 Ruy Lopez - Berlin']")).toHaveCount(0);
  await expect(tiles).toHaveCount(2);

  // The list keeps its Chapter column for a family (it hides it for one chapter)
  await page.click('.queue-view-btn[data-queue-view="list"]');
  await expect(page.locator("#queue-table")).not.toHaveClass(/hide-ch-filtered/);
  await expect(page.locator("#queue-body tr")).toHaveCount(2);
  await page.click('.queue-view-btn[data-queue-view="grid"]');

  // A chapter with no family of its own is listed as a family of one, and picks itself
  await page.evaluate(() => {
    window.app.state.openings[1].event = "W3 Four Knights";
    window.app.refreshChapterOptions("__all__");
    window.app.rebuildQueueAndSelect();
  });
  await expect(chapterSel.locator("optgroup[label=White] option")).toHaveText(["Ruy Lopez - Main Line", "Four Knights"]);
  await chapter("Four Knights").click();
  await expect(chapterSel).toHaveValue("family::White::W3 Four Knights");
  await expect(tiles).toHaveCount(1);
  await chapter("Four Knights").click();
  await expect(chapterSel).toHaveValue("__all__");
  await chapterSel.selectOption({ label: "Ruy Lopez - Main Line" });
  await expect(tiles).toHaveCount(1);
  // A family of one is one chapter, so the list drops its Chapter column
  await page.click('.queue-view-btn[data-queue-view="list"]');
  await expect(page.locator("#queue-table")).toHaveClass(/hide-ch-filtered/);
});

test("exercises: the chapter dropdown lists chapters under their book", async ({ app: page }) => {
  const chapterSel = page.locator("#filter-chapter");
  await expect(chapterSel.locator("optgroup")).toHaveCount(1);
  await expect(chapterSel.locator("optgroup[label=Endgames] option"))
    .toHaveText(["Back rank", "Sicilian development", "Queen and king", "Open file"]);
  await chapterSel.selectOption("Queen and king");
  await expect(page.locator("#queue-table")).toHaveClass(/hide-ch-filtered/);
});

test("exercises: with Hide retired ticked, a chapter that is all retired leaves the chapter dropdown", async ({ app: page }) => {
  const chapterSel = page.locator("#filter-chapter");
  const hide = page.locator("#filter-hide-retired");
  const options = chapterSel.locator("optgroup[label=Endgames] option");
  await expect(hide).toBeChecked();
  await page.evaluate(() => {
    for (const ex of window.app.state.exercises) if (ex.event === "Open file") ex.state = "retired";
    window.app._refreshChapterKeepingPick();
  });
  await expect(options).toHaveText(["Back rank", "Sicilian development", "Queen and king"]);

  // Unticked, or browsing retired cards, it is listed again
  await hide.uncheck();
  await expect(options).toHaveText(["Back rank", "Sicilian development", "Queen and king", "Open file"]);
  await chapterSel.selectOption("Open file");
  // The chapter being looked at stays picked when the box is ticked again
  await hide.check();
  await expect(chapterSel).toHaveValue("Open file");
  await chapterSel.selectOption("__all__");
  await expect(options).toHaveCount(4); // still listed until the list is rebuilt
  await page.locator("#filter-status").selectOption("retired");
  await expect(options).toHaveText(["Back rank", "Sicilian development", "Queen and king", "Open file"]);
  await page.locator("#filter-status").selectOption("all");
  await expect(options).toHaveText(["Back rank", "Sicilian development", "Queen and king"]);
});

test("review due: one button shows every due card, whatever the filters, and starts the first", async ({ app: page }) => {
  await page.click("#nav-drills");
  await expect(page.locator("#page-drills.browsing .board-column")).toBeVisible();
  const btn = page.locator("#btn-review-due");
  // Nothing due in the fixture yet
  await page.evaluate(() => {
    for (const ex of window.app.state.exercises) if (ex.state === "due") ex.state = "later";
    window.app.state.summary.due = 0;
    window.app.rebuildQueueAndSelect();
  });
  // With new cards left today it offers those instead
  await expect(btn).toBeEnabled();
  await expect(btn).toHaveText(/Learn \d+ new/);
  await page.evaluate(() => {
    for (const ex of window.app.state.exercises) if (ex.state === "new") ex.state = "later";
    window.app.rebuildQueueAndSelect();
  });
  await expect(btn).toBeDisabled();
  await expect(btn).toHaveText("Nothing due");

  // Two due cards, in a different chapter from the one being looked at, while searching
  const due = await page.evaluate(() => {
    const app = window.app;
    const picks = app.state.exercises.filter((e) => e.event === "Open file").slice(0, 2);
    for (const ex of picks) ex.state = "due";
    app.state.summary.due = picks.length;
    return picks.map((e) => e.id);
  });
  await page.locator("#filter-chapter").selectOption("Back rank");
  await page.fill("#queue-search", "zzz");
  await expect(btn).toHaveText(`Review ${due.length} due`);
  await btn.click();

  await expect(page.locator("#queue-search")).toHaveValue("");
  await expect(page.locator("#filter-db")).toHaveValue("__all__");
  await expect(page.locator("#filter-chapter")).toHaveValue("__all__");
  await expect(page.locator("#filter-status")).toHaveValue("due");
  await expect(page.locator("#filter-order")).toHaveValue("review");
  await expect(page.locator("#queue-body tr")).toHaveCount(due.length);
  await page.waitForFunction((ids) => ids.includes(window.app.currentRow?.id) && window.app.currentDetail, due);

  // The last due card done (its next review pushed back), Next says so instead of "all done"
  await page.evaluate((ids) => {
    for (const ex of window.app.state.exercises) if (ids.includes(ex.id)) ex.state = "later";
    window.app.state.summary.due = 0;
  }, due);
  await page.evaluate(() => window.app.actionNext());
  await expect(page.locator("#coach-title")).toHaveText("All due reviews done");
  await expect(page.locator("#feedback-box")).toContainText("You've reviewed everything that was due.");
  const showAll = page.locator("#btn-show-all-statuses");
  await expect(showAll).toBeVisible();
  // Space (or the button) goes back to every status and on with the queue
  await page.keyboard.press("Space");
  await expect(page.locator("#filter-status")).toHaveValue("all");
  await expect(showAll).toBeHidden();
  await page.waitForFunction(() => window.app.currentDetail && window.app.drillState !== "idle");

  // Games have no review queue, so no button
  await page.click("#nav-games");
  await expect(btn).toBeHidden();
});

test("reset filters: every filter back to All and the default order, on all three pages", async ({ app: page }) => {
  const reset = page.locator("#btn-reset-filters");
  const val = (id) => page.locator(`#${id}`);
  const total = await page.evaluate(() => window.app.state.exercises.filter((e) => e.state !== "retired").length);

  // Hidden when filters are already at defaults
  await expect(reset).toBeHidden();

  // Drills
  await val("filter-db").selectOption("Endgames");
  await expect(reset).toBeVisible();
  await val("filter-chapter").selectOption("Back rank");
  await val("filter-status").selectOption("due_new");
  await val("filter-order").selectOption("random");
  await val("filter-hide-retired").uncheck();
  await page.fill("#queue-search", "zzz");
  await reset.click();
  await expect(reset).toBeHidden();
  await expect(val("filter-db")).toHaveValue("__all__");
  await expect(val("filter-chapter")).toHaveValue("__all__");
  await expect(val("filter-status")).toHaveValue("all");
  await expect(val("filter-order")).toHaveValue("review");
  await expect(val("filter-hide-retired")).toBeChecked();
  await expect(val("queue-search")).toHaveValue("");
  await expect(page.locator("#queue-body tr")).toHaveCount(total);
  // Kept: the page opens with them next time
  expect(await page.evaluate(() => window.app.state.settings.filter_order)).toBe("review");

  // Openings
  await openOpenings(page);
  await val("filter-db").selectOption("White");
  await val("filter-status").selectOption("new");
  await val("filter-order").selectOption("book");
  await reset.click();
  await expect(val("filter-db")).toHaveValue("__all__");
  await expect(val("filter-chapter")).toHaveValue("__all__");
  await expect(val("filter-status")).toHaveValue("all");
  await expect(val("filter-order")).toHaveValue("review");

  // Games: no review order there, so its own default
  await openGames(page);
  await val("filter-game-status").selectOption("played");
  await val("filter-game-order").selectOption("newest");
  await expect(reset).toBeVisible();
  await reset.click();
  await expect(val("filter-db")).toHaveValue("__all__");
  await expect(val("filter-game-era")).toHaveValue("__all__");
  await expect(val("filter-game-status")).toHaveValue("all");
  await expect(val("filter-game-order")).toHaveValue("collection");
  await expect(page.locator("#queue-body tr")).toHaveCount(2);
});

test("stats: an opening family's row filters the queue to all its chapters", async ({ app: page }) => {
  await openOpenings(page);
  await page.evaluate(() => {
    const [a, b] = window.app.state.openings;
    a.event = "W1 Ruy Lopez - Main Line";
    b.event = "W2 Ruy Lopez - Berlin";
  });
  await page.click("#nav-stats");
  await page.waitForFunction(() => Boolean(window.app.statsData));
  // Two chapters of one family and one of their own, grouped by Side -> Opening Family -> Chapter
  await page.evaluate(() => {
    const row = (chapter, tried, due) => ({
      side: "White", db_label: "White Repertoire", chapter, total: 2, tried, mastered: 0, due,
      attempts: tried, passed: tried, accuracy: tried ? 100 : null, avg_stability: tried ? 2 : null,
      avg_stability_text: tried ? "2d" : "—",
    });
    window.app.statsExpandedGroups = new Set(["White::Ruy Lopez"]);
    window.app._renderGroupedOpeningChapters(document.getElementById("stats-books-body"), [
      row("W1 Ruy Lopez - Main Line", 1, 1), row("W2 Ruy Lopez - Berlin", 1, 0), row("W3 Four Knights", 0, 0),
    ]);
  });
  const famRow = page.locator("#stats-books-body .stats-fam-row");
  await expect(famRow).toHaveCount(1);
  await expect(famRow.locator("td").first()).toContainText("Ruy Lopez");
  await expect(famRow.locator("td").first()).toContainText("2 ch");
  await expect(famRow.locator("td").nth(1)).toHaveText("2/4");
  await expect(page.locator("#stats-books-body .stats-ch-row.in-fam")).toHaveCount(2);
  await expect(page.locator("#stats-books-body .stats-ch-row:not(.in-fam)")).toHaveText(/W3 Four Knights/);

  await famRow.hover();
  await famRow.locator(".stats-fam-drill").click();
  await expect(page.locator("#filter-chapter")).toBeVisible();
  await expect(page.locator("#filter-chapter")).toHaveValue("family::White::Ruy Lopez");
  await expect(page.locator("#filter-db")).toHaveValue("White");
  await expect(page.locator("#queue-body tr")).toHaveCount(2);
});

test("stats: Next due card and the Up Next list", async ({ app: page }) => {
  // Before the main PC’s 4 AM boundary, the next study day starts this calendar morning.
  await page.clock.setFixedTime(await page.evaluate(() => new Date(2026, 11, 8, 2, 0, 0).getTime()));
  await page.click("#nav-stats");
  await page.click('[data-stats-scope="exercises"]');
  await page.waitForFunction(() => window.app.statsData?.scope === "exercises");
  await expect(page.locator("#kpi-next-due")).toContainText("nothing scheduled");
  await expect(page.locator("#stats-upnext-body")).toContainText("Nothing scheduled");
  await expect(page.locator("#stats-kpi-grid > .kpi-card")).toHaveCount(6);

  const ids = await page.evaluate(() => {
    const app = window.app;
    const ex = app.state.exercises;
    const now = Date.now() / 1000;
    const card = (e, mins, like = e) => ({
      id: e.id, kind: "exercise", db_label: e.db_label, event: like.event, ref: e.ref, side: like.side,
      due: now + mins * 60, retry: true, day_offset: 0, day_count: 3, date: "2026-12-07",
    });
    const tomorrow = new Date(Date.now());
    tomorrow.setHours(4, 0, 0, 0);
    const st = app.statsData;
    st.summary.due = 1;
    st.forecast[0].count = 4;
    st.forecast[3].count = 2;
    st.upcoming = [
      card(ex[0], 5),
      card(ex[1], 12),
      card(ex[2], 20, ex[1]),   // retries in one chapter still have distinct deadlines
      ...[ex[3], ex[0]].map(e => ({ ...card(e, 0, ex[3]), due: tomorrow.getTime() / 1000,
        retry: false, day_offset: 1, day_count: 2, date: "2026-12-08" })),
    ];
    app.renderStats();
    return ex.map((e) => e.id);
  });

  const next = page.locator("#kpi-next-due");
  await expect(next.locator(".kpi-value")).toHaveText("5 min");
  await expect(next.locator(".kpi-sub")).toContainText("Failed card retry");

  const body = page.locator("#stats-upnext-body");
  await expect(page.locator("#stats-upnext-meta")).toHaveText("Click a position to drill early");
  await expect(body.locator("tr.upnext-day")).toHaveText(["Later today · 3 cards", "Tomorrow · 2 cards"]);
  const rows = body.locator("tr[data-upnext-idx]");
  await expect(rows).toHaveCount(4);
  await expect(body.locator(".upnext-retry")).toHaveText(["Retry in 5 min", "Retry in 12 min", "Retry in 20 min"]);
  await expect(rows.nth(3)).toContainText("2 cards");
  await expect(rows.nth(3).locator("[data-until]")).toHaveCount(0);
  await expect(body).not.toContainText("4:00");
  await expect(page.locator("#stats-upnext-later")).toHaveCount(0);

  // No countdown for a normal batch, even before 4 AM on the calendar day it comes due.
  await page.evaluate(() => {
    const app = window.app;
    app.statsData.upcoming = app.statsData.upcoming.filter(item => !item.retry);
    app.statsData.forecast[0].count = 1;
    app.renderStats();
  });
  await expect(next.locator(".kpi-value")).toHaveText("2 cards");
  await expect(next.locator(".kpi-sub")).toHaveText("Tomorrow");
  await expect(page.locator("#page-stats [data-until]")).toHaveCount(0);

  // A grouped row opens its first card on the Drills page.
  await rows.first().click();
  await expect(page.locator("#page-drills")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.app.currentRow?.id)).toBe(ids[3]);

  // "due now" opens the Drills queue on what's due
  await page.click("#nav-stats");
  await expect(page.locator("#kpi-next-due")).toContainText("nothing scheduled");
  await page.evaluate(() => {
    const app = window.app;
    app.statsData.summary.due = 1;
    app.renderStats();
  });
  await page.click("#stats-upnext-body tr[data-upnext-now]");
  await expect(page.locator("#page-drills")).toBeVisible();
  await expect(page.locator("#filter-status")).toHaveValue("due");
});

// Open the Games page (it opens in browse mode), start the list and wait for the first game's setup
async function openGames(page) {
  await page.click("#nav-games");
  await expect(page.locator("#page-drills.browsing")).toBeVisible();
  await page.click("#btn-start-queue");
  await page.waitForFunction(() => {
    const a = window.app;
    return a.isGamesMode() && a.currentDetail?.kind === "game" && a.drillState === "game_setup";
  });
}

test("games: guess the moves, side lines appear as the game reaches them", async ({ app: page }) => {
  const saves = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/api/game/record")) saves.push(req.postDataJSON());
  });
  await openGames(page);
  await expect(page.locator("#drill-summary-text")).toHaveText("2 games");
  await expect(page.locator("#queue-body tr")).toHaveCount(2);
  await expect(page.locator("#btn-hint")).toBeHidden();
  // The winner's side is chosen by default
  await expect(page.locator('[data-game-side="White"]')).toHaveClass(/active/);

  // Start at move 15 as White: 15.Bxd7+ is the first move to guess
  await page.fill("#game-start-move", "15");
  await page.press("#game-start-move", "Enter");
  await page.waitForFunction(() => window.app.drillState === "guessing");
  const tree = page.locator("#var-tree");
  await expect(tree.locator(".mv-btn", { hasText: "Rd1" })).toBeVisible();
  await expect(tree.locator(".sl-row")).toContainText("4.d5Nf6"); // a side line from before the start
  await expect(tree).not.toContainText("Bxf6"); // 15.Bxf6 branches off the move to guess
  await expect(tree).not.toContainText("Bxd7");

  // A miss that the annotator looked at too: their note waits until the move is settled
  await clickMove(page, "g5f6");
  await expect(page.locator("#feedback-box")).toHaveClass(/\bbad\b/);
  await expect(page.locator("#feedback-box")).toContainText("The annotator looked at this move too");
  await expect(page.locator("#feedback-box")).not.toContainText("gives the black king air");
  // Then the game move on the second try, and the annotator's note on the line you tried
  await page.waitForFunction(() => window.app.board.interactive);
  await clickMove(page, "b5d7");
  await expect(tree).toContainText("Bxf6");
  await expect(page.locator('#var-tree .mv-btn.mark-second')).toContainText("Bxd7+");
  await expect(page.locator("#feedback-box .fb-note")).toHaveText(
    "The annotator considered 15. Bxf6 gxf6: Taking the knight gives the black king air."
  );
  await expect(tree.locator(".sl-row .mv-btn.is-tried")).toHaveText("15.Bxf6");

  // Replies are manual on the Games page by default: the note stays up until Space. Reply is
  // the one primary action; Next only shows once the game is over.
  await expect(page.locator("#btn-reply-mode")).toContainText("Manual");
  await expect(page.locator("#btn-reply")).toBeVisible();
  await expect(page.locator("#btn-next")).toBeHidden();
  await page.keyboard.press("Space");

  // While waiting, look back at an earlier move, then return to the game
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "Nxd7");
  await page.click("#btn-var-back");
  await expect(page.locator("#btn-game-return")).toBeVisible();
  expect(await page.evaluate(() => window.app.board.interactive)).toBe(false);
  await page.keyboard.press("Escape");
  await expect(page.locator("#btn-game-return")).toBeHidden();

  // S shows the game move and plays it
  await page.keyboard.press("s");
  await expect(page.locator('#var-tree .mv-btn.mark-missed')).toContainText("Qb8+");
  await page.keyboard.press("Space");

  // The last move on the first try ends the game
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "Nxb8");
  await clickMove(page, "d1d8");
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#btn-next")).toBeVisible();
  // Points per move: second try ½, missed 0, first try 1
  await expect(page.locator("#feedback-box")).toContainText("you scored 50%");
  await expect(page.locator(".miss-chip")).toHaveText("16. Qb8+");
  await expect(page.locator('#var-tree .mv-btn.mark-first')).toContainText("Rd8#");

  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0].start_ply).toBe(28);
  expect(saves[0].results.map((r) => r.result)).toEqual(["second", "missed", "first"]);
  await expect(page.locator("#queue-body tr.active .col-g-best")).toHaveText("50%");

  // The explorer: a comment row shows its first line, and selecting the move puts the whole note
  // in the note panel while hiding the duplicate inline comment row (restored on free play or move away)
  const noteRow = tree.locator(".mv-crow", { hasText: "Hitting f7." });
  await noteRow.click();
  await expect(page.locator("#var-note-label")).toHaveText("6. Bc4");
  await expect(page.locator("#var-note-text")).toHaveText("Hitting f7.");
  await expect(noteRow).toBeHidden();
  await page.evaluate(() => window.app._renderVarNote(null));
  await expect(noteRow).toBeVisible();
  await tree.locator(".mv-btn", { hasText: "Bc4" }).first().click();
  await expect(noteRow).toBeHidden();
  await page.locator("#btn-var-fwd").click();
  await expect(page.locator("#var-note")).toHaveClass(/is-empty/);
  await expect(noteRow).toBeVisible();

  // Every side line shows without opening anything, and its moves can be selected
  await tree.locator(".sl-row .mv-btn", { hasText: "gxf6" }).click();
  await expect(tree.locator(".sl-row .mv-btn.active")).toHaveText("gxf6");

  // Next opens the other game, set up for its winner (Black)
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.drillState === "game_setup" && window.app.currentDetail.black === "Victor");
  await expect(page.locator('[data-game-side="Black"]')).toHaveClass(/active/);
});

test("games: the engine gives credit for a move as good as the game move", async ({ app: page }) => {
  const saves = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/api/game/record")) saves.push(req.postDataJSON());
  });
  // The engine's verdicts are faked: better, as good, decent, then a miss
  const verdicts = ["better", "equal", "decent", "miss"];
  const sans = { h1e1: "Re1", d1d2: "Rd2", b3b5: "Qb5", d1e1: "Re1" };
  await page.route("**/api/game/grade", (route) => {
    const body = route.request().postDataJSON();
    const game = { uci: body.game_move, san: "game", cp: 300, mate: null };
    route.fulfill({
      json: {
        available: true,
        verdict: verdicts.shift(),
        loss: 2.5,
        move: { uci: body.move, san: sans[body.move], cp: 250, mate: null },
        game,
        best: game,
      },
    });
  });
  await openGames(page);
  await page.evaluate(() => { window.app.state.engine = { path: "stockfish-fake" }; });
  await page.fill("#game-start-move", "14");
  await page.press("#game-start-move", "Enter");
  await page.waitForFunction(() => window.app.drillState === "guessing");

  // One the engine prefers to the game move: full credit (no bonus), and its own mark
  await clickMove(page, "h1e1");
  await expect(page.locator("#feedback-box")).toContainText("Re1: the engine prefers it to the game move, 14. Rd1");
  const better = page.locator("#var-tree .mv-btn.mark-better");
  await expect(better).toContainText("Rd1");
  await expect(better.locator(".mv-mark")).toHaveAttribute("title", "You played Re1: the engine preferred it to the game move");
  await page.keyboard.press("Space");

  // As good as the game move: full credit, and the game move is played
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "Qe6");
  await clickMove(page, "d1d2");
  await expect(page.locator("#feedback-box")).toContainText("Rd2 is as good as the game move, 15. Bxd7+");
  await expect(page.locator("#feedback-box")).toContainText("Engine, for you: Rd2 +2.5, the game move game +3.0.");
  const equal = page.locator("#var-tree .mv-btn.mark-equal");
  await expect(equal).toContainText("Bxd7+");
  await expect(equal.locator(".mv-mark")).toHaveAttribute("title", "You played Rd2: as good as the game move");
  await page.keyboard.press("Space");

  // A decent alternative: half credit
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "Nxd7");
  await clickMove(page, "b3b5");
  await expect(page.locator("#feedback-box")).toContainText("Qb5 is a decent alternative");
  await expect(page.locator("#var-tree .mv-btn.mark-decent")).toContainText("Qb8+");
  await page.keyboard.press("Space");

  // Worse than that: a miss with the engine's view, then the game move on the second try
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "Nxb8");
  await clickMove(page, "d1e1");
  await expect(page.locator("#feedback-box")).toHaveClass(/\bbad\b/);
  // Both evaluations, but not the game move's name: it's still to be found
  await expect(page.locator("#feedback-box")).toContainText("Engine, for you: Re1 +2.5, the game move +3.0.");
  await page.waitForFunction(() => window.app.board.interactive);
  await clickMove(page, "d1d8");
  await page.waitForFunction(() => window.app.drillState === "completed");
  // (1 + 1 + ½ + ½) / 4
  await expect(page.locator("#feedback-box")).toContainText("you scored 75% (0% the game move on the first try)");
  await expect(page.locator("#feedback-box")).toContainText("1 the engine preferred");
  await expect(page.locator("#feedback-box")).toContainText("1 as good as the game move");

  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0].results).toEqual([
    { ply: 27, result: "better", try: 1, played: "Re1", loss: 2.5 },
    { ply: 29, result: "equal", try: 1, played: "Rd2", loss: 2.5 },
    { ply: 31, result: "decent", try: 1, played: "Qb5", loss: 2.5 },
    { ply: 33, result: "second" },
  ]);
  await expect(page.locator("#queue-body tr.active .col-g-best")).toHaveText("75%");
});

test("games: after a game, the evaluation graph fills in, marks the misses and moves the board", async ({ app: page }) => {
  // The engine's look at the game is faked: two positions first, then all five (1.f3 e5 2.g4 Qh4#)
  const evals = [
    { cp: 20, mate: null }, { cp: -60, mate: null }, { cp: -50, mate: null },
    { cp: null, mate: -1 }, { cp: -100000, mate: null, over: "0-1" },
  ];
  let asked = 0;
  await page.route("**/api/game/analysis", (route) => {
    asked += 1;
    const n = asked === 1 ? 2 : evals.length;
    route.fulfill({ json: { available: true, done: n === evals.length, total: evals.length, evals: evals.slice(0, n) } });
  });
  const stops = [];
  await page.route("**/api/game/analysis/stop", (route) => {
    stops.push(route.request().postDataJSON());
    route.fulfill({ json: { stopped: true } });
  });
  const graph = page.locator("#eval-graph");

  await openGames(page);
  await page.locator("#queue-body tr", { hasText: "Patzer" }).click();
  await page.waitForFunction(() => window.app.drillState === "game_setup" && window.app.currentDetail.white === "Patzer");
  await page.click('[data-game-side="White"]');
  await page.click("#btn-game-start");
  await page.waitForFunction(() => window.app.drillState === "guessing" && window.app.board.interactive);
  await page.keyboard.press("s");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "e5");
  await page.keyboard.press("s");
  // No graph while guessing: it would give away the positions still to come
  await expect(graph).toBeHidden();
  expect(asked).toBe(0);
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.drillState === "completed");

  await expect(graph).toBeVisible();
  await expect(page.locator("#eval-graph-status")).toHaveText("");
  await expect(graph.locator(".eg-area")).toHaveCount(2); // White's half and Black's
  // Both misses (1.f3 and 2.g4) are marked
  await expect(graph.locator("circle.eg-mark.missed")).toHaveCount(2);
  // The board is on the last move: the line is at the right end, and the readout has the result
  await expect(page.locator("#eval-graph-readout")).toContainText("0–1");
  const svg = page.locator("#eval-graph-svg");
  const box = await svg.boundingBox();
  const cursorX = () => graph.locator(".eg-cursor").getAttribute("x1").then(Number);
  expect(Math.abs(await cursorX() - (box.width - 4))).toBeLessThan(1.5);

  // Plotted as White's winning chances (Lichess's curve), not centipawns: -0.6 sits well inside
  const yOf = (cp) => 42 - ((2 / (1 + Math.exp(-0.00368208 * cp)) - 1) / 1.05) * 42;
  const points = await graph.locator(".eg-line").getAttribute("points");
  const ys = points.split(" ").map((p) => Number(p.split(",")[1]));
  expect(Math.abs(ys[1] - yOf(-60))).toBeLessThan(0.2);
  expect(Math.abs(ys[3] - yOf(-1000))).toBeLessThan(0.2); // mate: the 1000 cap, like Lichess

  // Clicking the graph goes to that move
  await svg.click({ position: { x: 4 + (box.width - 8) / 4, y: 20 } });
  await page.waitForFunction(() => window.app.currentNode?.ply === 1);
  await expect(page.locator("#eval-graph-readout")).toContainText("−0.6 · missed");
  expect(Math.abs(await cursorX() - (4 + (box.width - 8) / 4))).toBeLessThan(1.5);
  // The arrow keys move the line too
  await page.keyboard.press("Home");
  await expect.poll(cursorX).toBeLessThan(5);

  // Restart: the setup screen, no graph (it would give the game away), and a way back to it
  const review = page.locator("#btn-game-review");
  await page.click("#btn-restart");
  await page.waitForFunction(() => window.app.drillState === "game_setup");
  await expect(graph).toBeHidden();
  await expect(review).toBeVisible();
  await review.click();
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#feedback-box")).toContainText("Your last attempt (just now), as White: you scored 0%.");
  await expect(page.locator("#feedback-box .miss-chip")).toHaveCount(2);
  await expect(graph).toBeVisible();
  await expect(graph.locator("circle.eg-mark.missed")).toHaveCount(2);
  await expect(page.locator("#var-tree .mv-btn.mark-missed")).toHaveCount(2);
  await expect(review).toBeHidden();
  // Starting a new attempt from there: no graph while guessing
  await page.click("#btn-restart");
  await page.waitForFunction(() => window.app.drillState === "game_setup");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.drillState === "guessing");
  await expect(graph).toBeHidden();
  await page.keyboard.press("s");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "e5");
  await page.keyboard.press("s");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(graph).toBeVisible();

  // Leaving the game while it's still being analysed stops the engine
  await page.evaluate(() => { window.app._evalGraph.done = false; });
  await page.locator("#queue-body tr", { hasText: "Patzer" }).locator("xpath=following-sibling::tr[1] | preceding-sibling::tr[1]").first().click();
  await expect(graph).toBeHidden();
  await expect.poll(() => stops.length).toBe(1);
});

test("games: missed moves become exercise cards, and a move as good as the game move passes", async ({ app: page }) => {
  // Miss both of White's moves in the short game (1.f3 e5 2.g4 Qh4#): S shows each game move
  await openGames(page);
  await page.locator("#queue-body tr", { hasText: "Patzer" }).click();
  await page.waitForFunction(() => window.app.drillState === "game_setup" && window.app.currentDetail.white === "Patzer");
  await page.click('[data-game-side="Black"]');
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "f3");
  await page.keyboard.press("s");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "g4");
  await page.keyboard.press("s");
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#toast-stack")).toContainText('2 missed moves added to the "Game mistakes" book.');

  // The engine's verdicts are faked: as good as the game move, then only decent
  const verdicts = ["equal", "decent"];
  const sans = { d7d5: "d5", d7d6: "d6" };
  await page.route("**/api/game/grade", (route) => {
    const body = route.request().postDataJSON();
    const game = { uci: body.game_move, san: "game", cp: 20, mate: null };
    route.fulfill({
      json: {
        available: true,
        verdict: verdicts.shift(),
        loss: 2,
        move: { uci: body.move, san: sans[body.move], cp: 10, mate: null },
        game,
        best: game,
      },
    });
  });

  // Games stats opens the personal book without loading a graded position.
  await page.click("#nav-stats");
  await page.click('[data-stats-scope="games"]');
  await page.click("#insights [data-missed]");
  await expect(page.locator("#page-drills.browsing .board-column")).toBeVisible();
  await expect(page.locator("#filter-db")).toHaveValue("Game mistakes");
  await page.evaluate(() => { window.app.state.engine = { path: "stockfish-fake" }; });
  await expect(page.locator("#queue-body tr")).toHaveCount(2);
  // They share one chapter; each row names its game
  await expect(page.locator("#filter-chapter")).toHaveValue("Master games");
  await expect(page.locator("#queue-body tr").first()).toContainText("Patzer");

  // Move 1: a move Stockfish rates as good as the game move passes, and the game move is shown
  await page.locator("#queue-body tr", { hasText: "move 1" }).click();
  await page.waitForFunction(() => window.app.currentDetail?.game_id && window.app.currentDetail.ref === "move 1…" &&
    window.app.drillState === "awaiting_first");
  await expect(page.locator("#feedback-box")).toContainText("Find the game move for Black.");
  await expect(page.locator("#pre-prompt")).toHaveText("You missed this move in guess-the-move. Find the move Victor played.");
  await clickMove(page, "d7d5");
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#feedback-box")).toHaveClass(/\bgood\b/);
  await expect(page.locator("#feedback-box")).toContainText("d5 is as good as the game move, 1... e5.");
  await expect(page.locator("#queue-body tr", { hasText: "move 1" })).not.toContainText("new");

  // Move 2: only decent, so a miss with the engine's view; then the game move
  await page.locator("#queue-body tr", { hasText: "move 2" }).click();
  await page.waitForFunction(() => window.app.currentDetail?.ref === "move 2…" && window.app.drillState === "awaiting_first");
  await clickMove(page, "d7d6");
  await expect(page.locator("#feedback-box")).toHaveClass(/\bbad\b/);
  await expect(page.locator("#feedback-box")).toContainText("d6 isn't the game move.");
  // Only your move's evaluation: the game move is still to be found
  await expect(page.locator("#feedback-box")).toHaveText(/d6 isn't the game move\.\s*Engine, for you: d6 [+−-]0\.1\. Counted as Again: back in \d+ min\. Try again, or show the answer\.$/);
  await expect(page.locator("#feedback-box")).not.toContainText("the game move game");
  await page.waitForFunction(() => window.app.board.interactive);
  await clickMove(page, "d8h4");
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#feedback-box")).toHaveClass(/\bwarn\b/);
  expect(verdicts).toEqual([]);
});

test("stats: the Games view, and a finished game on the All view's heatmap", async ({ app: page }) => {
  // Finish the short game as Black, both moves on the first try (1...e5, 2...Qh4#)
  await openGames(page);
  await page.locator("#queue-body tr", { hasText: "Patzer" }).click();
  await page.waitForFunction(() => window.app.drillState === "game_setup" && window.app.currentDetail.white === "Patzer");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "f3");
  await clickMove(page, "e7e5");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "g4");
  await clickMove(page, "d8h4");
  await page.waitForFunction(() => window.app.drillState === "completed");

  await page.click("#nav-stats");
  // The All view counts the game once, next to reviews
  await expect(page.locator("#stats-activity-foot-meta")).toContainText("1 game");
  await page.click('[data-stats-scope="games"]');
  await expect(page.locator("#stats-forecast-chart")).toBeHidden();
  await expect(page.locator("#stats-meta-summary")).toHaveText("1 of 2 games played · 1 attempt");
  await expect(page.locator("#stats-kpi-grid")).toContainText("100%");
  await expect(page.locator("#insights")).toContainText("First plays");
  await expect(page.locator("#insights")).toContainText("100%");
  await expect(page.locator("#stats-gm-timeline .gm-bar")).toHaveCount(1);
  await expect(page.locator("#stats-activity-foot-meta")).toHaveText("1 game today");
  await expect(page.locator("#stats-gm-phases")).toContainText("Opening");
  const row = page.locator("#stats-gm-games-body tr", { hasText: "Patzer" });
  await expect(row).toContainText("Black");
  // A row opens the game on the Games page
  await row.click();
  await page.waitForFunction(() => window.app.isGamesMode() && window.app.currentDetail?.white === "Patzer");
  // Back on Exercises, the FSRS panels return
  await page.click("#nav-stats");
  await page.click('[data-stats-scope="exercises"]');
  await page.waitForFunction(() => window.app.statsData?.scope === "exercises");
  await expect(page.locator("#stats-forecast-chart")).toBeVisible();
  await expect(page.locator("#stats-gm-timeline")).toBeHidden();
});

test("games: filter by era and status, sort the list, and the choices are kept", async ({ app: page }) => {
  // The fixture: the Opera Game (Morphy, 1858, annotated) and a short 2001 game (Patzer - Victor)
  const names = () => page.$$eval("#queue-body tr .col-g-game", (tds) => tds.map((td) => td.textContent.split(/[ ,]/)[0]));
  const choose = async (id, value) => {
    await page.selectOption(id, value);
    await page.waitForFunction(([key, v]) => window.app.state.settings[key] === v,
      [{ "#filter-db": "game_filter_db", "#filter-game-era": "game_filter_era", "#filter-game-status": "game_filter_status",
        "#filter-game-order": "game_filter_order" }[id], value]);
  };
  await openGames(page);
  await expect(page.locator("#drill-summary-text")).toHaveText("2 games");
  // The Exercises page's own filters are hidden here, and these are hidden there
  await expect(page.locator("#filter-status")).toBeHidden();
  await expect(page.locator("#filter-game-order")).toBeVisible();

  // Era: the decades the games come from
  await expect(page.locator("#filter-game-era option")).toHaveText(["All eras", "1850s", "2000s"]);
  await choose("#filter-game-era", "1850");
  await expect(page.locator("#drill-summary-text")).toHaveText("1 game");
  expect(await names()).toEqual(["Morphy"]);
  await choose("#filter-game-era", "__all__");

  // Order
  expect(await names()).toEqual(["Morphy", "Patzer"]);
  await choose("#filter-game-order", "newest");
  expect(await names()).toEqual(["Patzer", "Morphy"]);
  await choose("#filter-game-order", "oldest");
  expect(await names()).toEqual(["Morphy", "Patzer"]);
  await choose("#filter-game-order", "shortest");
  expect(await names()).toEqual(["Patzer", "Morphy"]);
  await choose("#filter-game-order", "annotated");
  expect(await names()).toEqual(["Morphy", "Patzer"]);
  // Random holds its order while you work through the list
  await choose("#filter-game-order", "random");
  const shuffled = await names();
  await page.evaluate(() => window.app.rebuildQueueAndSelect());
  expect(await names()).toEqual(shuffled);

  // Nothing played yet
  await choose("#filter-game-status", "played");
  await expect(page.locator("#coach-title")).toHaveText("No games match");
  await choose("#filter-game-status", "all");
  await choose("#filter-game-order", "collection");

  // Play the short game as Black and show both moves: played, with a best score of 0%
  await page.locator("#queue-body tr", { hasText: "Patzer" }).click();
  await page.waitForFunction(() => window.app.drillState === "game_setup" && window.app.currentDetail.white === "Patzer");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "f3");
  await page.click("#btn-answer");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.san === "g4");
  await page.click("#btn-answer");
  await page.waitForFunction(() => window.app.drillState === "completed");
  // The attempt is saved in the background; the list knows it's played once that returns
  await page.waitForFunction(() => window.app.state.games.find((g) => g.white === "Patzer").attempts === 1);

  await choose("#filter-game-status", "played");
  expect(await names()).toEqual(["Patzer"]);
  await choose("#filter-game-status", "improve");
  expect(await names()).toEqual(["Patzer"]);
  await choose("#filter-game-status", "unplayed");
  expect(await names()).toEqual(["Morphy"]);
  await choose("#filter-game-status", "all");
  await choose("#filter-game-order", "lowest");
  expect(await names()).toEqual(["Patzer", "Morphy"]); // played games first
  await choose("#filter-game-order", "stale");
  expect(await names()).toEqual(["Morphy", "Patzer"]); // never played first

  // The choices survive a restart
  await choose("#filter-game-era", "2000");
  await choose("#filter-game-status", "played");
  await page.reload();
  await page.waitForFunction(() => window.app?.state && !window.app._starting && window.app._browsing);
  await openGames(page);
  await expect(page.locator("#filter-game-era")).toHaveValue("2000");
  await expect(page.locator("#filter-game-status")).toHaveValue("played");
  await expect(page.locator("#filter-game-order")).toHaveValue("stale");
  expect(await names()).toEqual(["Patzer"]);

  // Opening a game from Stats that the filters hide shows the whole list again
  await choose("#filter-game-status", "unplayed");
  await page.click("#nav-stats");
  await page.click('[data-stats-scope="games"]');
  await page.locator("#stats-gm-games-body tr", { hasText: "Patzer" }).click();
  await page.waitForFunction(() => window.app.isGamesMode() && window.app.currentDetail?.white === "Patzer");
  await expect(page.locator("#filter-game-status")).toHaveValue("all");
  await expect(page.locator("#filter-game-era")).toHaveValue("__all__");
  expect(await names()).toEqual(["Morphy", "Patzer"]); // still least recently played first
});

test("games: the move list keeps the newest move in view", async ({ app: page }) => {
  // A short window, so the Opera Game's notes overflow the move list
  await page.setViewportSize({ width: 1280, height: 820 });
  await openGames(page);
  await page.keyboard.press("Space");
  // The newest move sits inside the list's visible area
  const newestInView = () => page.evaluate(() => {
    const tree = document.getElementById("var-tree");
    const btn = tree.querySelector(`.mv-btn[data-nid="${window.app.game.live.nid}"]`);
    const t = tree.getBoundingClientRect();
    const b = btn.getBoundingClientRect();
    return { inView: b.top >= t.top - 1 && b.bottom <= t.bottom + 1, overflows: tree.scrollHeight > tree.clientHeight };
  });
  let overflowed = false;
  // Show White's moves and step through Black's replies for the first 10 moves
  for (let move = 1; move <= 10; move++) {
    await page.waitForFunction(() => window.app.board.interactive && window.app.game.live.turn === "w");
    await page.click("#btn-answer");
    await page.waitForFunction(() => window.app.game.live.turn === "b");
    let pos = await newestInView();
    expect(pos.inView, `White's move ${move}`).toBe(true);
    await page.keyboard.press("Space");
    await page.waitForFunction(() => window.app.game.live.turn === "w");
    pos = await newestInView();
    expect(pos.inView, `Black's move ${move}`).toBe(true);
    overflowed ||= pos.overflows;
  }
  expect(overflowed, "the list overflowed, so it had to scroll").toBe(true);

  // Scrolling up yourself isn't undone while you look
  await page.locator("#var-tree").hover();
  await page.mouse.wheel(0, -2000);
  await page.waitForFunction(() => document.getElementById("var-tree").scrollTop === 0);
  await page.evaluate(() => window.app.setFeedback("neutral", "A longer note", "that takes another line"));
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => document.getElementById("var-tree").scrollTop)).toBe(0);
});

test("games: start where your repertoire ends", async ({ app: page }) => {
  await openGames(page);
  const rep = page.locator("#game-start-rep");
  // The Opera Game leaves the White repertoire (1.e4 e5 2.Nf3 Nc6) at 2...d6
  await expect(rep).toBeEnabled();
  await expect(rep).not.toHaveClass(/active/);
  await rep.click();
  await expect(rep).toHaveClass(/active/);
  await expect(page.locator("#game-start-move")).toHaveValue("3");
  await expect(page.locator("#feedback-box")).toContainText("2 moves from your repertoire played for you. 15 moves to guess from move 3.");
  // No Black repertoire: nothing to skip
  await page.click('[data-game-side="Black"]');
  await expect(rep).toBeDisabled();
  await expect(page.locator("#game-start-move")).toHaveValue("1");
  await page.click('[data-game-side="White"]');
  await expect(page.locator("#game-start-move")).toHaveValue("3");

  // The choice is saved: the next game starts where it leaves the repertoire too (1.f3: at once)
  await expect.poll(() => page.evaluate(() => fetch("/api/state").then((r) => r.json())
    .then((st) => st.settings.game_start_repertoire))).toBe(true);
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.drillState === "guessing");
  expect(await page.evaluate(() => window.app.game.startPly)).toBe(4);
  await page.locator("#queue-body tr", { hasText: "Patzer" }).click();
  await page.waitForFunction(() => window.app.drillState === "game_setup" && window.app.currentDetail.white === "Patzer");
  // Patzer – Victor is set up for Black (the winner), with no Black repertoire
  await expect(rep).toBeDisabled();
  await page.click('[data-game-side="White"]');
  await expect(rep).toHaveClass(/active/);
  await expect(page.locator("#feedback-box")).toContainText("The game leaves your repertoire at once");

  // A move typed in is for this game only
  await page.fill("#game-start-move", "2");
  await expect(rep).not.toHaveClass(/active/);
  expect(await page.evaluate(() => window.app.state.settings.game_start_repertoire)).toBe(true);
});

test("games: replies are manual by default, separately from the other modes", async ({ app: page }) => {
  // Exercises keep Auto
  await expect(page.locator("#btn-reply-mode")).toContainText("Auto");
  await openGames(page);
  await expect(page.locator("#btn-reply-mode")).toContainText("Manual");
  // Switching Games to Auto leaves Exercises alone, and the choice is saved
  await page.click("#btn-reply-mode");
  await expect(page.locator("#btn-reply-mode")).toContainText("Auto");
  await page.click("#nav-drills");
  await page.click("#btn-review-due");
  await expect(page.locator("#btn-reply-mode")).toContainText("Auto");
  await page.click("#btn-reply-mode");
  await expect(page.locator("#btn-reply-mode")).toContainText("Manual");
  await openGames(page);
  await expect(page.locator("#btn-reply-mode")).toContainText("Auto");
  const saved = await page.evaluate(() => fetch("/api/state").then((r) => r.json()).then((st) => st.settings));
  expect(saved.game_auto_reply).toBe(true);
  expect(saved.auto_play_reply).toBe(false);
});

test("lichess: your games count per chapter and line, sort by most played, and show where book ended", async ({ app: page }) => {
  // Before a username is set, the Lichess view of Stats says where to add it
  await page.click("#nav-stats");
  await page.click('.scope-btn[data-stats-scope="openings"]');
  await expect(page.locator("#stats-lichess")).toBeHidden(); // its own view, not under Openings
  await page.click('.scope-btn[data-stats-scope="lichess"]');
  await page.waitForFunction(() => window.app.statsData?.scope === "lichess");
  await expect(page.locator("#stats-lichess")).toBeVisible();
  await expect(page.locator("#stats-ribbon")).toBeHidden();
  await expect(page.locator("#stats-kpi-grid")).toBeHidden();
  await expect(page.locator("#stats-lc-chapters")).toContainText("Add your Lichess username");
  await expect(page.locator("#stats-lc-side")).toBeHidden();

  // The account "tester" has 6 games (served by the fixture's fake Lichess)
  await page.locator("#stats-lc-chapters [data-lc-settings]").click();
  await expect(page.locator("#set-lichess-user")).toBeVisible();
  await expect(page.locator("#set-lichess-months")).toHaveValue("12");
  await expect(page.locator('[data-lichess-speed="bullet"]')).not.toBeChecked();
  await expect(page.locator('[data-lichess-speed="blitz"]')).toBeChecked();
  await page.fill("#set-lichess-user", "not a name");
  await page.click("#btn-save-settings");
  await expect(page.locator("#settings-modal")).toBeVisible(); // refused: spaces aren't allowed
  await page.fill("#set-lichess-user", "tester");
  await page.click("#btn-save-settings");
  await expect(page.locator("#settings-modal")).toBeHidden();

  // Stats: 4 games reached the Ruy Lopez chapter (3.Bc4 and 1...c5 left book before it). You left
  // book once (3.Bc4), an opponent once (1...c5)
  await expect(page.locator("#stats-meta-summary")).toContainText("tester · 6 games", { timeout: 10_000 });
  const kpi = (label) => page.locator("#stats-kpi-grid .kpi-card", {
    has: page.locator(".kpi-label", { hasText: new RegExp(`^${label}$`) }),
  }).locator(".kpi-value");
  await expect(kpi("Games")).toHaveText("6");
  // One table: the games of each opening, who left book first, and how well you recall its lines
  await expect(page.locator("#insights")).toBeEmpty();
  await expect(page.locator(".stats-table-lichess thead")).toContainText("You left");
  await expect(page.locator("#stats-lc-chapters")).toContainText("Ruy Lopez");
  await expect(kpi("Score")).toHaveText("100%");
  await expect(kpi("You left book")).toHaveText("1");
  await expect(kpi("They left book")).toHaveText("1");
  await expect(kpi("Book moves, new lines")).toHaveText(/^\d+%$/);
  await page.evaluate(() => {
    const row = (ok, n) => ({ ok, n, late_ok: 1, late_n: 2 });
    window.app.statsData.lichess.analysis.book_moves.all = {
      now: { studied: row(49, 50), new: row(8, 10) }, before: { studied: row(9, 10), new: { n: 0, ok: 0 } },
    };
    window.app._renderLichessStats();
  });
  const cards = page.locator("#stats-kpi-grid .kpi-card");
  await expect(cards).toHaveCount(6);
  await expect(cards.nth(2)).toContainText("98%");
  await expect(cards.nth(2)).toContainText("last 30 days · was 90%");
  await expect(cards.nth(2)).toHaveAttribute("title", /49 of 50 moves \(from move 4 on, 1 of 2\)/);
  await expect(cards.nth(3).locator(".kpi-sub")).toHaveText("last 30 days");
  // Games by Opening: every game was as White, so only that side's heading; the Ruy Lopez chapter,
  // then the 2 games that left book before any opening
  const rows = page.locator("#stats-lc-chapters tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("As White6 games · 100%");
  await expect(rows.nth(1).locator("td").nth(0)).toHaveText("W1 Ruy Lopez");
  await expect(rows.nth(1).locator("td").nth(1)).toHaveText("4");
  await expect(rows.nth(1).locator("td").nth(3)).toHaveText("100%");
  await expect(rows.nth(2).locator("td").nth(0)).toHaveText("Left book before any opening");
  await expect(rows.nth(2).locator("td").nth(1)).toHaveText("2");

  // As Black: no games, and the figures follow
  await page.click('[data-lc-side="Black"]');
  await expect(page.locator("#stats-lc-chapters")).toContainText("No games as Black in this period.");
  await expect(kpi("Games")).toHaveText("0");
  await expect(page.locator("#stats-lc-recent")).toContainText("No games as Black in this period.");
  await page.click('[data-lc-side="all"]');
  await expect(page.locator("#stats-lc-recent tr.lc-recent-row")).toHaveCount(6);

  // Quick filter pills narrow Recent Games cleanly
  await page.click('[data-lc-filter="you"]');
  await expect(page.locator("#stats-lc-recent tr.lc-recent-row")).toHaveCount(1);
  await expect(page.locator("#stats-lc-recent")).toContainText("3.Bc4");
  await expect(page.locator("#stats-lc-recent")).toContainText("book: 3.Bb5");

  await page.click('[data-lc-filter="opp"]');
  await expect(page.locator("#stats-lc-recent tr.lc-recent-row")).toHaveCount(1);
  await expect(page.locator("#stats-lc-recent")).toContainText("1...c5");
  await expect(page.locator("#stats-lc-recent")).toContainText("Not in book");

  await page.click('[data-lc-filter="offbook"]');
  await expect(page.locator("#stats-lc-recent tr.lc-recent-row")).toHaveCount(2);

  // Drill icon appears on all in-book games (including played-out lines) and "you left" games
  await page.click('[data-lc-filter="all"]');
  await expect(page.locator("#stats-lc-recent .lc-drill-btn")).toHaveCount(5);

  await page.click('[data-lc-filter="rapid"]');
  await expect(page.locator("#stats-lc-recent")).toContainText("No rapid games in this period.");
  await page.click('[data-lc-filter="classical"]');
  await expect(page.locator("#stats-lc-recent")).toContainText("No classical games in this period.");
  await page.click('[data-lc-filter="all"]');

  // The plus puts a game among your Online games, once; Undo takes it out, the tick opens it
  const saveBtn = page.locator('#stats-lc-recent tr[data-lc-recent]').first().locator("[data-save]");
  await saveBtn.click();
  await expect(page.locator(".toast.good")).toContainText("Your game against Opponent was added to your Online games database.");
  await expect(saveBtn).toHaveClass(/is-saved/);
  expect(await page.evaluate(() => window.app.state.my_games.map((d) => [d.display_name, d.game_count]))).toEqual([["Online", 1]]);
  await page.locator(".toast.good button").click();
  await expect(saveBtn).not.toHaveClass(/is-saved/);
  expect(await page.evaluate(() => window.app.state.my_games.map((d) => d.game_count))).toEqual([0]);
  await saveBtn.click();
  await expect(saveBtn).toHaveClass(/is-saved/);
  await saveBtn.click();
  await expect(page.locator("#page-viewer")).toBeVisible();
  await expect(page.locator("#page-viewer")).toContainText("tester");
  await page.click("#nav-stats");
  await expect(page.locator("#stats-lc-recent .lc-save-btn.is-saved")).toHaveCount(1);

  // Clicking a row opens the game on Lichess at the divergence move; clicking Drill jumps to Openings
  await page.click('[data-lc-filter="you"]');
  const opened = [];
  await page.route("**/api/open-url", async (route) => {
    opened.push(route.request().postDataJSON().url);
    await route.fulfill({ json: { ok: true } });
  });
  await page.locator("#stats-lc-recent tr.lc-recent-row").click();
  expect(opened).toEqual(["https://lichess.org/italian1#4"]);
  await expect(page.locator("#page-stats")).toBeVisible();
  await page.locator("#stats-lc-recent .lc-drill-btn").click();
  await page.waitForFunction(() => window.app.isOpeningMode() && window.app.currentRow?.id?.startsWith("rep:"));

  // The exact missed decision opens ungraded at that ply, with the queue visible.
  await page.waitForFunction(()=>window.app.currentNode?.ply===4 && window.app.study?.replay);
  await expect(page.locator(".queue-card")).toBeVisible();
  // It says so in a chip beside the title, not as loose text among the buttons
  await expect(page.locator("#study-chips .study-chip.is-ungraded")).toHaveText("Ungraded");
  await expect(page.locator("#study-chips .study-chip.is-ungraded")).toHaveAttribute("title", /doesn't change/);
  await expect(page.locator("#review-tools")).not.toContainText("Ungraded");
  // A full review gets a Full line chip explaining why it starts at move 1
  await page.evaluate(() => { window.app.study.full = true; window.app.study.replay = false; window.app._recallControls(); });
  await expect(page.locator("#study-chips .study-chip.is-full")).toHaveText("Full line");
  await expect(page.locator("#study-chips .study-chip.is-full")).toHaveAttribute("title", /Full reviews/);
  await expect(page.locator("#study-chips .study-chip.is-ungraded")).toHaveCount(0);
  await page.evaluate(() => { window.app.study.full = false; window.app.study.replay = true; window.app._recallControls(); });

  // In-book games also open ungraded via the drill button
  await page.locator("#review-tools button", { hasText: "Back to Stats" }).click();
  await page.click('[data-lc-filter="all"]');
  await page.locator('#stats-lc-recent .lc-drill-btn[data-fen=""]').first().click();
  await page.waitForFunction(() => window.app.isOpeningMode() && window.app.study?.replay);
  await expect(page.locator(".queue-card")).toBeVisible();

  // Openings: Most played puts the main line (3 games) first; the grid shows the chapter's games
  await page.selectOption("#filter-order", "played");
  await expect(page.locator("#queue-body tr").first().locator(".col-ref")).toHaveText("main 3 games");
  await expect(page.locator("#queue-body tr").first().locator(".col-ref"))
    .toHaveAttribute("title", /Reached in 3 of your Lichess games/);
  await expect(page.locator("#queue-body tr").nth(1).locator(".col-ref"))
    .toHaveAttribute("title", /Reached in 1 of your Lichess games/);
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  await expect(page.locator("#queue-grid .qg-ch-games")).toHaveText("4 games");
  const mainId = await page.evaluate(() => window.app.state.openings.find((r) => r.ref === "main").id);
  await expect(page.locator(`#queue-grid .qg-tile[data-id="${mainId}"]`))
    .toHaveAttribute("title", /Reached in 3 of your Lichess games/);

  // Review: among due lines, one your Lichess games left the repertoire on comes before a line
  // you're more likely to have forgotten, and the tooltip says so
  await page.selectOption("#filter-order", "review");
  await expect(page.locator("#filter-order")).toHaveAttribute("title", /Lichess games left the repertoire/);
  const firstIsPriority = await page.evaluate(() => {
    const a = window.app;
    const [forgotten, played] = a.state.openings;
    for (const r of [forgotten, played]) Object.assign(r, { state: "due", status: "", retired: false });
    forgotten.retrievability = 0.2;
    played.retrievability = 0.9;
    a.state.training = { ...a.state.training, inbox: [{ source: played.id, decision: "", weight: 1, count: 2, exposure: 2 }] };
    const ids = a._computeFilteredQueue().map((r) => r.id);
    return ids.indexOf(played.id) < ids.indexOf(forgotten.id);
  });
  expect(firstIsPriority).toBe(true);

  // Exercises have no Most played order, and their Review order doesn't mention Lichess
  await page.click("#nav-drills");
  await expect(page.locator("#order-played")).toHaveCount(0);
  await expect(page.locator("#filter-order")).not.toHaveAttribute("title", /Lichess/);

  // A saved order that has since been merged away opens as its replacement
  expect(await page.evaluate(() => {
    const a = window.app;
    const out = ["lapses", "smart", "newest_added"].map((v) => {
      a.state.settings.filter_order = v;
      a._restoreModeFiltersFromSettings();
      return document.getElementById("filter-order").value;
    });
    a.state.settings.filter_order = "review";
    a._restoreModeFiltersFromSettings();
    return out;
  })).toEqual(["hardest", "review", "review"]);
});

test("lichess: chapters of one opening fold into a family row for each side", async ({ app: page }) => {
  // (and a family also counts the games that left book before any one of its chapters)
  await page.click("#nav-stats");
  await page.click('.scope-btn[data-stats-scope="lichess"]');
  await page.waitForFunction(() => window.app.statsData?.scope === "lichess");
  await page.evaluate(() => {
    const app = window.app;
    app.state.lichess = { ...app.state.lichess, enabled: true, state: "idle", username: "tester" };
    const ch = (side, chapter, games, w, last) => ({
      db_name: `${side}_Repertoire`, chapter, side, games, w, d: 0, l: games - w, avg_your_moves: 5, score: Math.round((100 * w) / games), last,
    });
    const tot = (games, w) => ({
      games, covered: games, w, d: 0, l: games - w, score: Math.round((100 * w) / games), avg_your_moves: 5,
      you: 0, opp: 0, end: games, short: 0,
      no_chapter: { games: 0, w: 0, d: 0, l: 0, score: null, avg_your_moves: null, last: 0 },
    });
    app.statsData = {
      scope: "lichess",
      lichess: {
        analysis: {
          games: 10, covered: 10, you: [], opp: [], lines: {},
          totals: { all: tot(11, 7), White: tot(7, 4), Black: tot(4, 3) },
          chapters: [
            ch("White", "E1 Ruy Lopez - Main Line", 3, 2, 3e12), ch("White", "E4 Ruy Lopez - Berlin", 2, 1, 2e12),
            ch("White", "S1 Sicilian - 2...Nc6 3.d4", 2, 1, 1e12), ch("Black", "E1 Ruy Lopez - Neo-Arkhangelsk", 3, 2, 1e12),
          ],
          families: [{ family: "Ruy Lopez", side: "Black", games: 1, w: 1, d: 0, l: 0, avg_your_moves: 4, score: 100, last: 2e12 }],
        },
      },
    };
    app.renderStats();
  });
  const rows = page.locator("#stats-lc-chapters tr");
  // As White: Ruy Lopez (2 chapters, 5 games) folded, then the Sicilian chapter; As Black: the
  // Ruy Lopez with its one chapter and a game that left book before it
  await expect(rows.locator("td:first-child")).toHaveText([
    "As White7 games · 57%", "Ruy Lopez2 ch", "S1 Sicilian - 2...Nc6 3.d4",
    "As Black4 games · 75%", "Ruy Lopez1 ch",
  ]);
  const ruy = page.locator("#stats-lc-chapters .lc-fam-row").first();
  await expect(ruy.locator("td").nth(1)).toHaveText("5");
  await expect(ruy.locator("td").nth(3)).toHaveText("60%");
  await ruy.click();
  await expect(rows.nth(2)).toContainText("E1 Ruy Lopez - Main Line");
  await expect(rows.nth(3)).toContainText("E4 Ruy Lopez - Berlin");
  await expect(rows.nth(2)).toHaveClass(/in-fam/);

  // As Black only: the family adds up its chapter and the game before it
  await page.click('[data-lc-side="Black"]');
  await expect(rows.locator("td:first-child")).toHaveText(["Ruy Lopez1 ch"]);
  await expect(rows.first().locator("td").nth(1)).toHaveText("4");
  await expect(rows.first().locator("td").nth(3)).toHaveText("75%");
  await expect(page.locator("#stats-kpi-grid .kpi-card").first().locator(".kpi-value")).toHaveText("4");
  await rows.first().click();
  await expect(rows.locator("td:first-child")).toHaveText(["Ruy Lopez1 ch", "E1 Ruy Lopez - Neo-Arkhangelsk", "Before a chapter"]);
  await expect(rows.nth(2).locator("td").nth(1)).toHaveText("1");

  // "Before a chapter" opens the opening's lines on the Openings page
  await rows.nth(2).click();
  await expect(page.locator("#filter-db")).toHaveValue("Black");
});

test("daily limit box: an empty box keeps the saved limit, and a huge number stops at 200", async ({ app: page }) => {
  await page.click("#btn-session-cap");
  const box = page.locator("#input-new-cap");
  await expect(box).toBeVisible();
  await expect(box).toHaveValue("2");
  const saved = () => page.evaluate(() => window.app.state.settings.new_per_day);

  await box.fill("");
  await box.blur();
  await expect(box).toHaveValue("2"); // Not a limit of 0
  expect(await saved()).toBe(2);

  await box.fill("99999");
  await box.blur();
  await expect(box).toHaveValue("200");
  await expect.poll(saved).toBe(200);
});

test("settings: the dialog takes the keyboard focus, keeps Tab inside, and gives the focus back", async ({ app: page }) => {
  await page.locator("#btn-open-settings").focus();
  await page.keyboard.press("Enter");
  const inDialog = () => page.evaluate(() => !!document.activeElement.closest("#settings-modal .modal-card"));
  await expect.poll(inDialog).toBe(true);

  await page.keyboard.press("Shift+Tab"); // From the first control: wraps to the last one, not to the page behind
  expect(await inDialog()).toBe(true);
  await page.keyboard.press("Tab");
  expect(await inDialog()).toBe(true);

  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-modal")).toBeHidden();
  await expect(page.locator("#btn-open-settings")).toBeFocused();
});

test("a failed load says so and lets you retry the same row", async ({ app: page }) => {
  const second = page.locator(".queue-table tbody tr").nth(1);
  // Fail the request inside the page: a request the browser itself drops would log a console error
  await page.evaluate(() => {
    window.__realFetch = window.fetch;
    window.fetch = (url, ...rest) => (String(url).includes("/api/exercise/")
      ? Promise.reject(new Error("offline"))
      : window.__realFetch(url, ...rest));
  });
  await second.click();
  await expect(page.locator(".toast.bad")).toContainText("Click it again to retry");
  await page.locator(".toast.bad").click(); // A click dismisses a toast
  await expect(page.locator(".toast.bad")).toHaveCount(0);

  await page.evaluate(() => { window.fetch = window.__realFetch; });
  await second.click();
  await expect.poll(() => page.evaluate(() => window.app.drillState)).toBe("awaiting_first");
});

test("games: switching tabs mid-game pauses and resumes, and live scoresheet stays unfolded", async ({ app: page }) => {
  // Fold Solution & Variations on Drills first
  await solveCurrent(page);
  await page.keyboard.press("v");
  await expect(page.locator("#variation-card")).toHaveClass(/is-collapsed/);

  // Start a master game: live scoresheet opens unfolded despite Drills' collapsed preference
  await openGames(page);
  await page.click("#btn-game-start");
  await expect(page.locator("#variation-card")).toBeVisible();
  await expect(page.locator("#variation-card")).not.toHaveClass(/is-collapsed/);

  // Play move 1, then switch away to Openings: paused dot appears on Games nav
  const firstMove = await page.evaluate(() => getMainlineChild(window.app.game.live).uci);
  await clickMove(page, firstMove);
  await expect.poll(() => page.evaluate(() => window.app.game.results.length)).toBe(1);
  await openOpenings(page);
  await expect(page.locator("#badge-games-paused")).toBeVisible();

  // Returning to Games resumes the exact in-progress game and hides the paused dot
  await page.click("#nav-games");
  await expect(page.locator("#badge-games-paused")).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.app.drillState)).toBe("guessing");
  expect(await page.evaluate(() => window.app.game.results.length)).toBe(1);
});

test("games: a game under way is still there after a look at another page", async ({ app: page }) => {
  await openGames(page);
  await page.click("#btn-game-start");
  await clickMove(page, await page.evaluate(() => getMainlineChild(window.app.game.live).uci));
  await expect.poll(() => page.evaluate(() => window.app.game.results.length)).toBe(1);
  for (const other of ["stats", "databases", "explorer"]) {
    await page.click(`#nav-${other}`);
    await expect(page.locator("#page-drills")).not.toHaveClass(/active/);
    await page.click("#nav-games");
    await expect(page.locator("#page-drills")).toHaveClass(/active/);
    expect(await page.evaluate(() => [window.app.drillState, window.app.game?.results.length])).toEqual(["guessing", 1]);
  }
  // From the game itself, its button still leads back to the list
  await page.click("#nav-games");
  await expect(page.locator("#page-drills.browsing")).toBeVisible();
});

test("copying: works on a device without the clipboard, and says so when it can't", async ({ app: page }) => {
  // As over plain http, from another device
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    document.addEventListener("copy", () => { window.copied = document.activeElement.value; });
  });
  const menu = async (act) => {
    await page.locator("#queue-body tr[data-id]").first().click({ button: "right" });
    await page.click(`#context-menu [data-act="${act}"]`);
  };
  await menu("copy_fen");
  await expect(page.locator(".toast", { hasText: "Copied starting FEN" })).toBeVisible();
  expect(await page.evaluate(() => window.copied)).toMatch(/ [wb] /);
  await menu("copy_pgn");
  await expect(page.locator(".toast", { hasText: "Copied PGN" })).toBeVisible();
  expect(await page.evaluate(() => window.copied)).toContain("[Event ");

  await page.evaluate(() => { document.execCommand = () => false; });
  await menu("copy_fen");
  await expect(page.locator(".toast", { hasText: "doesn't let the app copy" })).toBeVisible();
  await page.evaluate(() => { window.apiGet = () => Promise.reject(new Error("no connection")); });
  await menu("copy_pgn");
  await expect(page.locator(".toast", { hasText: "Could not open that" })).toBeVisible();
});

test("drills: resetting the card on the board starts it again, and your answer counts", async ({ app: page }) => {
  await solveCurrent(page);
  const id = await currentId(page);
  await expect.poll(() => page.evaluate((i) => window.app.state.exercises.find((e) => e.id === i).attempts, id)).toBe(1);
  await page.evaluate((i) => window.app.loadExercise(window.app.state.exercises.find((e) => e.id === i)), id);
  await page.waitForFunction(() => window.app.study?.version);
  page.once("dialog", (d) => d.accept());
  await page.locator(`#queue-body tr[data-id="${id}"]`).click({ button: "right" });
  await page.click('#context-menu [data-act="reset"]');
  await expect(page.locator(".toast", { hasText: "Progress reset" })).toBeVisible();
  await page.waitForFunction(() => window.app.study?.version === "", null, { timeout: 5000 });
  await solveCurrent(page);
  await expect.poll(() => page.evaluate(async (i) => (await window.apiGet("/api/state")).exercises.find((e) => e.id === i).attempts, id)).toBe(1);
  await expect(page.locator(".toast", { hasText: "changed in another" })).toHaveCount(0);
});

test("library: rename a master game collection and see Lichess section", async ({ app: page }) => {
  await page.click("#nav-databases");
  await expect(page.locator("#library")).toContainText("Lichess games");
  await libraryMenu(page, "Master_Games", "Rename…");
  await page.fill(".lib-dialog [name=title]", "Annotated Classics");
  await page.keyboard.press("Enter");
  await expect(page.locator("#library")).toContainText("Annotated Classics");
});

test("library: add a book from a PGN, open it, add games, go back a version, delete it and bring it back", async ({ app: page }) => {
  const pgn = (fens) => fens.map((f, i) => `[Event "Mates"]\n[Site "${i + 1}"]\n[SetUp "1"]\n[FEN "${f}"]\n\n1. Qh8# *\n`).join("\n");
  const file = (name, text) => ({ name, mimeType: "application/x-chess-pgn", buffer: Buffer.from(text) });
  const one = pgn(["k7/8/1K6/8/8/8/8/7Q w - - 0 1"]);
  await page.click("#nav-databases");
  await page.click("#btn-lib-add");
  const dialog = page.locator(".lib-dialog");
  const add = dialog.locator("[type=submit]");
  await add.click();
  await expect(dialog.locator(".lib-error")).toHaveText("Choose what it is first");
  await dialog.locator("label", { hasText: "Exercise books" }).click();
  await dialog.locator("[type=file]").setInputFiles(file("my_mates.pgn", "nothing here"));
  await expect(dialog.locator("[name=title]")).toHaveValue("my mates");
  await add.click();
  await expect(dialog.locator(".lib-error")).toContainText("no");
  await dialog.locator("[type=file]").setInputFiles(file("my_mates.pgn", one));
  await dialog.locator("[name=title]").fill("Mates in one");
  await add.click();
  await expect(dialog).toHaveCount(0);
  const row = page.locator("tr[data-book]", { hasText: "Mates in one" });
  await expect(row).toContainText("0/1");

  // Its row opens it to be changed, and its menu has it on the Drills page
  await row.locator(".lib-name").click();
  await expect(page.locator("#bk-name")).toHaveText("Mates in one");
  await page.click("#bk-back");
  await libraryMenu(page, "Mates_in_one", "Drill");
  await expect(page.locator("#filter-db")).toHaveValue("Mates in one");
  expect(await page.evaluate(() => window.app.filtered.map((e) => e.db_label))).toEqual(["Mates in one"]);

  // More games go in at the end, and the version from before them can be put back
  await page.click("#nav-databases");
  page.on("dialog", (d) => d.accept());
  const chooser = page.waitForEvent("filechooser");
  await libraryMenu(page, "Mates_in_one", "Add games from a PGN…");
  await (await chooser).setFiles(file("more.pgn", pgn(["7k/8/6K1/8/8/8/8/Q7 w - - 0 1"]).replace("Qh8#", "Qa8#")));
  await expect(row).toContainText("0/2");
  await libraryMenu(page, "Mates_in_one", "History…");
  await expect(dialog.locator(".lib-versions li")).toHaveCount(1);
  await dialog.locator("[data-version]").click();
  await expect(dialog).toHaveCount(0);
  await expect(row).toContainText("0/1");

  await libraryMenu(page, "Mates_in_one", "Delete");
  await expect(row).toHaveCount(0);
  await expect(page.locator(".lib-deleted")).toContainText("Mates in one");
  await page.click("[data-undelete]");
  await expect(row).toContainText("0/1");
});

test("library: a repertoire can be switched off and on again", async ({ app: page }) => {
  await page.click("#nav-databases");
  const row = page.locator('tr[data-kind="repertoire"]');
  const lines = await page.evaluate(() => window.app.state.openings.length);
  expect(lines).toBeGreaterThan(0);
  await row.locator(".switch").click();
  await expect(row).toHaveClass("is-off");
  expect(await page.evaluate(() => window.app.state.openings.length)).toBe(0);
  await expect(page.locator("#page-databases")).toBeVisible();
  await row.locator(".switch").click();
  await expect(row).not.toHaveClass("is-off");
  expect(await page.evaluate(() => window.app.state.openings.length)).toBe(lines);
});

test("devices: keep running, start with Windows and your other devices, on this PC", async ({ app: page }) => {
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="devices"]');
  await expect(page.locator("#settings-devices")).toBeVisible();
  // In a plain browser there's no tray icon, so these stay off
  await expect(page.locator("#set-run-bg")).toBeDisabled();
  await expect(page.locator("#set-autostart")).toBeDisabled();
  await expect(page.locator("#set-remote")).not.toBeChecked();
  await expect(page.locator("#set-remote-port")).toHaveValue("8765");
  await expect(page.locator("#set-remote-port")).toBeDisabled();
  await expect(page.locator("#remote-hint")).toContainText("Tailscale address only");
  await page.click('[data-settings-tab="engine"]');
  await expect(page.locator("#btn-browse-engine")).toBeVisible();
  await page.click('[data-settings-tab="devices"]');

  await page.check("#set-remote");
  await expect(page.locator("#remote-hint")).toHaveText("Save to start.");
  await page.fill("#set-remote-port", "9123");
  // The fixture's Tailscale isn't connected: saving says the app waits for it
  await page.click("#btn-save-settings");
  await expect(page.locator(".toast.bad")).toContainText("Tailscale isn't connected. Waiting for Tailscale");
  const cfg = await page.evaluate(() => window.app.state.settings);
  expect([cfg.remote_access, cfg.remote_port]).toEqual([true, 9123]);

  // Once Tailscale connects, Settings shows the address to open on the laptop
  const on = {
    remote: { state: "on", enabled: true, port: 9123, error: "",
      url: "http://home-pc.tail1234.ts.net:9123/", ip_url: "http://100.101.1.2:9123/" },
    tray_available: false, autostart_available: false,
  };
  await page.route("**/api/desktop/status", (route) => route.fulfill({ json: on }));
  await page.evaluate((d) => { window.app.state.desktop = d; }, on);
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="devices"]');
  await expect(page.locator("#remote-url")).toHaveText("http://home-pc.tail1234.ts.net:9123/");
  await expect(page.locator("#remote-url")).toHaveAttribute("title", "Or by its address: http://100.101.1.2:9123/");
  await expect(page.locator("#remote-hint")).toContainText("Open this address in a browser on your laptop");
});

test("devices: your data on more than one PC, through a folder", async ({ app: page }) => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), "firzan-shared-"));
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="devices"]');
  const folder = page.locator("#set-sharing-folder"), button = page.locator("#btn-sharing");
  await folder.fill("somewhere");
  await button.click();
  await expect(page.locator(".toast.bad")).toContainText("Choose a folder outside the app's own folder");
  await folder.fill(shared);
  await button.click();
  await expect(button).toHaveText("Stop sharing");
  await expect(folder).toBeDisabled();
  await expect(page.locator("#sharing-status")).toContainText("saved just now");
  await expect(page.locator("#sharing-status")).toContainText("No other PC yet");
  await page.click("#settings-modal .modal-head button");   // turning it on isn't an unsaved edit
  await expect(page.locator("#settings-modal")).toBeHidden();
  await expect(page.locator("#sharing-bar")).toBeHidden();

  // Books changed on two PCs: the app asks, on every page
  await page.route("**/api/sharing/choose", (route) => route.fulfill({ json: { error: route.request().postData() } }));
  await page.evaluate(() => {
    window.app.state.desktop.sharing.conflict = { id: "abc", name: "TRAVEL", mine: 1, theirs: 2,
      books: [{ name: "Tactics", only: "" }, { name: "Endings", only: "theirs" }] };
    window.app._renderSharingBar();
  });
  const bar = page.locator("#sharing-bar");
  await expect(bar).toContainText("Different: Tactics, Endings (only on TRAVEL).");
  page.once("dialog", (d) => d.accept());
  await bar.getByRole("button", { name: "TRAVEL’s books" }).click();
  await expect(page.locator(".toast.bad").last()).toContainText('{"id":"abc","keep":"theirs"}');

  page.once("dialog", (d) => d.accept());
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="devices"]');
  await button.click();
  await expect(button).toHaveText("Turn on");
  await expect(folder).toBeEnabled();
  fs.rmSync(shared, { recursive: true, force: true });
});

test("the app is behind GitHub, or ahead of it: a strip says what to do until you close it", async ({ app: page }) => {
  const bar = page.locator("#update-bar");
  const found = (updates) => page.evaluate((u) => {
    window.app.state.desktop.updates = u;
    window.app._renderUpdateBar();
  }, updates && { behind: 0, ahead: 0, uncommitted: false, launcher: false, packages: false, ...updates });
  await expect(bar).toBeHidden();
  await found({ ahead: 1 });
  await expect(bar.locator("p")).toHaveText("1 commit on this PC isn’t on GitHub yet. Push it before you go on with the app on another PC.");
  await found({ behind: 1 });
  await expect(bar.locator("p")).toHaveText("1 update on GitHub. Pull it, then restart the app.");
  await found({ behind: 3, ahead: 2, uncommitted: true, launcher: true, packages: true });
  await expect(bar.locator("p")).toHaveText("3 updates on GitHub. Pull them, run pip install -r requirements.txt, " +
    "run Build Launcher.ps1, then restart the app. This PC also has 2 commits that aren’t on GitHub, " +
    "so the two will need merging. You have uncommitted changes here.");
  await bar.getByRole("button", { name: "Close" }).click();
  await expect(bar).toBeHidden();
  await found({ behind: 3 });   // the page takes in the state again and again
  await expect(bar).toBeHidden();
});

test("the app is still asking GitHub when the page opens: what it finds shows within seconds", async ({ app: page }) => {
  await page.route("**/api/revision", (route) => route.fulfill({ json: { revision: -1, study_day: "", loading: false } }));
  await page.route("**/api/state", async (route) => {
    const state = await (await route.fetch()).json();
    state.desktop.updates = { behind: 1, ahead: 0, uncommitted: false, launcher: false, packages: false };
    await route.fulfill({ json: state });
  });
  await page.evaluate(() => {
    window.app.state.desktop.updates = { looking: true };
    window.app._renderUpdateBar();
  });
  await expect(page.locator("#update-bar")).toBeHidden();
  await expect(page.locator("#update-bar")).toContainText("1 update on GitHub.", { timeout: 8000 }); // not 20 s
});

test("settings: saving sends only what you changed, and an open form takes in what changed elsewhere", async ({ app: page }) => {
  const elsewhere = (values) => page.evaluate((v) => apiPost("/api/settings", v).then(() => window.app._checkForChanges()), values);
  const saved = () => page.evaluate(() => window.apiGet("/api/state").then((s) => s.settings));
  await page.click("#btn-open-settings");
  await page.fill("#set-new-cap", "9");
  // Meanwhile another PC's settings come in: what you're editing stays, and so does what came in
  await elsewhere({ opening_new_per_day: 3, game_auto_reply: true, lichess_months: 6, training: { adaptive: true } });
  await expect(page.locator("#set-new-cap")).toHaveValue("9");
  await page.click("#btn-save-settings");
  await expect(page.locator(".toast.good").last()).toContainText("Settings saved");
  let now = await saved();
  expect([now.new_per_day, now.opening_new_per_day, now.game_auto_reply, now.lichess_months, now.training.adaptive])
    .toEqual([9, 3, true, 6, true]);
  // Nothing edited yet: the form shows them right away
  await page.click("#btn-open-settings");
  await elsewhere({ opening_new_per_day: 4, new_per_day: 8 });
  await expect(page.locator("#set-opening-new-cap")).toHaveValue("4");
  await page.click("#btn-save-settings");
  await expect(page.locator("#settings-modal")).toBeHidden();
  now = await saved();
  expect([now.new_per_day, now.opening_new_per_day]).toEqual([8, 4]);

  await page.evaluate(() => {
    Object.assign(window.app.state.desktop.sharing, { taken: { name: "TRAVEL", at: Date.now() / 1000, restored: ["library", "training"] } });
    window.app._renderSharingBar();
  });
  await expect(page.locator(".toast.good").last())
    .toContainText("Your books and reviews had gone missing on this PC. They were restored from TRAVEL.");
});

test("devices: on your laptop, what acts on the PC's desktop is hidden and links open there", async ({ app: page }) => {
  // The page as the PC serves it to another device (the server marks it remote)
  const url = page.url();
  await page.route(url, async (route) => {
    const resp = await route.fetch();
    const body = (await resp.text()).replace('name="scid-remote" content="0"', 'name="scid-remote" content="1"');
    await route.fulfill({ response: resp, body });
  });
  await page.reload();
  await page.waitForFunction(() => window.app?.state && !window.app._starting && window.app._browsing);
  expect(await page.evaluate("SCID_REMOTE")).toBe(true); // a page global

  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="devices"]');
  await page.click('[data-settings-tab="engine"]');
  await expect(page.locator("#btn-browse-engine")).toBeHidden();
  await page.click('[data-settings-tab="devices"]');
  for (const id of ["#set-run-bg", "#set-autostart", "#set-remote", "#set-remote-port"]) {
    await expect(page.locator(id)).toBeDisabled();
  }
  await expect(page.locator("#remote-hint")).toContainText("You're using Firzan from another device");
  await page.click("#btn-cancel-settings");
  await page.click("#nav-databases");
  await expect(page.locator("#btn-lib-folder")).toBeHidden();
  await expect(page.locator("#refdb-section [data-lib-add]")).toBeHidden();

  // A Lichess link opens in this browser, not through the PC
  let posted = false;
  await page.route("**/api/open-url", (route) => {
    posted = true;
    return route.fulfill({ json: { ok: true } });
  });
  // (for every page of the context: the popup too, so Lichess is never contacted)
  await page.context().route("https://lichess.org/**", (route) => route.fulfill({ body: "<title>Lichess</title>" }));
  const [popup] = await Promise.all([
    page.waitForEvent("popup"),
    page.evaluate('openLichessUrl("https://lichess.org/abc")'),
  ]);
  await popup.waitForLoadState();
  expect(popup.url()).toBe("https://lichess.org/abc");
  expect(posted).toBe(false);
});

test("another window: an item drilled there moves this window on, unless you've started it here", async ({ app: page }) => {
  // A second window on the same PC (or your laptop) drills the item this window shows
  const other = await page.context().newPage();
  await other.goto(page.url());
  const drillThere = async (id) => {
    await other.waitForFunction(() => window.app?.state && window.app.drillState !== "loading");
    await other.evaluate((rowId) => window.app.loadExercise(window.app.state.exercises.find((r) => r.id === rowId)), id);
    await other.waitForFunction(
      (rowId) => window.app.currentDetail?.id === rowId && window.app.drillState === "awaiting_first", id);
    await solveCurrent(other);
    await expect(other.locator("#feedback-box")).toHaveClass(/\bgood\b/);
  };
  const comeBack = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const attempts = (id) => page.evaluate((rowId) => window.app.state.exercises.find((r) => r.id === rowId).attempts, id);

  // Untouched here: coming back to this window goes on to the next item
  const first = await currentId(page);
  await drillThere(first);
  expect(await attempts(first)).toBe(0);
  await comeBack();
  await waitForNewDrill(page, first);
  expect(await attempts(first)).toBe(1);

  // Started here (a wrong move): the item stays on the board, the queue still catches up
  const second = await currentId(page);
  await clickMove(page, await wrongMove(page));
  await expect(page.locator("#feedback-box")).toHaveClass(/\bbad\b/);
  await drillThere(second);
  await comeBack();
  // Replaying before the ten-minute retry is ungraded, even in another window.
  await expect(other.locator("#feedback-box")).toContainText("Ungraded");
  expect(await attempts(second)).toBe(1);
  await other.evaluate(() => window.app._checkForChanges());
  expect(await other.evaluate(() => window.app.currentRow.attempts)).toBe(1);
  expect(await currentId(page)).toBe(second);
  await other.close();
});

test("review order lists started items above the new ones past today's limit, and Started hides new ones", async ({ app: page }) => {
  // The fixture: 4 exercises in book order, 2 new a day
  const ids = await page.evaluate(() => {
    const byBook = (a, b) => a.db_name.localeCompare(b.db_name) || a.order_index - b.order_index;
    return [...window.app.state.exercises].sort(byBook).map((e) => e.id);
  });
  const listed = () => page.locator("#queue-body tr[data-id]").evaluateAll((rows) => rows.map((r) => r.dataset.id));
  const learn = async () => {
    const id = await currentId(page);
    await solveCurrent(page);
    await page.click("#btn-next");
    return id;
  };
  expect(await listed()).toEqual(ids);
  expect(await learn()).toBe(ids[0]);
  await waitForNewDrill(page, ids[0]);

  // One more new one is allowed today, then the started one, then the new ones for another day
  expect(await listed()).toEqual([ids[1], ids[0], ids[2], ids[3]]);
  expect(await learn()).toBe(ids[1]);
  await expect(page.locator("#coach-title")).toHaveText("Daily new limit reached");
  const due = await page.evaluate((two) => two.map((id) => window.app.state.exercises.find((e) => e.id === id))
    .sort((a, b) => a.due - b.due).map((e) => e.id), ids.slice(0, 2));
  expect(await listed()).toEqual([...due, ids[2], ids[3]]);

  // Started leaves the new ones out, and says what's left rather than "all done for today"
  await page.selectOption("#filter-status", "started");
  expect(await listed()).toEqual(due);
  await expect(page.locator("#coach-title")).toHaveText("All due reviews done");
  await page.click("#btn-show-all-statuses");
  await expect(page.locator("#filter-status")).toHaveValue("all");

  // Raising the limit moves the newly allowed one back up, and starts it
  await page.click("#btn-session-cap");
  await page.fill("#input-new-cap", "3");
  await page.locator("#input-new-cap").dispatchEvent("change");
  await expect.poll(listed).toEqual([ids[2], ...due, ids[3]]);
  await expect.poll(() => currentId(page)).toBe(ids[2]);

  // With an item on the board, a new limit reorders the list and leaves the board alone
  await page.fill("#input-new-cap", "2");
  await page.locator("#input-new-cap").dispatchEvent("change");
  await expect.poll(listed).toEqual([...due, ids[2], ids[3]]);
  expect(await currentId(page)).toBe(ids[2]);
});

test("review order: new items stay in grid order and Next continues from the tile you finished", async ({ app: page }) => {
  // Raise daily new limit via the session pill popover so all 4 exercises can be drilled in sequence
  await page.click("#btn-session-cap");
  await page.fill("#input-new-cap", "10");
  await page.locator("#input-new-cap").dispatchEvent("change");
  await expect.poll(() => page.evaluate(() => window.app.state.settings.new_per_day)).toBe(10);
  await page.keyboard.press("Escape");

  // Marking the last item is_new (newly synced) keeps book order in Due for review, while
  // Newly added first still puts it at the top
  const ids = await page.evaluate(() => {
    const ex = window.app.state.exercises;
    ex[3].is_new = true;
    window.app.rebuildQueueAndSelect(true);
    return window.app.filtered.map((r) => r.id);
  });
  const bookIds = await page.evaluate(() =>
    [...window.app.state.exercises]
      .sort((a, b) => a.db_name.localeCompare(b.db_name) || a.order_index - b.order_index)
      .map((r) => r.id)
  );
  expect(ids).toEqual(bookIds);
  await page.selectOption("#filter-order", "review");

  // Pick tile 2 (index 1) in the grid: Next walks 2 -> 3 -> 4 -> wraps to 1
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  await page.click(`#queue-grid .qg-tile[data-id="${bookIds[1]}"]`);
  await page.waitForFunction((id) => window.app.currentDetail?.id === id && window.app.drillState === "awaiting_first", bookIds[1]);
  await solveCurrent(page);
  await page.click("#btn-next");
  await waitForNewDrill(page, bookIds[1]);
  expect(await currentId(page)).toBe(bookIds[2]);

  await solveCurrent(page);
  await page.click("#btn-next");
  await waitForNewDrill(page, bookIds[2]);
  expect(await currentId(page)).toBe(bookIds[3]);

  await solveCurrent(page);
  await page.click("#btn-next");
  await waitForNewDrill(page, bookIds[3]);
  expect(await currentId(page)).toBe(bookIds[0]);

  // Grid view + non-book Order (e.g. Most played on Lichess on Openings): Next walks the visual
  // grid tiles left-to-right inside each chapter instead of jumping across books/chapters
  await openOpenings(page);
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  await page.evaluate(() => {
    const ops = window.app.state.openings;
    // Give tile 2 more games than tile 1 so global "played" list order differs from grid order
    ops[0].played = 1;
    ops[1].played = 5;
    window.app.state.lichess = { ...window.app.state.lichess, enabled: true, chapters: [] };
    window.app._syncPlayedOrderOption();
  });
  await page.selectOption("#filter-order", "played");
  const visualIds = await page.locator("#queue-grid .qg-tile").evaluateAll((els) => els.map((el) => el.dataset.id));
  expect(visualIds.length).toBeGreaterThanOrEqual(2);
  // Global filtered list has tile 2 first, but Grid view starts on tile 1 and Next goes to tile 2
  expect(await page.evaluate(() => window.app.filtered[0].id)).toBe(visualIds[1]);
  expect(await currentId(page)).toBe(visualIds[0]);
  expect(await page.evaluate(() => window.app._neighbour(1)?.id)).toBe(visualIds[1]);
});

test("game mistakes: a window opened while Stockfish checks the blunders follows it live", async ({ app: page }) => {
  // There is no engine here, so the server's answers are changed to say a check is running
  let done = 3;
  const checking = (lichess) => {
    lichess.enabled = true;
    Object.assign(lichess.blunders, done < 10
      ? { enabled: true, state: "checking", done, total: 10 }
      : { enabled: true, state: "idle", done: 10, total: 10 });
    return lichess;
  };
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    checking(json.lichess);
    await route.fulfill({ response, json });
  });
  await page.route("**/api/lichess/status", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: checking(await response.json()) });
  });
  await page.reload();
  const note = page.locator("#queue-check-note");
  await expect(note).toHaveText("Checking which Lichess blunders make good cards… 3 / 10");
  done = 7;
  await expect(note).toContainText("7 / 10");

  // Openings has none of these cards; Stats → Lichess shows the same progress
  await page.click("#nav-openings");
  await expect(note).toBeHidden();
  await page.click("#nav-stats");
  await page.click('.scope-btn[data-stats-scope="lichess"]');
  await expect(page.locator("#stats-lc-blunders-bar")).toContainText("Checking which blunders make good cards… 7 / 10");
  await page.click("#nav-drills");
  await expect(note).toBeVisible();
  done = 10;
  await expect(note).toBeHidden();
});

test("game mistakes: a missed win and a punished blunder from Lichess games become drill cards", async ({ app: page }) => {
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="lichess"]');
  await expect(page.locator("#set-lichess-blunders")).toBeChecked();
  await expect(page.locator('[data-lichess-blunder-speed="rapid"]')).toBeChecked();
  await expect(page.locator('[data-lichess-blunder-speed="blitz"]')).not.toBeChecked();
  await page.fill("#set-lichess-user", "blunderer");
  await page.click("#btn-save-settings");
  await expect(page.locator("#settings-modal")).toBeHidden();

  await page.click("#nav-stats");
  await page.click('.scope-btn[data-stats-scope="lichess"]');
  await expect(page.locator("#stats-lc-blunders-bar")).toContainText("2 blunders (rapid / classical, out of book) · 2 drill cards", { timeout: 10_000 });
  await expect(page.locator("#stats-lc-blunders-bar")).toContainText("1 unanalyzed game");
  await expect(page.locator('#stats-lc-blunders-bar .lc-bp-ph-row[data-bp-phase="Opening"]')).toContainText("0/2");
  await expect(page.locator('#stats-lc-blunders-bar .lc-sit-chip[data-bp-sit="Equal / sharp"]')).toContainText("1");

  // Collapsing the Blunders by Phase pane persists on the server (doesn't reopen on state sync/reload)
  const collapseSave = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "POST");
  await page.click('#stats-lc-blunders-bar [data-acc-target="lc_blunders"]');
  const collapseResp = await (await collapseSave).json();
  expect(collapseResp.settings.stats_collapsed).toContain("lc_blunders");
  await expect(page.locator("#stats-lc-blunders-bar")).toHaveClass(/\bis-collapsed\b/);
  const expandSave = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "POST");
  await page.click('#stats-lc-blunders-bar [data-acc-target="lc_blunders"]');
  await expandSave;
  await expect(page.locator("#stats-lc-blunders-bar")).not.toHaveClass(/\bis-collapsed\b/);

  // Expand Opening sub-categories and click through to Drills filtered by phase + sub-category
  await page.click('#stats-lc-blunders-bar [data-bp-toggle="Opening"]');
  const subRow = page.locator('#stats-lc-blunders-bar .lc-bp-sub-row[data-bp-sub="Development and early tactics"]');
  await expect(subRow).toBeVisible();
  // The bars line up, whatever the numbers beside them, in the sub-categories too
  const lefts = await page.evaluate(() => {
    const a = window.app;
    const real = a.statsData.lichess.blunder_phases;
    const fake = structuredClone(real);
    const shown = fake[a.lcSide || "all"] || fake.all;
    shown.phases.forEach((p, i) => Object.assign(p, [{ count: 7, pct: 1 }, { count: 263, pct: 55 }, { count: 1119, pct: 100 }][i]));
    shown.phases[0].subs.forEach((s, i) => Object.assign(s, { count: 1 + 11 * i, pct: 100 }));
    a._renderLichessBlundersBar(a.state.lichess, fake);
    const found = [...document.querySelectorAll("#stats-lc-blunders-bar .lc-bp-track")].map((e) => Math.round(e.getBoundingClientRect().left * 10) / 10);
    a._renderLichessBlundersBar(a.state.lichess, real);
    return found;
  });
  expect(lefts.length).toBeGreaterThan(3);
  expect(Math.max(...lefts) - Math.min(...lefts)).toBeLessThan(0.5);
  // Every cell of a row looks the same behind its text, the empty ones too, and the row lights up under the mouse
  await expect(subRow.locator("td.is-dim").first()).toBeVisible();
  const cells = await page.locator(".stats-table-blunder-phase tbody td").evaluateAll((tds) =>
    [...new Set(tds.map((td) => `${getComputedStyle(td).backgroundColor} ${getComputedStyle(td).opacity}`))]);
  expect(cells).toEqual(["rgba(0, 0, 0, 0) 1"]);
  const behind = () => subRow.evaluate((tr) => getComputedStyle(tr).backgroundColor);
  await page.mouse.move(0, 0);
  const plain = await behind();
  await subRow.hover();
  await expect.poll(behind).not.toBe(plain);
  await subRow.click();
  await expect(page.locator("#filter-db")).toHaveValue("Game mistakes");
  await expect(page.locator("#filter-chapter")).toHaveValue("Opening");
  await expect(page.locator("#queue-search")).toHaveValue('"Development and early tactics"');
  await expect(page.locator("#queue-body tr")).toHaveCount(2);

  // Return to Stats -> Lichess and use the main Drill button (clears search)
  await page.click("#nav-stats");
  await page.click('.scope-btn[data-stats-scope="lichess"]');
  const drillBlunders = page.locator("[data-lc-drill-blunders]");
  await expect(drillBlunders).toHaveText("Drill 2 new");
  // With today's new cards done it offers the list, not the "limit reached" screen
  // (set on the server, as a refresh during the scan would undo a change made only on the page)
  const personalCap = (n) => page.evaluate(async (cap) => {
    const a = window.app;
    await apiPost("/api/settings", { training: { ...a.state.settings.training, personal: cap } });
    await a._refreshLichessCounts();
    await a.loadStats();
  }, n);
  const cap = await page.evaluate(() => window.app.state.settings.training.personal);
  await personalCap(0);
  await expect(drillBlunders).toHaveText("Browse cards");
  await drillBlunders.click();
  await expect(page.locator("#page-drills.browsing")).toBeVisible();
  await expect(page.locator("#filter-db")).toHaveValue("Game mistakes");
  await expect(page.locator("#queue-body tr")).toHaveCount(2);
  await page.click("#nav-stats");
  await page.click('.scope-btn[data-stats-scope="lichess"]');
  await personalCap(cap);
  await expect(drillBlunders).toHaveText("Drill 2 new");
  await drillBlunders.click();
  await expect(page.locator("#filter-db")).toHaveValue("Game mistakes");
  await expect(page.locator("#queue-search")).toHaveValue("");
  await page.waitForFunction(() => window.app.currentDetail?.blunder_uci === "h2h3" && window.app.drillState === "awaiting_first");
  await expect(page.locator("#coach-breadcrumb")).toContainText("Opening");
  await expect(page.locator("#coach-breadcrumb")).toContainText("Development and early tactics");
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  await expect(page.locator("#queue-grid .qg-tile").first()).toHaveText("1-1");
  await expect(page.locator("#queue-grid .qg-ch-name")).toHaveText("Opening");
  await expect(page.locator("#pre-prompt")).toContainText("You missed a win on move 5 of your rapid game vs Tactician");
  await expect(page.locator("#feedback-box")).toContainText("Find the winning move for White.");
  await page.click('.queue-view-btn[data-queue-view="list"]');

  // Repeating the blunder played in the game calls it out specifically
  await clickMove(page, "h2h3");
  await expect(page.locator("#feedback-box")).toContainText("That's the blunder you played in the game");

  // An alternative move checked by Stockfish never says "game move" (neither while checking nor when passing)
  await page.evaluate(() => { window.app.state.engine = { path: "/fake/stockfish" }; });
  let releaseGrade;
  const gradeWait = new Promise((r) => { releaseGrade = r; });
  let gradeCalls = 0;
  await page.route("**/api/game/grade", async (route) => {
    gradeCalls += 1;
    if (gradeCalls === 1) {
      await gradeWait;
      await route.fulfill({
        json: {
          available: true,
          verdict: "miss",
          loss: 120,
          move: { uci: "a2a3", san: "a3", cp: -40, mate: null },
          game: { uci: "f3e5", san: "Nxe5", cp: 80, mate: null },
          best: { uci: "f3e5", san: "Nxe5", cp: 80, mate: null },
        },
      });
    } else {
      await route.fulfill({
        json: {
          available: true,
          verdict: "equal",
          loss: 5,
          move: { uci: "d2d3", san: "d3", cp: 75, mate: null },
          game: { uci: "f3e5", san: "Nxe5", cp: 80, mate: null },
          best: { uci: "f3e5", san: "Nxe5", cp: 80, mate: null },
        },
      });
    }
  });
  await page.waitForFunction(() => window.app.board.interactive);
  await clickMove(page, "a2a3");
  await expect(page.locator("#feedback-box")).toContainText("Checking a3 with Stockfish");
  await expect(page.locator("#feedback-box")).not.toContainText("game move");
  releaseGrade();
  await expect(page.locator("#feedback-box")).toContainText("a3 isn't strong enough here.");
  await expect(page.locator("#feedback-box")).not.toContainText("game move");

  // A strong alternative passes and refers to "the top move", not "the game move"
  await page.waitForFunction(() => window.app.board.interactive);
  await clickMove(page, "d2d3");
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#feedback-box")).toContainText("d3 is as good as the top move, 5. Nxe5!");
  await expect(page.locator("#feedback-box")).toContainText("the top move Nxe5");
  await expect(page.locator("#feedback-box")).not.toContainText("game move");
  await expect(page.locator("#var-tree")).toContainText("h3??");
  await expect(page.locator("#var-tree")).toContainText("Nd5#");
  await expect(page.locator("#btn-open-lichess-game")).toBeVisible();
  await expect(page.locator("#btn-open-lichess")).toBeHidden();

  // Show answer on a blunder card says "Best move:", not "Book move:"
  await page.click("#btn-restart");
  await page.waitForFunction(() => window.app.drillState === "awaiting_first");
  await page.click("#btn-answer");
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#feedback-box")).toContainText("Best move: 5. Nxe5!");
  await expect(page.locator("#feedback-box")).not.toContainText("Book move");

  const opened = [];
  await page.route("**/api/open-url", async (route) => {
    opened.push(route.request().postDataJSON().url);
    await route.fulfill({ json: { ok: true } });
  });
  await page.click("#btn-open-lichess-game");
  expect(opened).toEqual(["https://lichess.org/legal001#9"]);

  // Context menu has only the game Lichess link (not a duplicate "Analyze on Lichess"),
  // and removing the blunder card permanently dismisses it
  page.once("dialog", (d) => d.accept());
  // (by its id: with the scan of the games still running, the list can be sorted again at any moment)
  await page.locator('#queue-body tr[data-id="blunder:legal001:9"] .row-menu-btn').click();
  await expect(page.locator('#context-menu [data-act="open_lichess_game"]')).toBeVisible();
  await expect(page.locator('#context-menu [data-act="open_lichess"]')).toHaveCount(0);
  await page.locator('#context-menu [data-act="remove"]').click();
  await expect.poll(() => page.evaluate(() =>
    window.app.state.exercises.filter((e) => e.db_name === "__game_mistakes__").map((e) => e.id)
  )).toEqual(["blunder:trap0001:11:punish"]);

  // The other card shows the board after your move, from the other side: what did it allow?
  await page.evaluate(() => { window.app.state.engine = { path: "" }; });
  await page.locator("#queue-body tr").first().click();
  await page.waitForFunction(() => window.app.currentDetail?.blunder_kind === "punish" && window.app.drillState === "awaiting_first");
  await expect(page.locator("#side-label")).toHaveText("Black to move");
  await expect(page.locator("#pre-prompt")).toContainText("You played 6. Nxd5 in your rapid game vs Tactician");
  await expect(page.locator("#feedback-box")).toContainText("Punish 6. Nxd5: find the winning move for Black.");
  await clickMove(page, "f6d5");
  await page.waitForFunction(() => window.app.drillState === "completed");
  await expect(page.locator("#feedback-box")).toContainText("That's what 6. Nxd5 allowed.");
  // The line stops once the piece is won
  await expect(page.locator("#var-tree")).toContainText("Kxd8");
  await expect(page.locator("#var-tree")).not.toContainText("e4");
});

test("workspace polish: collapsible rail, session cap stepper, Focus mode (Z), and calm grid legend", async ({ app: page }) => {
  // Sidebar defaults to slim rail and persists across sessions via /api/settings (even without localStorage)
  const sidebar = page.locator(".sidebar");
  await expect(sidebar).toHaveClass(/is-collapsed/);
  // Collapsed, the counts of what's due show under the icons, inside the button at every zoom
  for (const zoom of [0.75, 1, 1.5]) {
    const badges = await page.evaluate((z) => {
      const a = window.app;
      const real = structuredClone(a.state);
      document.documentElement.style.setProperty("--ui-scale", z);
      a.state.summary.due = 28;
      a.state.opening_summary.due = 128;
      a._updateSidebarDueBadges();
      const seen = ["badge-due", "badge-openings-due"].map((id) => {
        const el = document.getElementById(id);
        const [count, icon, button] = [el, el.parentElement.querySelector("svg"), el.parentElement].map((e) => e.getBoundingClientRect());
        return {
          text: el.innerText, size: parseFloat(getComputedStyle(el).fontSize), clear: count.top >= icon.bottom,
          inside: count.left >= button.left && count.right <= button.right && count.bottom <= button.bottom,
        };
      });
      Object.assign(a.state, real);
      a._updateSidebarDueBadges();
      document.documentElement.style.setProperty("--ui-scale", a.state.settings.ui_scale || 1);
      return seen;
    }, zoom);
    expect(badges.map((b) => b.text)).toEqual(["28", "128"]);
    for (const badge of badges) {
      expect(badge.size).toBeGreaterThan(8);
      expect(badge).toMatchObject({ clear: true, inside: true });
    }
  }
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/settings") && r.status() === 200),
    page.click("#btn-toggle-sidebar"),
  ]);
  await expect(sidebar).not.toHaveClass(/is-collapsed/);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(sidebar).not.toHaveClass(/is-collapsed/);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/settings") && r.status() === 200),
    page.click("#btn-toggle-sidebar"),
  ]);
  await expect(sidebar).toHaveClass(/is-collapsed/);
  await expect.poll(() => page.evaluate(() => window.app.state.settings.sidebar_collapsed)).toBe(true);

  // Session cap popover +/- stepper updates and persists new_per_day
  await page.click("#btn-session-cap");
  await expect(page.locator("#session-cap-popover")).toBeVisible();
  await page.click("#btn-cap-inc");
  await expect(page.locator("#input-new-cap")).toHaveValue("3");
  await expect.poll(() => page.evaluate(() => window.app.state.settings.new_per_day)).toBe(3);
  await page.keyboard.press("Escape");
  await expect(page.locator("#session-cap-popover")).toBeHidden();

  // Grid view shows the calm legend; List view hides it
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  await expect(page.locator("#queue-legend")).toBeVisible();
  await page.click('.queue-view-btn[data-queue-view="list"]');
  await expect(page.locator("#queue-legend")).toBeHidden();

  // Z toggles Zen / Focus mode while drilling, hiding sidebar & queue; Esc exits cleanly
  await page.click("#btn-review-due");
  await page.waitForFunction(() => window.app.drillState === "awaiting_first");
  await page.keyboard.press("z");
  await expect(page.locator(".app-shell")).toHaveClass(/zen-focus/);
  await expect(page.locator("#zen-topbar")).toBeVisible();
  await expect(page.locator(".queue-card")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator(".app-shell")).not.toHaveClass(/zen-focus/);
  await expect(page.locator(".queue-card")).toBeVisible();
});

test("easy button: optional post-solve Easy lowers FSRS difficulty and stays hidden after miss or hint", async ({ app: page }) => {
  const easyBtn = page.locator("#btn-mark-easy");
  const difficulty = () => page.evaluate(() => window.app.currentRow.difficulty.toFixed(1));
  await expect(easyBtn).toBeHidden();

  // Clean solve reveals Easy right beside Next; pressing E upgrades Good -> Easy
  const first = await currentId(page);
  await solveCurrent(page);
  await expect(easyBtn).toBeVisible();
  await expect(easyBtn).toBeEnabled();
  await expect.poll(difficulty).toBe("5.3");

  await page.keyboard.press("e");
  await expect(page.locator("#feedback-box")).toContainText("Marked Easy");
  await expect.poll(difficulty).toBe("3.2");
  await expect(easyBtn).toBeEnabled();
  await expect(easyBtn).toHaveAttribute("aria-pressed", "true");
  await expect(easyBtn).toContainText("Marked Easy");
  expect(await page.evaluate((id) => window.app.state.exercises.find((e) => e.id === id).attempts, first)).toBe(1);

  // Clicking Marked Easy (or pressing E again) reverts cleanly back to Good
  await easyBtn.click();
  await expect(page.locator("#feedback-box")).toContainText("Reverted to Good");
  await expect.poll(difficulty).toBe("5.3");
  await expect(easyBtn).toHaveAttribute("aria-pressed", "false");
  await expect(easyBtn).toContainText("Easy");
  expect(await page.evaluate((id) => window.app.state.exercises.find((e) => e.id === id).attempts, first)).toBe(1);

  // Next exercise solved with a hint does NOT show Easy
  await page.click("#btn-next");
  await waitForNewDrill(page, first);
  await page.click("#btn-hint");
  await solveCurrent(page);
  await expect(easyBtn).toBeHidden();
});

test("board scaling: never clips rank 1, keeps right pane >= 50%, and dynamically resizes with sidebar", async ({ app: page }) => {
  const measure = async () => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    return page.evaluate(() => {
      const grid = document.querySelector(".drill-grid").getBoundingClientRect();
      const coach = document.querySelector(".coach-column").getBoundingClientRect();
      const frame = document.querySelector(".board-frame").getBoundingClientRect();
      const board = document.querySelector(".chess-board").getBoundingClientRect();
      const footer = document.querySelector(".board-footer").getBoundingClientRect();
      return {
        gridW: grid.width,
        gridTop: grid.top,
        gridBottom: grid.bottom,
        coachW: coach.width,
        frameTop: frame.top,
        frameH: frame.height,
        boardH: board.height,
        boardW: board.width,
        footerBottom: footer.bottom,
      };
    });
  };

  for (const vp of [{ width: 1920, height: 1008 }, { width: 1536, height: 806 }, { width: 1366, height: 720 }]) {
    await page.setViewportSize(vp);
    // Sidebar collapsed
    const collapsed = await measure();
    expect(collapsed.boardH).toBe(collapsed.boardW);
    expect(collapsed.frameH).toBeGreaterThanOrEqual(collapsed.boardH);
    expect(collapsed.frameTop).toBeGreaterThanOrEqual(collapsed.gridTop);
    expect(collapsed.footerBottom).toBeLessThanOrEqual(collapsed.gridBottom + 1);
    expect(collapsed.coachW).toBeGreaterThanOrEqual(collapsed.gridW * 0.5 - 1);

    // Expand sidebar -> board shrinks dynamically so right pane still keeps >= 50%
    await page.click("#btn-toggle-sidebar");
    await expect.poll(async () => (await measure()).boardW).toBeLessThan(collapsed.boardW);
    const expanded = await measure();
    expect(expanded.boardH).toBe(expanded.boardW);
    expect(expanded.frameH).toBeGreaterThanOrEqual(expanded.boardH);
    expect(expanded.footerBottom).toBeLessThanOrEqual(expanded.gridBottom + 1);
    expect(expanded.coachW).toBeGreaterThanOrEqual(expanded.gridW * 0.5 - 1);

    // Collapse sidebar back -> board grows back dynamically
    await page.click("#btn-toggle-sidebar");
    await expect.poll(async () => (await measure()).boardW).toBe(collapsed.boardW);
  }
});

test("stats split layout: graphs left, collapsible lists right with persistence, and clean windowed stacking", async ({ app: page }) => {
  await page.click("#nav-stats");
  await page.waitForFunction(() => Boolean(window.app?.statsData));

  // Desktop 1080p and medium desktop (1280x800): graphs sit left of lists
  for (const vp of [{ width: 1920, height: 1008 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(vp);
    const rects = await page.evaluate(() => {
      const g = document.querySelector(".stats-graphs-pane").getBoundingClientRect();
      const l = document.querySelector(".stats-lists-pane").getBoundingClientRect();
      return { gRight: g.right, lLeft: l.left, gTop: g.top, lTop: l.top };
    });
    expect(rects.lLeft).toBeGreaterThanOrEqual(rects.gRight - 1);
    expect(Math.abs(rects.gTop - rects.lTop)).toBeLessThanOrEqual(2);
  }

  // The whole left column shows without scrolling, down to a 1366x720 window
  for (const vp of [{ width: 1920, height: 1008 }, { width: 1600, height: 860 }, { width: 1366, height: 720 }]) {
    await page.setViewportSize(vp);
    await expect.poll(() => page.evaluate(() => {
      const p = document.querySelector(".stats-graphs-pane");
      return p.scrollHeight - p.clientHeight;
    }), `left column overflow at ${vp.width}x${vp.height}`).toBeLessThanOrEqual(1);
  }

  // Collapsing Progress hides its table and persists in settings.json across reload
  const progSec = page.locator('[data-stats-section="progress"]');
  const progTable = progSec.locator(".stats-table-wrap");
  await expect(progTable).toBeVisible();
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/settings") && r.status() === 200),
    progSec.locator(".stats-acc-toggle").click(),
  ]);
  await expect(progSec).toHaveClass(/is-collapsed/);
  await expect(progTable).toBeHidden();

  // Both collapsed and expanded right-pane sections fill exact pane width with zero horizontal overflow
  const widthCheck = await page.evaluate(() => {
    const pane = document.querySelector(".stats-lists-pane").getBoundingClientRect();
    const secs = [...document.querySelectorAll(".stats-lists-pane .stats-tables-grid:not(.hidden) .stats-sheet-section")];
    return secs.map((s) => {
      const r = s.getBoundingClientRect();
      return { key: s.dataset.statsSection, diffRight: Math.abs(r.right - pane.right), diffWidth: Math.abs(r.width - pane.width) };
    });
  });
  for (const s of widthCheck) {
    expect(s.diffRight, `${s.key} right edge`).toBeLessThanOrEqual(2);
    expect(s.diffWidth, `${s.key} width`).toBeLessThanOrEqual(2);
  }

  await page.reload();
  await page.click("#nav-stats");
  await page.waitForFunction(() => Boolean(window.app?.statsData));
  await expect(progSec).toHaveClass(/is-collapsed/);
  await expect(progTable).toBeHidden();

  // Re-expand cleanly
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/settings") && r.status() === 200),
    progSec.locator(".stats-acc-toggle").click(),
  ]);
  await expect(progTable).toBeVisible();

  // Collapsing Insights and Activity dynamically frees vertical space for Forecast
  await page.setViewportSize({ width: 1440, height: 900 });
  const forecastSec = page.locator('[data-stats-section="forecast"]');
  const forecastBefore = (await forecastSec.boundingBox()).height;
  const insightsSec = page.locator('[data-stats-section="insights"]');
  const actSec = page.locator('[data-stats-section="activity"]');
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/settings") && r.status() === 200),
    insightsSec.locator(".stats-acc-toggle").click(),
  ]);
  await expect(insightsSec).toHaveClass(/is-collapsed/);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/settings") && r.status() === 200),
    actSec.locator(".stats-acc-toggle").click(),
  ]);
  await expect(actSec).toHaveClass(/is-collapsed/);
  const forecastAfter = (await forecastSec.boundingBox()).height;
  expect(forecastAfter).toBeGreaterThan(forecastBefore + 30);
  // Restore Insights and Activity
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/settings") && r.status() === 200),
    insightsSec.locator(".stats-acc-toggle").click(),
  ]);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/settings") && r.status() === 200),
    actSec.locator(".stats-acc-toggle").click(),
  ]);
  await expect(actSec).not.toHaveClass(/is-collapsed/);

  // Narrow / half-screen (960x800) and short (1280x600) windows stack cleanly into one column
  for (const vp of [{ width: 960, height: 800 }, { width: 1280, height: 600 }]) {
    await page.setViewportSize(vp);
    const rects = await page.evaluate(() => {
      const g = document.querySelector(".stats-graphs-pane").getBoundingClientRect();
      const l = document.querySelector(".stats-lists-pane").getBoundingClientRect();
      return { gBottom: g.bottom, lTop: l.top };
    });
    expect(rects.lTop).toBeGreaterThanOrEqual(rects.gBottom - 2);
  }

  // Dynamic heatmap fits cleanly with zero horizontal overflow when windowed (1200x820) and expands on 1440p
  const measureGraphs = async () => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    return page.evaluate(() => {
      const wrap = document.getElementById("stats-activity-heatmap");
      const anki = wrap.querySelector(".hm-anki");
      const bar = document.querySelector(".stats-graphs-pane .forecast-bar, .stats-graphs-pane .forecast-bar-stack");
      const allBars = [...document.querySelectorAll(".stats-graphs-pane .forecast-bar, .stats-graphs-pane .forecast-bar-stack")]
        .map((el) => Math.round(el.getBoundingClientRect().width));
      return {
        wrapW: wrap.clientWidth,
        ankiW: anki ? Math.ceil(anki.getBoundingClientRect().width) : 0,
        cell: anki ? parseInt(anki.style.getPropertyValue("--hm-cell"), 10) : 0,
        barW: bar ? bar.getBoundingClientRect().width : 0,
        uniqueBarWidths: [...new Set(allBars)],
      };
    });
  };
  await page.setViewportSize({ width: 1200, height: 820 });
  const winM = await measureGraphs();
  expect(winM.ankiW).toBeLessThanOrEqual(winM.wrapW + 1);
  expect(winM.uniqueBarWidths.length).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 2560, height: 1368 });
  const hiM = await measureGraphs();
  // It fills the width, or its squares reached their largest size (few months shown)
  expect(hiM.ankiW >= hiM.wrapW * 0.85 || hiM.cell >= 26).toBe(true);
  expect(hiM.ankiW).toBeLessThanOrEqual(hiM.wrapW + 1);
  expect(hiM.barW).toBeGreaterThan(winM.barW);
  expect(hiM.uniqueBarWidths.length).toBeLessThanOrEqual(1);

  // Openings tab All/White/Black and Started buttons persist across sessions
  await page.click('.scope-btn[data-stats-scope="openings"]');
  await page.waitForFunction(() => window.app?.statsData?.scope === "openings");
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/settings") && r.status() === 200),
    page.click('#stats-ch-side .scope-btn[data-ch-side="White"]'),
  ]);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/settings") && r.status() === 200),
    page.click("#btn-ch-started"),
  ]);
  await page.reload();
  await page.click("#nav-stats");
  await page.click('.scope-btn[data-stats-scope="openings"]');
  await page.waitForFunction(() => window.app?.statsData?.scope === "openings");
  await expect(page.locator('#stats-ch-side .scope-btn[data-ch-side="White"]')).toHaveClass(/active/);
  await expect(page.locator("#btn-ch-started")).toHaveClass(/active/);

  // Opening family collapse/expand works even when Started is active
  const famRow = page.locator("#stats-books-body tr.stats-fam-row").first();
  if (await famRow.count()) {
    const wasExpanded = await famRow.evaluate((el) => el.classList.contains("expanded"));
    await famRow.click();
    await expect(famRow).toHaveClass(wasExpanded ? /^(?!.*\bexpanded\b)/ : /\bexpanded\b/);
    await famRow.click();
  }
});

test("telemetry polish: 5-review HIST pips in queue & Stats, and 0ms floating hover HUD", async ({ app: page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const id = await currentId(page);
  await solveCurrent(page);

  // Queue list row shows 5 compact square pips with the latest rating (Good = p3)
  const rowPips = page.locator(`#queue-body tr[data-id="${id}"] .col-hist .pip-sq`);
  await expect(rowPips).toHaveCount(5);
  await expect(rowPips.nth(4)).toHaveClass(/\bp3\b/);

  // Grid tile hover pops 0ms #hover-hud with Last 5 reviews, and restores title on leave
  await page.click('.queue-view-btn[data-queue-view="grid"]');
  const tile = page.locator(`#queue-grid .qg-tile[data-id="${id}"]`);
  const hud = page.locator("#hover-hud");
  await expect(hud).toBeHidden();
  await tile.hover();
  await expect(hud).toBeVisible();
  await expect(hud).toContainText("Last 5 reviews");
  await expect(hud.locator(".pip-sq.p3")).toHaveCount(1);
  await page.mouse.move(10, 10);
  await expect(hud).toBeHidden();
  await expect(tile).toHaveAttribute("title", /passed/);

  // Stats page: Trouble Cards has Last 5 pips, and Heatmap + Forecast pop #hover-hud. The card just
  // solved cleanly is no trouble, so list it by hand.
  await page.click("#nav-stats");
  await page.waitForFunction(() => Boolean(window.app?.statsData));
  await expect(page.locator("#stats-trouble-body")).toContainText("last five reviews include an Again or a Hard");
  await page.evaluate((x) => {
    const a = window.app;
    a.statsData.hardest = [a.state.exercises.find((e) => e.id === x)];
    a.renderStats();
  }, id);
  await expect(page.locator("#stats-trouble-body tr").first().locator(".col-hist .pip-sq")).toHaveCount(5);

  const todayCell = page.locator("#stats-activity-heatmap .hm-cell.today").first();
  await todayCell.hover();
  await expect(hud).toBeVisible();
  await expect(hud).toContainText(/1 review|review/);

  const fcCol = page.locator("#stats-forecast-chart .forecast-col").first();
  await fcCol.hover();
  await expect(hud).toBeVisible();
  await expect(hud).toContainText("Today");
  await page.keyboard.press("Escape");
  await expect(hud).toBeHidden();
});

test("every plain title shows in the popup, over dialogs too, with its key set apart", async ({ app: page }) => {
  await page.click("#nav-viewer");
  await page.locator(".gv-game").first().click();
  const hud = page.locator("#hover-hud");
  const forward = page.locator("#gv-fwd");
  await forward.hover();
  await expect(hud).toBeHidden(); // not at once
  await expect(forward).toHaveAttribute("title", "");
  await expect(hud.locator("kbd")).toHaveText("→");
  await expect(hud.locator(".hud-tip span")).toHaveText("Forward");
  // A click puts it away and it stays away; leaving gives the title back
  await forward.click();
  await page.waitForTimeout(600);
  await expect(hud).toBeHidden();
  await page.locator("#gv-back").hover();
  await expect(hud).toContainText("Back");
  await expect(forward).toHaveAttribute("title", "Forward (→)");
  // A disabled button says what it is as well
  await page.locator("#gv-undo").hover({ force: true });
  await expect(hud.locator("kbd")).toHaveText("Ctrl+Z");

  // The tiles of the book editor show the card, as those of the Drills page do
  await page.evaluate(() => {
    const ex = window.app.state.exercises[0];
    window.app.openBookEditor("exercise", ex.db_name, { card: ex.id });
  });
  const tile = page.locator('.qg-tile[data-hud="@bookcard"]').first();
  await tile.hover();
  await expect(hud).toContainText("not started");
  await expect(hud).not.toContainText("undefined");
});

test("popups that wait: a passing pointer opens none, resting does, and the plain title comes back", async ({ app: page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 }); // wide enough for the list's Memory column
  const hud = page.locator("#hover-hud");
  const strip = page.locator("#memory-strip");
  const title = await strip.getAttribute("title");
  await strip.hover();
  await expect(hud).toBeHidden(); // not at once
  await expect(strip).toHaveAttribute("title", ""); // and no plain tooltip beside it
  await expect(hud).toBeVisible();
  await expect(hud).toContainText("All exercises");
  await expect(hud).toContainText("4 exercises");
  await expect(hud).toContainText("New");

  // A filter changed while it is open: the next move shows the new figures, and the title is the new one
  await page.selectOption("#filter-db", { index: 1 });
  const book = await page.locator("#filter-db").inputValue();
  await strip.hover();
  await expect(hud).toContainText(book);
  await page.mouse.move(5, 5);
  await expect(hud).toBeHidden();
  await expect(strip).toHaveAttribute("title", /^Memory of the/);
  await page.selectOption("#filter-db", "__all__");
  await expect(strip).toHaveAttribute("title", title);

  // Crossing it without stopping opens nothing
  await strip.hover();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(450);
  await expect(hud).toBeHidden();

  // A list row's Recall and Memory cells show the card, as its grid tile does; any key puts it away
  await page.click('.queue-view-btn[data-queue-view="list"]');
  await page.locator("#queue-body .col-stab").first().hover();
  await expect(hud).toContainText("Click to drill");
  await page.keyboard.press("Shift");
  await expect(hud).toBeHidden();

  // Stats: headline cards wait too
  await page.click("#nav-stats");
  await page.waitForFunction(() => Boolean(window.app?.statsData));
  await page.locator("#stats-kpi-grid .kpi-card").nth(1).hover();
  await expect(hud).toContainText("Coverage");
  await expect(hud).toContainText("Mastered");
});

test("audio volume: sidebar micro-slider, collapse behavior, persistence & settings sync", async ({ app: page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const sidebar = page.locator("aside.sidebar");
  const slider = page.locator("#sidebar-volume");
  const valEl = page.locator("#sidebar-volume-val");
  const muteBtn = page.locator("#btn-toggle-sound");

  // Default sidebar starts collapsed -> speaker icon visible, micro-slider hidden
  if (!(await sidebar.evaluate((el) => el.classList.contains("is-collapsed")))) {
    await page.click("#btn-toggle-sidebar");
  }
  await expect(muteBtn).toBeVisible();
  await expect(slider).toBeHidden();

  // Expand sidebar -> inline micro-slider & default 50% readout appear
  await page.click("#btn-toggle-sidebar");
  await expect(slider).toBeVisible();
  await expect(valEl).toHaveText("50%");

  // Adjust volume via sidebar micro-slider -> persists across reload
  const saveReq = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "POST");
  await slider.evaluate((el) => {
    el.value = "78";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await saveReq;
  await expect(valEl).toHaveText("78%");

  // Reload and verify 78% persisted
  await page.reload();
  await page.waitForFunction(() => Boolean(window.app?.state));
  await expect(page.locator("#sidebar-volume-val")).toHaveText("78%");
  await expect(page.locator("#sidebar-volume")).toHaveValue("78");

  // Mute preserves volume level (78%) and dims row; unmute restores it
  const muteReq = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "POST");
  await page.click("#btn-toggle-sound");
  await muteReq;
  await expect(page.locator("#sidebar-volume-row")).toHaveClass(/\bis-muted\b/);
  await expect(page.locator("#sidebar-volume-val")).toHaveText("78%");

  // Open Settings -> Board & replies and verify Audio controls match & save cleanly
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="appearance"]');
  await expect(page.locator("#set-sound-enabled")).not.toBeChecked();
  await expect(page.locator("#set-sound-volume")).toHaveValue("78");
  await expect(page.locator("#set-sound-volume-val")).toHaveText("78%");

  await page.locator("#set-sound-volume").evaluate((el) => {
    el.value = "64";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.locator("#set-sound-enabled")).toBeChecked();
  await expect(page.locator("#set-sound-volume-val")).toHaveText("64%");
  const saveModal = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "POST");
  await page.click("#btn-save-settings");
  await saveModal;
  await expect(page.locator("#sidebar-volume-row")).not.toHaveClass(/\bis-muted\b/);
  await expect(page.locator("#sidebar-volume-val")).toHaveText("64%");
});

test("stats: the recall bars share one left and right edge, whatever their figures", async ({ app: page }) => {
  await page.click("#nav-stats");
  await page.waitForFunction(() => window.app.statsData);
  const edges = await page.evaluate(() => {
    const group = (clean, total) => ({ current: { clean, total }, previous: {} });
    window.app.statsData.insights = {
      30: { sources: [], mistakes: [], groups: { Openings: group(135, 273), "Book exercises": group(49, 60), "Game mistakes": group(1, 2) } },
    };
    window.app.recallDays = 30;
    window.app._renderInsights();
    return [...document.querySelectorAll("#insights .recall-meter")].map((m) => {
      const r = m.getBoundingClientRect();
      return [Math.round(r.left), Math.round(r.right)];
    });
  });
  expect(edges.length).toBe(3);
  expect(new Set(edges.map(String)).size).toBe(1);
  // Each is coloured by its own score
  const fills = await page.locator("#insights .recall-meter i").evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));
  expect(new Set(fills).size).toBe(3);
});

test("stats: panel heads are the same height in both columns, in tall and short windows", async ({ app: page }) => {
  await page.click("#nav-stats");
  await page.waitForFunction(() => window.app.statsData);
  for (const size of [{ width: 1920, height: 1009 }, { width: 1440, height: 700 }]) {
    await page.setViewportSize(size);
    await expect.poll(() => page.evaluate(() => {
      const heads = [...document.querySelectorAll(".stats-split-workspace .stats-sheet-head")].filter((e) => e.offsetParent);
      return new Set(heads.map((e) => Math.round(e.getBoundingClientRect().height))).size;
    })).toBe(1);
  }
});

test("drills: the header counts new cards by the suggested limit, as the start button does", async ({ app: page }) => {
  const seen = await page.evaluate(() => {
    const a = window.app;
    a.state.settings.new_per_day = 5;
    a._training().adaptive = true;
    for (const kind of ["exercise", "personal"]) Object.assign(a.state.training.limits[kind], { started: 4, recommended: 4 });
    for (const row of a.state.exercises) if (row.state !== "new") row.state = "later";
    a.state.summary.due = 0;
    a.filtered = a._computeFilteredQueue();
    a.renderSummary();
    return {
      isNew: a.state.exercises.some((r) => r.state === "new"),
      button: document.getElementById("review-due-text").textContent,
      header: document.getElementById("today-text").textContent,
      note: document.getElementById("cap-pop-note").textContent,
    };
  });
  expect(seen.isNew).toBe(true);
  expect(seen.button).toBe("Nothing due");
  expect(seen.header).not.toMatch(/[1-9]\d* new/);
  expect(seen.note).toContain("Suggested limit today: 4 new");
});

test("openings: a new line comes up after every five reviews, the ones your games reach first", async ({ app: page }) => {
  await page.click("#nav-openings");
  const got = await page.evaluate(() => {
    const a = window.app;
    const base = a.state.openings[0];
    const row = (id, state, i) => ({ ...base, id, state, status: state === "new" ? null : "solved", order_index: i });
    a.state.openings = [...Array(9)].map((_, i) => row("due" + i, "due", i))
      .concat([row("newA", "new", 20), row("newB", "new", 21), row("newC", "new", 22)]);
    a.state.opening_summary.due = 9;
    a._training().adaptive = false;
    a.state.settings.opening_new_per_day = 2;
    a.state.training.new_order = ["newC"];
    const limit = a.state.training.limits.opening;
    const pick = (reviewed, started, after = null) => {
      Object.assign(limit, { reviewed, started });
      a.filtered = a._computeFilteredQueue();
      return a._pickReviewItem(after).row?.id.replace(/\d/, "");
    };
    const status = document.getElementById("filter-status");
    const out = { all: [pick(4, 0), pick(5, 0), pick(5, 1), pick(10, 1), pick(15, 2)] };
    out.passedOver = pick(5, 0, a.state.openings.at(-1));
    status.value = "due";
    out.pickedDue = pick(5, 0); // your own Due filter means only due lines
    a._dueRun = true;
    out.reviewButton = pick(5, 0);
    a.state.openings = a.state.openings.filter((r) => r.state === "new");
    status.value = "all";
    out.nothingDue = [pick(0, 0), a._computeFilteredQueue().map((r) => r.id)];
    return out;
  });
  expect(got.all).toEqual(["due", "newC", "due", "newC", "due"]);
  expect(got.passedOver).toBe("due");
  expect(got.pickedDue).toBe("due");
  expect(got.reviewButton).toBe("newC");
  expect(got.nothingDue).toEqual(["newC", ["newC", "newA", "newB"]]);
});

test("a state reload keeps the filters on screen, and a finished review goes on to new cards", async ({ app: page }) => {
  await page.click("#nav-drills");
  await page.evaluate(() => {
    const a = window.app;
    a.state.exercises[1].state = "due";
    a.state.summary.due = 1;
    a.reviewDue();
  });
  await page.waitForFunction(() => window.app.currentDetail && window.app.drillState === "awaiting_first");
  await expect(page.locator("#filter-status")).toHaveValue("due");
  await page.evaluate(() => window.app._takeFreshState(structuredClone(window.app.state)));
  await expect(page.locator("#filter-status")).toHaveValue("due");
  const first = await currentId(page);
  await page.evaluate(() => {
    const a = window.app;
    a.currentRow.state = "later";
    a.state.exercises.find((e) => e.id === a.currentRow.id).state = "later";
    a.state.summary.due = 0;
    return a.actionNext();
  });
  await waitForNewDrill(page, first);
  await expect(page.locator("#filter-status")).toHaveValue("all");
});

test("the daily limit message counts book exercises and mistake cards", async ({ app: page }) => {
  const text = (kinds) => page.evaluate((k) => {
    window.app.showQueueDonePanel({ capReached: true, newRemaining: 9, kinds: k });
    return document.getElementById("feedback-box").innerText;
  }, kinds);
  const kinds = (ex, personal) => [{ kind: "exercise", started: ex, cap: 4 }, { kind: "personal", started: personal, cap: 2 }];
  expect(await text(kinds(4, 2))).toContain("You've started 4 new exercises and 2 new mistake cards today: that's your daily limit.");
  expect(await text(kinds(5, 2))).toContain("over your daily limit of 6");
  expect(await text([{ kind: "personal", started: 1, cap: 1 }])).toContain("You've started 1 new mistake card today");
});

test("the done panel points to reviews due on the other page, and starts them", async ({ app: page }) => {
  await page.click("#nav-drills");
  await page.evaluate(() => {
    const a = window.app;
    for (const e of a.state.exercises) e.state = "later";
    a.state.summary.due = 0;
    a.state.openings[0].state = "due";
    a.state.opening_summary.due = 1;
    a._setBrowsing(false);
    a.showQueueDonePanel({ done: true });
  });
  await expect(page.locator("#coach-title")).toHaveText("All done for today");
  await expect(page.locator("#srs-pill")).toHaveText("");
  await expect(page.locator("#feedback-box")).toContainText("1 opening line still due on Openings.");
  const btn = page.locator("#btn-review-other");
  await expect(btn).toHaveText("Review 1 opening line");
  await btn.click();
  await page.waitForFunction(() => window.app.isOpeningMode() && window.app.currentRow?.id === window.app.state.openings[0].id);
  await expect(btn).toBeHidden();

  // Nothing due there: no button
  await page.click("#nav-drills");
  await page.evaluate(() => {
    window.app.state.opening_summary.due = 0;
    window.app._setBrowsing(false);
    window.app.showQueueDonePanel({ done: true });
  });
  await expect(btn).toBeHidden();
  await expect(page.locator("#feedback-box")).not.toContainText("still due");
});

test("library: import a reference database, update it when it changes, and remove it", async ({ app: page }) => {
  await page.click("#nav-databases");
  const section = page.locator("#refdb-section");
  await expect(section).toContainText("Nothing imported yet");
  // The first import also builds the importer, so the progress shows for a moment
  await importReference(page);
  await expect(section.locator(".refdb-import")).toContainText("Importing Sample Games");
  await expect(page.locator("#badge-dbs")).toHaveText(/%$/);
  const row = section.locator("tbody tr");
  await expect(row).toHaveCount(1, { timeout: 20_000 });
  await expect(row).toContainText("Sample Games");
  await expect(row).toContainText("Used in the Explorer");
  await expect(row.locator("td").nth(1)).toHaveText("60");
  await expect(page.locator("#toast-stack")).toContainText("60 games imported");
  await expect(page.locator("#badge-dbs")).not.toHaveText(/%/);

  // A name of your own stays through an update, which goes through the same steps
  await refdbMenu(page, "Rename…");
  await page.fill(".lib-dialog [name=title]", "Club games");
  await page.keyboard.press("Enter");
  await expect(row).toContainText("Club games");
  await refdbMenu(page, "Update from a file…");
  await expect(section.locator(".refdb-import")).toContainText("Updating Club games");
  await expect(section.locator(".refdb-import")).toHaveCount(0, { timeout: 20_000 });
  await expect(row).toHaveCount(1);

  // A PGN file goes the same way
  await page.route("**/api/dialog/file", (route) => {
    expect(route.request().postDataJSON().kind).toBe("games");
    return route.continue({ postData: JSON.stringify({ kind: "games", initial: "pgn" }) });
  });
  await refdbMenu(page, "Update from a file…");
  await expect(row.locator("td").nth(1)).toHaveText("75", { timeout: 20_000 });
  const reading = await page.evaluate(() => window.app._importHtml({ stage: "read", unit: "bytes", done: 1.25e9, total: 5e9, fraction: 0.1, elapsed: 9, remaining: 80, name: "x" }));
  expect(reading).toContain("Reading games: 1.25 of 5.00 GB");
  expect(reading).toContain("about 1 min 20 s left");

  page.once("dialog", (d) => d.accept());
  await refdbMenu(page, "Remove");
  await expect(section).toContainText("Nothing imported yet");
});

test("explorer: moves, filters, tree, a rare position and a game", async ({ app: page }) => {
  // Nothing imported yet: it says so and leads to the Library
  await page.click("#nav-explorer");
  await expect(page.locator("#xp-right")).toContainText("No database yet");
  await page.click("[data-xp-sources]");
  await importReference(page);
  await expect(page.locator("#refdb-section tbody tr")).toHaveCount(1, { timeout: 20_000 });
  await page.click("#nav-explorer");
  const facts = page.locator(".xp-facts");
  const rows = page.locator(".xp-moves tbody tr");
  const line = page.locator("#xp-line");
  await expect(facts).toContainText("60 games");
  await expect(page.locator(".xp-opening h2")).toHaveText("Start position");
  const played = await page.evaluate(() => window.app._xpMoves().map((m) => m.n));
  expect(played.reduce((a, b) => a + b, 0)).toBe(60);

  // A filter changes every figure at once, and can be cleared
  await page.click('#xp-era [data-v="2"]');
  const recent = await page.evaluate(() => window.app._xpMoves().reduce((sum, m) => sum + m.n, 0));
  expect(recent).toBeLessThan(60);
  await expect(facts).toContainText(`${recent} of 60 games`);
  const years = await page.evaluate(() => window.app._xpTopGames().map((g) => g.year));
  expect(years.every((y) => y >= 2020)).toBe(true);
  await page.click("[data-xp-clear]");
  await expect(facts).toContainText("60 games");

  // Click a move, go back, forward again, and turn the board
  const san = await rows.first().locator(".xp-move").innerText();
  await rows.first().click();
  await expect(line).toContainText(san);
  await expect(facts).toContainText("Black to move");
  await page.keyboard.press("ArrowLeft");
  await expect(facts).toContainText("White to move");
  await expect(line.locator(".is-later")).toHaveText(san);
  await page.keyboard.press("ArrowRight");
  await expect(line.locator(".is-current")).toHaveText(san);
  await page.keyboard.press("f");
  await expect(page.locator("#xp-board .sq").first()).toHaveAttribute("data-sq", "h1");
  await page.keyboard.press("Home");

  // Play a move by hand
  await page.locator('#xp-board .sq[data-sq="h2"]').click();
  await page.locator('#xp-board .sq[data-sq="h4"]').click();
  await expect(line).toContainText("h4");
  // Nobody opens like this: the search finds no game
  for (const uci of ["h7h5", "h1h3", "h8h6", "h3a3"]) {
    await page.waitForFunction((u) => window.app.xp.data.legal[u], uci);
    await page.evaluate((u) => window.app._xpPlay([{ uci: u, san: window.app.xp.data.legal[u] }]), uci);
  }
  await expect(page.locator("#xp-right")).toContainText("None of the 60 games reached this position", { timeout: 20_000 });

  // The tree: a card plays its whole line
  await page.keyboard.press("Home");
  await page.click('[data-xp-view="tree"]');
  await page.locator(".xp-tree-end > div").first().hover();
  await expect(page.locator("#hover-hud")).toContainText("White won");
  await expect(page.locator("#hover-hud")).toContainText("Drawn");
  const card = page.locator(".xp-card").nth(1);
  const moves = (await card.getAttribute("data-line")).split(" ");
  await card.click();
  await expect(line.locator("button")).toHaveCount(moves.length);

  // A game opens where it reached the position, and can be explored from
  await page.locator(".xp-games tbody tr").first().click();
  await expect(page.locator(".xp-score .is-current")).toHaveAttribute("data-game-ply", String(moves.length));
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".xp-score .is-current")).toHaveAttribute("data-game-ply", String(moves.length + 1));
  await page.click("[data-xp-from-game]");
  await expect(line.locator(".is-current")).toHaveAttribute("data-ply", String(moves.length + 1));

  // The page remembers its view and side after a reload
  await page.reload();
  await page.click("#nav-explorer");
  await expect(page.locator(".xp-card").first()).toBeVisible();
  await expect(page.locator('#xp-side [data-v="black"]')).toHaveClass(/active/);
});

test("explorer: your repertoire, your games, drilling the lines through a position, and clearing the line", async ({ app: page }) => {
  await page.click("#nav-databases");
  await importReference(page);
  await expect(page.locator("#refdb-section tbody tr")).toHaveCount(1, { timeout: 20_000 });
  await page.evaluate(async () => {
    const app = window.app;
    app.applyServerState(await apiPost("/api/settings", { lichess_username: "tester" }));
  });
  await page.waitForFunction(() => window.app.state.lichess?.games === 6, null, { timeout: 15_000 });
  await page.click("#nav-explorer");
  await expect(page.locator(".xp-rep")).toContainText("Your move here: e4");
  const play = async (...moves) => {
    for (const uci of moves) {
      await page.waitForFunction((u) => window.app.xp.data?.legal[u], uci);
      await page.evaluate((u) => window.app._xpPlay([{ uci: u, san: window.app.xp.data.legal[u] }]), uci);
      await page.waitForFunction((u) => window.app.xp.data.path.at(-1)?.uci === u && !window.app.xp.loading, uci);
    }
  };
  // Your move is listed though no database game got here, with your lines and your own results
  await play("e2e4", "e7e5", "g1f3", "b8c6");
  const mine = page.locator('.xp-moves tr[data-uci="f1b5"]');
  await expect(mine).toContainText("No games");
  await expect(mine.locator(".xp-book")).toContainText("2");
  await expect(mine.locator(".xp-own")).toContainText("100%");
  await expect(mine.locator(".xp-own-of")).toHaveText("4");
  await play("f1b5");
  await expect(page.locator(".xp-rep")).toContainText(/You've prepared for (a6, Nf6|Nf6, a6)/);
  await page.click('#xp-side [data-v="black"]'); // no Black repertoire here
  await expect(page.locator(".xp-rep")).toHaveCount(0);
  await page.click('#xp-side [data-v="white"]');

  // Remove what follows a move, take one back, clear the lot
  const line = page.locator("#xp-line");
  await page.keyboard.press("ArrowLeft");
  await expect(line.locator(".is-later")).toHaveText("Bb5");
  await page.click("[data-xp-cut]");
  await expect(line.locator(".is-later")).toHaveCount(0);
  await expect(line.locator("[data-ply]")).toHaveCount(4);
  await page.keyboard.press("Backspace");
  await expect(line.locator("[data-ply]")).toHaveCount(3);
  await page.click("#xp-clear");
  await expect(line).toContainText("Start position");
  await expect(page.locator("#xp-clear")).toBeDisabled();

  // Type moves, or paste a game; a typo says what's wrong and changes nothing
  const field = page.locator("#xp-type");
  await field.click();
  await page.keyboard.type("e4 e5 nf3");
  await page.keyboard.press("Enter");
  await expect(line.locator("[data-ply]")).toHaveText(["e4", "e5", "Nf3"]);
  await expect(field).toHaveValue("");
  await page.keyboard.press("Backspace"); // while it's empty, the page's keys work
  await expect(line.locator("[data-ply]")).toHaveCount(2);
  await page.keyboard.type("Nf6");
  await page.keyboard.press("Enter");
  await expect(page.locator("#xp-type-error")).toHaveText("Nf6 isn't legal after 1…e5.");
  await expect(line.locator("[data-ply]")).toHaveCount(2);
  await field.fill("");
  await expect(page.locator("#xp-type-error")).toHaveText("");
  await field.evaluate((el) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text", '[Event "x"]\n\n1. d4 {hi} d5 (1... Nf6) 2. c4 *');
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(line.locator("[data-ply]")).toHaveText(["d4", "d5", "c4"]);
  await page.click("#xp-clear");
  await expect(line).toContainText("Start position");
  await field.blur();

  // Drill just the lines through a position
  await play("e2e4", "e7e5", "g1f3", "b8c6", "f1b5", "g8f6");
  await page.click("[data-xp-drill]");
  await expect(page.locator("#page-drills")).toHaveClass(/active/);
  await page.waitForFunction(() => window.app.currentDetail?.kind === "opening" && window.app.drillState !== "loading");
  await expect(page.locator("#line-scope")).toContainText("Through 3…Nf6");
  await expect(page.locator("#queue-count")).toHaveText("1");
  // A refresh from the server keeps it; clicking it away brings every line back
  await page.evaluate(() => window.app._takeFreshState(structuredClone(window.app.state)));
  await expect(page.locator("#queue-count")).toHaveText("1");
  await page.click("#line-scope");
  await expect(page.locator("#line-scope")).toBeHidden();
  await expect(page.locator("#queue-count")).toHaveText("2");

  // And back: from a line's menu to the Explorer, on the line's own move
  await page.locator("#queue-body tr[data-id]").last().click({ button: "right" });
  await page.click('[data-act="open_explorer"]');
  await expect(page.locator("#page-explorer")).toHaveClass(/active/);
  await expect(line.locator("[data-ply]").first()).toHaveText("e4");
  const at = await page.evaluate(() => [window.app.xp.at, window.app.state.openings.map((r) => r.branch_ply)]);
  expect(at[1]).toContain(at[0]);
});

test("explorer: the live engine follows the board and stops with the page", async ({ app: page }) => {
  await page.click("#nav-databases");
  await importReference(page);
  await expect(page.locator("#refdb-section tbody tr")).toHaveCount(1, { timeout: 20_000 });
  await page.click("#nav-explorer");
  await page.waitForFunction(() => window.app.xp.data);

  // There is no Stockfish here
  await page.click("#xp-engine .switch");
  await expect(page.locator("#xp-engine-info")).toContainText("Stockfish wasn't found.");
  await page.click("#xp-engine [data-engine-settings]");
  await expect(page.locator("#set-engine-path")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-modal")).toBeHidden();
  await page.click("#xp-engine .switch");
  await expect(page.locator("#xp-evalbar")).toBeHidden();
  await expect(page.locator("#xp-right th.xp-ev-col")).toBeHidden(); // no Engine column without the engine

  // One that answers what we tell it to
  const asked = [];
  let answer = {};
  const e4 = [["e2e4", "e4"], ["e7e5", "e5"], ["g1f3", "Nf3"]].map(([uci, san]) => ({ uci, san }));
  await page.route("**/api/engine/live**", (route) => {
    const body = route.request().postDataJSON();
    asked.push(route.request().url().endsWith("stop") ? "stop" : `${body.start ? "start" : "ask"} ${body.fen.split(" ")[1]}`);
    return route.fulfill({ json: answer });
  });
  answer = { available: true, name: "Stockfish 99", done: false, depth: 21, target: 26, lines: [{ cp: 34, mate: null, pv: e4 }, { cp: null, mate: -3, pv: [{ uci: "a2a3", san: "a3" }] }] };
  await page.keyboard.press("l"); // also with the switch focused
  await expect(page.locator("#xp-engine-info")).toHaveText("+0.3Stockfish 99 · depth 21 of 26");
  // Its three best moves have their evaluation in the table's Engine column
  await expect(page.locator("#xp-right th.xp-ev-col")).toBeVisible();
  await expect(page.locator('#xp-right td[data-ev="e2e4"]')).toHaveText("+0.3");
  await expect(page.locator("#xp-engine .xp-pv").nth(1)).toContainText("#−3");
  await expect(page.locator("#xp-evalbar")).toBeVisible();
  await expect.poll(() => asked.filter((a) => a === "ask w").length).toBeGreaterThan(1);
  expect(asked[0]).toBe("start w");
  // An answer changes its own part of the page only
  await page.evaluate(() => { document.querySelector("#xp-right .xp-pane").dataset.same = "1"; });
  answer = { ...answer, depth: 22, done: true };
  await expect(page.locator("#xp-engine-info")).toContainText("depth 22 · finished");
  await expect(page.locator("#xp-right [data-same]")).toHaveCount(1);
  const before = asked.length;
  await page.waitForTimeout(800);
  expect(asked.length).toBe(before); // finished: nothing left to ask

  // A line's move plays everything up to it, and the engine follows
  answer = { available: true, name: "Stockfish 99", elsewhere: true };
  await page.click('[data-pv="0 2"]');
  await expect(page.locator("#xp-line [data-ply]")).toHaveText(["e4", "e5", "Nf3"]);
  await expect(page.locator("#xp-engine-info")).toContainText("In use in another window");
  expect(asked.at(-1)).toBe("start b");
  answer = { available: true, name: "Stockfish 99", done: true, depth: 9, lines: [{ cp: -20, mate: null, pv: [{ uci: "b8c6", san: "Nc6" }] }] };
  await page.click("#xp-engine [data-engine-take]");
  await expect(page.locator("#xp-engine-info")).toContainText("−0.2");

  // Leaving the page stops it, coming back starts it again, and switching it off clears it
  await page.click("#nav-stats");
  await expect.poll(() => asked.at(-1)).toBe("stop");
  await page.click("#nav-explorer");
  await expect.poll(() => asked.at(-1)).toBe("start b");
  await page.click("#xp-engine .switch");
  await expect.poll(() => asked.at(-1)).toBe("stop");
  await expect(page.locator("#xp-engine .xp-pv")).toHaveCount(0);
  await expect(page.locator("#xp-engine-info")).toHaveText("");
});

test("explorer: opened from a drill, it doesn't give the rest of the line away", async ({ app: page }) => {
  await page.click("#nav-openings");
  await page.evaluate(() => window.app.startQueue());
  await page.waitForFunction(() => window.app.currentDetail?.kind === "opening" && window.app.drillState !== "loading");
  const lines = await page.evaluate(() => {
    const app = window.app;
    const out = [];
    const open = app.openInExplorer;
    app.openInExplorer = (line, at, side, start, back) => out.push([line.length, at, side, back]);
    app.currentNode = getNodeAtPly(app.currentDetail.tree, 4);
    app.openCurrentInExplorer();
    app.drillState = "completed";
    app.openCurrentInExplorer();
    app.openInExplorer = open;
    return { out, plies: app.currentDetail.mainline_plies };
  });
  expect(lines.out).toEqual([[4, 4, "White", "openings"], [lines.plies, 4, "White", "openings"]]);
});

test("explorer: a finished drill opens there, and goes on where you left it", async ({ app: page }) => {
  test.slow(); // an import and two drills
  await page.click("#nav-databases");
  await importReference(page);
  await expect(page.locator("#refdb-section tbody tr")).toHaveCount(1, { timeout: 20_000 });
  for (const [kind, nav] of [["drills", "#nav-drills"], ["openings", "#nav-openings"]]) {
    await page.click(nav);
    await page.evaluate(() => window.app.startQueue());
    await page.waitForFunction((opening) => window.app.currentDetail && (window.app.currentDetail.kind === "opening") === opening
      && window.app.drillState !== "loading", kind === "openings");
    if (await page.locator("#btn-drill-now").isVisible()) await page.click("#btn-drill-now"); // a new line is shown first
    await expect(page.locator("#btn-explore")).toBeHidden(); // not while the answer is still open
    await page.evaluate(() => window.app.actionShowAnswer());
    await page.waitForFunction(() => window.app.drillState === "completed");
    const drill = () => page.evaluate(() => [window.app.currentRow.id, window.app.currentNode.fen, window.app.drillState]);
    const before = await drill();
    await page.click("#btn-explore");
    await expect(page.locator("#page-explorer")).toHaveClass(/active/);
    await page.waitForFunction(() => window.app.xp.data && !window.app.xp.loading);
    expect(await page.evaluate(() => window.app.xp.data.fen.split(" ").slice(0, 4))).toEqual(before[1].split(" ").slice(0, 4));
    if (kind === "drills") {
      // It starts from the exercise's position, with that game's move numbers
      const start = await page.evaluate(() => window.app.currentDetail.tree.fen);
      await page.keyboard.press("Home");
      await page.waitForFunction((fen) => window.app.xp.data.fen === fen, start);
      await expect(page.locator(".xp-opening h2")).toHaveText("Set-up position");
      await expect(page.locator("#xp-line .xp-no").first()).toHaveText(new RegExp(`^${start.split(" ")[5]}`));
      await page.click("#xp-return");
    } else await page.keyboard.press("x");
    await expect(page.locator("#page-drills")).toHaveClass(/active/);
    expect(await drill()).toEqual(before);
    await expect(page.locator("#btn-next")).toBeVisible();
  }
  // Clear goes back to the start of the game, and there's no drill to return to from the menu
  await page.click("#nav-explorer");
  await expect(page.locator("#xp-return")).toBeHidden();
  await page.click("#xp-clear");
  await expect(page.locator(".xp-opening h2")).toHaveText("Start position");
});

test("explorer: a search that ends late doesn't change the line opened since", async ({ app: page }) => {
  await page.click("#nav-databases");
  await importReference(page);
  await expect(page.locator("#refdb-section tbody tr")).toHaveCount(1, { timeout: 20_000 });
  await page.click("#nav-explorer");
  await page.waitForFunction(() => window.app.xp.data && !window.app.xp.loading);
  // 1. d4 is still being searched when 1. e4 e5 is opened from another page
  let finish;
  const search = new Promise((r) => { finish = r; });
  let late;
  await page.route("**/api/explore?*", async (route) => {
    const data = await (await route.fetch()).json();
    if (data.path[0]?.san === "d4") late = data;
    await route.fulfill({ json: { ...data, search: data.path[0]?.san === "d4" } });
  });
  await page.route("**/api/explore/search", async (route) => {
    await search;
    await route.fulfill({ json: { ...late, search: false } });
  });
  const asked = page.waitForRequest("**/api/explore/search");
  await page.evaluate(() => window.app.openInExplorer([{ uci: "d2d4", san: "d4" }], 1, "White"));
  await asked;
  await page.click("#nav-drills");
  let load;
  const answer = new Promise((r) => { load = r; });
  await page.route("**/api/refdb", async (route) => { await answer; await route.continue(); });
  await page.evaluate(() => window.app.openInExplorer([{ uci: "e2e4", san: "e4" }, { uci: "e7e5", san: "e5" }], 2, "White"));
  const ended = page.waitForResponse("**/api/explore/search");
  finish();
  await ended;
  await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
  expect(await page.evaluate(() => window.app.xp.line.map((m) => m.san))).toEqual(["e4", "e5"]);
  load();
  await expect(page.locator("#xp-line [data-ply]")).toHaveText(["e4", "e5"]);
});

test("explorer: popularity only shows where there are enough games to compare", async ({ app: page }) => {
  const shown = await page.evaluate(() => {
    const app = window.app;
    // `n` games in each of `periods` periods (from 1985 on), all rated 2200-2399 on average
    const at = (n, periods) => {
      const cells = Array.from({ length: periods }, (_, i) => [(2 * 17 + 8 + i) * 3, n]).flat();
      app.xp.data = { fen: "8/8/8/8/8/8/8/8 w - - 0 1", legal: {}, path: [], moves: [{ uci: "e2e4", san: "e4", cells, ratings: {} }], ended: [], top: [[], [], []], games: {}, opening: null };
      const el = document.createElement("div");
      el.innerHTML = app._xpPositionHtml();
      return [
        el.querySelectorAll(".xp-pop-card .xp-lg-svg").length,
        el.querySelectorAll(".xp-pop-card h3").length === 1 && el.querySelector(".xp-pop-card h3")?.textContent === "Popularity by year" ? 1 : 0,
      ];
    };
    app.xp.current = { games: 1000 };
    return [at(5, 9), at(20, 2), at(20, 3)];
  });
  // 45 games, but no more than 5 in any period; two periods; three periods (one rating band: by year only)
  expect(shown).toEqual([[0, 0], [0, 0], [1, 1]]);
});

// ------------------------------------------------------------- the Games page
const gameMoves = (page) => page.evaluate(() => window.app.gv.open.game.mainline_plies);
const shownMove = (page) => page.evaluate(() => window.app.gv.open.node.san);

test("games: stepping on while a note is being saved leaves the other notes alone", async ({ app: page }) => {
  await page.click("#nav-viewer");
  await expect(page.locator("#gv-note")).toHaveValue(/Test fixture/);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  expect(await shownMove(page)).toBe("e5");
  const saved = [];
  await page.route("**/api/games/edit", async (route) => {
    saved.push(route.request().postDataJSON().op.text);
    await new Promise((ok) => setTimeout(ok, 500));
    await route.continue();
  });
  await page.locator("#gv-note").fill("Mine");
  await page.keyboard.press("Escape");
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("#gv-note")).toHaveValue("King's pawn.");
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("#gv-saved")).toHaveText("Saved");
  expect(saved).toEqual(["Mine"]);
  expect(await page.evaluate(() => window.app.gv.open.undo.length)).toBe(1);
});

test("games: play through, add moves, notes and marks, undo, and find it all again", async ({ app: page }) => {
  await page.click("#nav-viewer");
  await expect(page.locator(".gv-game")).toHaveCount(2);
  await expect(page.locator("#gv-title")).toContainText("Morphy, Paul – Duke Karl and Count Isouard");
  await expect(page.locator(".gv-intro")).toContainText("Test fixture");
  await expect(page.locator("#gv-note")).toHaveValue(/Test fixture/);

  // Through the game; a move played on the board that's in the game only goes on
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#gv-note")).toHaveValue("King's pawn.");
  expect(await page.evaluate(() => window.app.gvBoard.arrows)).toMatchObject([{ from: "g1", to: "f3" }]);
  await page.evaluate(() => window.app.gvBoard.onMove("e7e5", "e5"));
  expect(await shownMove(page)).toBe("e5");
  await expect(page.locator("#gv-undo")).toBeDisabled();

  // A new one starts a side line, and can become the main one
  await page.evaluate(() => window.app.gvBoard.onMove("f1c4", "Bc4"));
  await expect(page.locator("#gv-saved")).toHaveText("Saved");
  await expect(page.locator("#gv-moves .sl-row").first()).toContainText("2.Bc4");
  await expect(page.locator(".toast").last()).toContainText("side line");
  await page.keyboard.press("Shift+ArrowUp");
  await expect(page.locator("#gv-moves .mv-btn.active")).not.toContainText("Bc4");
  await page.keyboard.press("Shift+ArrowDown");
  await expect(page.locator("#gv-moves .mv-btn.active")).toContainText("Bc4");
  // Two marks, the second while the first is still being saved
  await page.route("**/api/games/edit", async (route) => { await new Promise((ok) => setTimeout(ok, 600)); await route.continue(); }, { times: 1 });
  await page.click('#gv-marks [data-mark="1"]');
  await page.click('#gv-marks [data-mark="14"]');
  await expect(page.locator("#gv-moves .mv-btn.active")).toHaveText("2.Bc4 ! ⩲");
  await page.click('#gv-marks [data-mark="5"]');
  await expect(page.locator("#gv-moves .mv-btn.active")).toHaveText("2.Bc4 !? ⩲");
  await page.click("[data-tool=up]");
  await expect.poll(() => gameMoves(page)).toBe(3);

  // A note is saved while you write, and typing on doesn't lose the place
  await page.locator("#gv-note").pressSequentially("The bishop's");
  await expect(page.locator("#gv-moves .mv-crow", { hasText: "The bishop's" })).toBeVisible();
  await page.locator("#gv-note").pressSequentially(" game");
  await page.keyboard.press("Escape");
  await expect(page.locator("#gv-moves .mv-crow", { hasText: "The bishop's game" })).toBeVisible();
  await expect(page.locator("#gv-note")).toHaveValue("The bishop's game");

  // Undo step by step, and forward again
  await expect(page.locator("#gv-saved")).toHaveText("Saved");
  await page.keyboard.press("Control+z");
  await expect(page.locator("#gv-moves")).not.toContainText("The bishop");
  await page.keyboard.press("Control+z");
  await expect.poll(() => gameMoves(page)).toBe(33);
  await page.keyboard.press("Control+y");
  await expect.poll(() => gameMoves(page)).toBe(3);
  await page.keyboard.press("Delete");
  await expect.poll(() => gameMoves(page)).toBe(33);
  await expect(page.locator("#gv-moves")).not.toContainText("Bc4 !?");

  // The other game, then everything as it was left, also after a reload
  await page.locator("#gv-note").fill("Kept when I go on");
  await page.locator(".gv-game").nth(1).click();
  await expect(page.locator("#gv-title")).toContainText("Patzer");
  await page.reload();
  await page.waitForFunction(() => window.app?.state && !window.app._starting);
  await page.click("#nav-viewer");
  await expect(page.locator("#gv-title")).toContainText("Patzer");
  await page.locator("#gv-find").fill("morphy 1858");
  await page.keyboard.press("Enter");
  await expect(page.locator("#gv-title")).toContainText("Morphy");
  await expect(page.locator("#gv-moves .mv-crow", { hasText: "Kept when I go on" })).toBeVisible();
});

test("games: from the Library, and on to Guess the Move", async ({ app: page }) => {
  await page.click("#nav-databases");
  await page.locator('tr[data-book="Master_Games"] .lib-name').click();
  await expect(page.locator("#page-viewer")).toBeVisible();
  await expect(page.locator("#gv-book")).toHaveValue("game/Master_Games");
  await page.locator(".gv-game").nth(1).click();
  await expect(page.locator("#gv-title")).toContainText("Patzer");
  await page.click("#gv-guess");
  await expect.poll(() => page.evaluate(() => [window.app.trainerMode, window.app.currentRow?.players])).toEqual(["games", "Patzer – Victor"]);
});

test("games: a game changed in another window isn't overwritten", async ({ app: page }) => {
  await page.click("#nav-viewer");
  await expect(page.locator("#gv-title")).toContainText("Morphy");
  await page.keyboard.press("ArrowRight");
  await page.evaluate(async () => {
    const { id, base } = window.app.gv.open;
    await apiPost("/api/games/edit", { id, base, op: { type: "note", path: [0], text: "From the laptop" } });
  });
  await page.click('#gv-marks [data-mark="3"]');
  await expect(page.locator(".toast").last()).toContainText("changed somewhere else");
  await expect(page.locator("#gv-note")).toHaveValue("From the laptop");
  await page.click('#gv-marks [data-mark="3"]');
  await expect(page.locator("#gv-moves .mv-btn.active")).toHaveText("e4 !!");
});

test("games: sort and filter by any field, and choose which fields show", async ({ app: page }) => {
  await page.click("#nav-viewer");
  const rows = page.locator("#gv-rows .gv-game");
  const first = () => rows.first().getAttribute("data-game");
  await expect(rows).toHaveCount(2);
  const morphy = await first();
  await expect(rows.first()).toContainText("Philidor Defense");
  // Low to high, the other way, and back to the book's order
  await page.click("[data-sort=white]");
  await expect(page.locator('#gv-heads th[aria-sort="ascending"]')).toHaveText("White");
  expect(await first()).toBe(morphy);
  await page.click("[data-sort=white]");
  expect(await first()).not.toBe(morphy);
  await page.click("[data-sort=white]");
  await expect(page.locator("#gv-heads th[aria-sort]")).toHaveCount(0);
  await page.click("[data-sort=date]"); // the latest first
  expect(await first()).not.toBe(morphy);

  await page.locator("[data-filter=date]").pressSequentially("1850-1900");
  await expect(rows).toHaveCount(1);
  await expect(page.locator("#gv-meta")).toHaveText("1 of 2 games");
  await expect(page.locator("[data-filter=date]")).toBeFocused();
  await page.locator("[data-filter=result]").selectOption("0-1");
  await expect(page.locator(".gv-none")).toHaveText("No games match.");
  await page.click("#gv-clear");
  await expect(rows).toHaveCount(2);
  await page.locator("[data-filter=moves]").fill(">10");
  await expect(rows).toHaveCount(1);
  await page.click("#gv-clear");

  // Another field as a column, kept for next time; taking it away takes its filter away
  await page.click("#gv-columns");
  await page.locator("#gv-columns-pop input[value=annotator]").check();
  await page.keyboard.press("Escape");
  await page.locator("[data-filter=annotator]").fill("fixture");
  await expect(rows).toHaveCount(1);
  await page.reload();
  await page.waitForFunction(() => window.app?.state && !window.app._starting);
  await page.click("#nav-viewer");
  await page.locator("[data-filter=annotator]").fill("fixture");
  await page.click("#gv-columns");
  await page.locator("#gv-columns-pop input[value=annotator]").uncheck();
  await expect(rows).toHaveCount(2);

  // Up and down go to the start and the end of a game chosen with the mouse, side lines with Shift
  await rows.first().click();
  await expect(rows.first()).toHaveClass(/is-open/);
  await page.keyboard.press("ArrowDown");
  expect(await page.evaluate(() => [window.app.gv.open.node.children.length, window.app.gv.open.node.ply > 2])).toEqual([0, true]);
  await page.keyboard.press("ArrowUp");
  expect(await page.evaluate(() => window.app.gv.open.node.ply)).toBe(0);
  await expect(rows.first()).toHaveClass(/is-open/);
  // In the list itself, with the keyboard, they go through the games
  await rows.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toHaveClass(/is-open/);
  // There and back before the other one has loaded: the last choice counts
  await page.route("**/api/games/view/**", async (route) => { await new Promise((ok) => setTimeout(ok, 500)); await route.continue(); }, { times: 1 });
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(900);
  await expect(rows.nth(1)).toHaveClass(/is-open/);
});

test("games: what is typed in a filter", async ({ app: page }) => {
  const passes = (kind, value, typed, side = "White") => page.evaluate(([k, v, t, s]) => gvPasses(k, v, t, { side: s }), [kind, value, typed, side]);
  for (const [kind, value, typed, expected] of [
    ["number", "1800", "1800", true], ["number", "1801", "1800", false], ["number", "1801", "1800+", true], ["number", "", "<1800", false],
    ["number", "1500", "1500-1800", true], ["number", "1900", "1500-1800", false], ["number", "1800", ">=1800", true], ["number", "9.2", "9.2", true],
    ["date", "2026-08-03", "2026-08", true], ["date", "2026-08-03", "2026.8", false], ["date", "2015", "2010-2019", true], ["date", "2020-01-01", "2010-2019", false],
    ["date", "1949-05", "<1950", true], ["date", "2019-05", ">2019", false], ["date", "2020-01", ">2019", true], ["date", "", "<1950", false], ["date", "2010-06", ">=2010", true], ["date", "2010-06", "<=2010", true], ["date", "2011-01", "<=2010", false], ["date", "2021", "2020+", true],
    ["text", "Löwenthal, Johann", "johann low", true], ["text", undefined, "x", false], ["result", "1-0", "won", true], ["result", "0-1", "lost", true], ["result", "1/2-1/2", "lost", false],
  ]) expect(await passes(kind, value, typed), `${kind} ${value} ${typed}`).toBe(expected);
  expect(await passes("result", "1-0", "won", "")).toBe(false);
  expect(await page.evaluate(() => ["TimeControl", "UTCDate", "ChapterURL", "ECO"].map((t) => gvTagName(t)))).toEqual(["Time control", "UTC date", "Chapter URL", "ECO"]);
});

test("games: see, change, add and remove a game's details", async ({ app: page }) => {
  await page.click("#nav-viewer");
  await page.click("[data-details]");
  const dlg = page.locator("dialog.lib-dialog");
  await expect(dlg.locator("[data-tag=White]")).toHaveValue("Morphy, Paul");
  await expect(dlg.locator("[data-tag=Date]")).toHaveValue("1858");
  await dlg.locator("[data-tag=Date]").fill("some day");
  await dlg.locator("button[type=submit]").click();
  await expect(dlg.locator(".lib-error")).toContainText("some day isn't a date");
  await dlg.locator("[data-tag=Date]").fill("1858-11-02");
  await dlg.locator("[data-tag=WhiteElo]").fill("2690");
  await dlg.locator("[data-new]").fill("Venue");
  await page.keyboard.press("Enter");
  await page.keyboard.type("The opera");
  await dlg.locator("button[type=submit]").click();
  await expect(dlg).toHaveCount(0);
  await expect(page.locator("#gv-title")).toContainText("Morphy, Paul 2690");
  await expect(page.locator("#gv-title")).toContainText("1858-11-02");
  await expect(page.locator("#gv-rows .gv-game").first()).toContainText("2690");

  // The new field can be searched and shown
  await page.locator("#gv-find").fill("opera");
  await expect(page.locator("#gv-rows .gv-game")).toHaveCount(1);
  await page.click("#gv-columns");
  await page.locator("#gv-columns-pop input[value=Venue]").check();
  await expect(page.locator("#gv-rows .gv-game")).toContainText("The opera");
  await page.keyboard.press("Escape");

  await page.click("[data-details]");
  await dlg.locator(".gv-tag", { hasText: "Venue" }).locator("[data-remove]").click();
  await dlg.locator("button[type=submit]").click();
  await expect(dlg).toHaveCount(0);
  await expect(page.locator("#gv-rows")).toContainText("No games match.");
  await page.click("#gv-undo");
  await expect(page.locator("#gv-rows .gv-game")).toContainText("The opera");
});

test("games: the Explorer pane follows the board, and its moves can be played", async ({ app: page }) => {
  await page.click("#nav-viewer");
  await expect(page.locator("#gv-tree-body")).toContainText("No database yet");
  await page.click("#nav-databases");
  await importReference(page);
  await expect(page.locator("#refdb-section tbody tr")).toHaveCount(1, { timeout: 20_000 });
  await page.click("#nav-viewer");
  const body = page.locator("#gv-tree-body");
  await expect(body.locator("tr[data-uci=e2e4]")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(body.locator("h3")).toContainText("King's Pawn");
  // Hovering shows the move on the board; one of the game's own is only gone to
  await body.locator("tr[data-uci=e7e5]").hover();
  expect(await page.evaluate(() => window.app.gvBoard.arrows.at(-1))).toMatchObject({ from: "e7", to: "e5" });
  await body.locator("tr[data-uci=e7e5]").click();
  expect(await shownMove(page)).toBe("e5");
  await expect(page.locator("#gv-undo")).toBeDisabled();
  // The tree, and the same choice on the Explorer page
  await page.keyboard.press("Home");
  await page.click('#gv-tree [data-xp-view="tree"]');
  await expect(body.locator(".xp-card").first()).toBeVisible();
  await page.locator("#gv-band").selectOption("4");
  await expect.poll(() => page.evaluate(() => [window.app.xp.view, window.app.xp.band])).toEqual(["tree", 4]);
  await page.locator("#gv-band").selectOption("0");
  await page.keyboard.press("ArrowRight");
  await page.click("#gv-explore");
  await expect(page.locator("#xp-return")).toHaveText("Back to the game");
  await expect(page.locator("#xp-right .xp-opening")).toContainText("King's Pawn");
  expect(await page.evaluate(() => [window.app.xp.line.slice(0, 3).map((m) => m.san), window.app.xp.at])).toEqual([["e4", "e5", "Nf3"], 1]);
  await page.click("#xp-return");
  await expect(page.locator("#gv-title")).toContainText("Morphy");
  expect(await shownMove(page)).toBe("e4");
  // Its colours follow the side at the bottom
  await page.click("#gv-flip");
  expect(await page.evaluate(() => window.app.gvXp.xp.side)).toBe("black");
  expect(await page.evaluate(() => window.app.xp.side)).toBe("white");
});

test("games: the lines between the panes move, and stay where you put them", async ({ app: page }) => {
  await page.click("#nav-viewer");
  await expect(page.locator("#gv-title")).toContainText("Morphy");
  const height = () => page.locator(".gv-list").evaluate((el) => Math.round(el.getBoundingClientRect().height));
  const before = await height();
  const line = await page.locator("[data-split=list]").boundingBox();
  await page.mouse.move(line.x + 200, line.y + 1);
  await page.mouse.down();
  await page.mouse.move(line.x + 200, line.y + 81, { steps: 4 });
  await page.mouse.up();
  expect(Math.abs((await height()) - before - 80)).toBeLessThan(4);
  await page.reload();
  await page.waitForFunction(() => window.app?.state && !window.app._starting);
  await page.click("#nav-viewer");
  expect(Math.abs((await height()) - before - 80)).toBeLessThan(4);

  // Also after the app starts again: it then has another address, for which the browser keeps nothing
  await page.locator('[data-sort="white"]').click();
  const other = page.locator(".gv-game").nth(1);
  const open = await other.getAttribute("data-game"); // the page opens it a moment after the click
  await page.waitForFunction((id) => window.app.gv.open && window.app.gv.open.id !== id, open);
  await other.click();
  const saved = () => page.evaluate(async () => (await (await fetch("/api/state")).json()).settings.games_page);
  await expect.poll(async () => (await saved()).game).toBe(open);
  const { revision } = await page.evaluate(() => window.app.state);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForFunction(() => window.app?.state && !window.app._starting);
  expect(await page.evaluate(() => window.app.state.revision)).toBe(revision); // other windows needn't look
  await page.click("#nav-viewer");
  expect(Math.abs((await height()) - before - 80)).toBeLessThan(4);
  await expect.poll(() => page.evaluate(() => window.app.gv.open?.id)).toBe(open);
  expect(await page.evaluate(() => window.app.gvList.sort)).toBe("white");
  await page.locator("[data-split=list]").dblclick();
  expect(Math.abs((await height()) - before)).toBeLessThan(2);

  // The notes too, and from the keyboard
  const note = () => page.locator(".gv-note").evaluate((el) => Math.round(el.getBoundingClientRect().height));
  const was = await note();
  const split = await page.locator("[data-split=note]").boundingBox();
  await page.mouse.move(split.x + 100, split.y + 1);
  await page.mouse.down();
  await page.mouse.move(split.x + 100, split.y - 79, { steps: 4 });
  await page.mouse.up();
  expect(Math.abs((await note()) - was - 80)).toBeLessThan(4);
  await page.locator("[data-split=note]").press("ArrowDown");
  expect(await note()).toBeLessThan(was + 80);
});

// Drag the line `name` by `dx`, `dy`, and say how far it went
async function dragLine(page, name, dx, dy = 0) {
  const line = page.locator(`[data-split="${name}"]`);
  const was = await line.boundingBox();
  const at = dy ? [was.x + 60, was.y + 1] : [was.x + 1, was.y + 200];
  await page.mouse.move(...at);
  await page.mouse.down();
  await page.mouse.move(at[0] + dx, at[1] + dy, { steps: 4 });
  await page.mouse.up();
  const now = await line.boundingBox();
  return Math.round(dy ? now.y - was.y : now.x - was.x);
}

test("panes: the lines on the other pages move too, and stay where you put them", async ({ app: page }) => {
  await page.setViewportSize({ width: 1500, height: 900 });
  const board = () => page.locator("#chess-board").evaluate((el) => el.getBoundingClientRect().width);
  const at = async (name) => Math.round((await page.locator(`[data-split="${name}"]`).boundingBox()).x);

  await page.click("#nav-openings");
  // The board is fitted in the frame after the window or the page changes
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));
  const usual = { board: await at("board"), size: await board() };
  expect(Math.abs((await dragLine(page, "board", -200)) + 200)).toBeLessThan(4);
  await expect.poll(board).toBeLessThan(usual.size - 150); // the board follows its column
  const moved = { board: await at("board") };
  await page.click("#nav-drills");
  expect(await at("board")).toBe(moved.board); // one board, one place
  await page.click("#nav-stats");
  expect(Math.abs((await dragLine(page, "stats", 90)) - 90)).toBeLessThan(4);
  moved.stats = await at("stats");

  // After the app starts again it has another address, for which the browser keeps nothing
  const saved = () => page.evaluate(async () => Object.keys((await (await fetch("/api/state")).json()).settings.pane_sizes).sort());
  await expect.poll(saved).toEqual(["board", "stats"]);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForFunction(() => window.app?.state && !window.app._starting);
  await page.click("#nav-openings");
  expect(Math.abs((await at("board")) - moved.board)).toBeLessThan(2);
  await page.click("#nav-stats");
  expect(Math.abs((await at("stats")) - moved.stats)).toBeLessThan(2);

  // A double click puts one back, and the others stay
  await page.click("#nav-openings");
  await page.locator('[data-split="board"]').dblclick();
  await expect.poll(board).toBe(usual.size);
  expect(await at("board")).toBe(usual.board);
  await expect.poll(saved).toEqual(["stats"]);
});

test("panes: the solution and the list share their column as you like, and focus mode has its own width", async ({ app: page }) => {
  await page.setViewportSize({ width: 1500, height: 950 });
  await expect(page.locator('[data-split="solution"]')).toBeHidden(); // no solution yet
  await page.evaluate(() => window.app.showPage("drills"));
  await page.click("#btn-answer");
  await expect(page.locator("#variation-card")).toBeVisible();
  const line = page.locator('[data-split="solution"]');
  const before = await line.boundingBox();
  await dragLine(page, "solution", 0, 120);
  expect(Math.abs((await line.boundingBox()).y - before.y - 120)).toBeLessThan(4);
  await line.press("ArrowUp");
  expect((await line.boundingBox()).y).toBeLessThan(before.y + 115);
  await page.click("#btn-var-toggle"); // folded, the solution has nothing to resize
  await expect(line).toBeHidden();
  await page.click("#btn-var-toggle");

  await page.evaluate(() => window.app.toggleZenMode(true));
  await expect(page.locator('[data-split="board"]')).toBeHidden();
  expect(Math.abs((await dragLine(page, "focus", -150)) + 150)).toBeLessThan(4);
  await page.evaluate(() => window.app.toggleZenMode(false));
  await expect(page.locator('[data-split="focus"]')).toBeHidden();
});

test("panes: in a low window a double click brings the board back to its usual size", async ({ app: page }) => {
  await page.setViewportSize({ width: 1500, height: 600 });
  await page.click("#nav-openings");
  const board = () => page.locator("#chess-board").evaluate((el) => el.getBoundingClientRect().width);
  const fitted = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));
  await fitted();
  const usual = await board();
  await dragLine(page, "board", -700); // the buttons under so small a board take a second row
  await expect.poll(board).toBeLessThan(usual - 150);
  await page.locator('[data-split="board"]').dblclick();
  await fitted();
  expect(await board()).toBe(usual);
});

test("panes: in the book editor the chapters and the board can be resized, and the moves always keep some room", async ({ app: page }) => {
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.evaluate(() => window.app.openBookEditor("repertoire", window.app.state.openings[0].db_name));
  await expect(page.locator("#bk-list .bk-chapter, #bk-list .qg-tile").first()).toBeVisible();
  expect(Math.abs((await dragLine(page, "toc", 60)) - 60)).toBeLessThan(4);
  expect(Math.abs((await dragLine(page, "left", 40)) - 40)).toBeLessThan(4); // under the pointer, though the chapters come first
  await dragLine(page, "toc", 800);
  await dragLine(page, "left", 900);
  expect((await page.locator(".gv-side").boundingBox()).width).toBeGreaterThan(200);
});

test("games: the engine's look at a game is kept, and its lines can be added", async ({ app: page }) => {
  await page.click("#nav-viewer");
  await page.locator(".gv-game").nth(1).click();
  await expect(page.locator("#gv-title")).toContainText("Patzer");
  await page.click("#gv-analyze");
  await expect(page.locator("#gv-analysis-info")).toContainText("No engine found");

  // An engine that likes 2. e4 and sees the mate
  const asked = [];
  const line = (...moves) => moves.map(([uci, san]) => ({ uci, san }));
  const all = [
    { cp: 30, mate: null, depth: 20, pv: line(["e2e4", "e4"]) }, { cp: -60, mate: null, depth: 20, pv: line(["e7e5", "e5"]) },
    { cp: -60, mate: null, depth: 20, pv: line(["e2e4", "e4"], ["d7d5", "d5"]) }, { cp: null, mate: -1, depth: 20, pv: line(["d8h4", "Qh4#"]) },
    { cp: -10000, mate: null, over: "0-1" },
  ];
  let count = 2;
  await page.route("**/api/game/analysis**", (route) => {
    asked.push(route.request().url().endsWith("stop") ? "stop" : route.request().postDataJSON());
    return route.fulfill({ json: { available: true, done: count === 5, total: 5, count, evals: all.map((ev, i) => (i < count ? ev : null)) } });
  });
  await page.click("#gv-analyze");
  await expect(page.locator("#gv-analysis-info")).toContainText("Analyzing to depth 18… 2/5");
  await expect(page.locator("#gv-analyze")).toHaveText("Stop");
  count = 5;
  await expect(page.locator("#gv-analyze")).toHaveText("Analyze to depth 24");
  expect(asked[0]).toMatchObject({ lines: true, depth: 18, start: true });
  const slips = page.locator("#gv-slips");
  await expect(slips).toHaveText("White??1?0?!1Black??0?0?!0");
  await expect(slips.locator("button:disabled")).toHaveCount(4);
  await expect(page.locator("#gv-graph .eg-mark.inaccuracy")).toHaveCount(1);
  await expect(page.locator("#gv-moves .mv-eval.is-blunder")).toHaveText("#−1");
  await expect(page.locator("#gv-graph .eg-mark.blunder")).toHaveCount(1);

  // A count goes to its move. The graph shows the move under the pointer over itself
  const hud = page.locator("#hover-hud");
  await slips.getByRole("button", { name: "1 blunder by White" }).click();
  await expect(page.locator("#gv-moves .mv-btn.active")).toContainText("g4");
  await page.locator("#gv-graph").hover();
  await expect(hud).toContainText("−0.6");
  expect(await hud.evaluate((el) => el.offsetWidth)).toBeLessThan(150); // no wider than what it says
  expect(await hud.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThan((await page.locator("#gv-graph").boundingBox()).y);
  await page.keyboard.press("Home");

  // The kept evaluation shows without the engine; clicking its line puts it in the game
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#gv-engine-info")).toHaveText("−0.6Saved · depth 20");
  await expect(page.locator("#gv-evalbar")).toBeVisible();
  // Next to a narrow board, a line goes on below instead of being cut off mid-move
  const cut = await page.evaluate(() => {
    const pv = document.querySelector("#gv-engine .xp-pv");
    const [first] = pv.querySelectorAll(":scope > span");
    for (let i = 0; i < 9; i++) pv.append(first.cloneNode(true));
    pv.style.width = "180px";
    const { right } = pv.getBoundingClientRect();
    const over = [...pv.querySelectorAll(":scope > span")].filter((el) => el.getBoundingClientRect().right > right + 1).length;
    pv.style.width = "";
    pv.querySelectorAll(":scope > span:nth-of-type(n+3)").forEach((el) => el.remove());
    return over;
  });
  expect(cut).toBe(0);
  await page.click('#gv-engine [data-pv="0 1"]');
  await expect(page.locator("#gv-moves .sl-row")).toHaveText("2.e4d5");
  expect(await shownMove(page)).toBe("d5");

  // So does the live engine: there's one Stockfish at a time
  count = 3;
  await page.click("#gv-analyze");
  await expect(page.locator("#gv-analyze")).toHaveText("Stop");
  await page.click("#gv-engine .switch");
  await expect(page.locator("#gv-analyze")).toHaveText("Analyze the rest");
  await expect.poll(() => asked.at(-1)).toBe("stop");
  await page.click("#gv-engine .switch");

  // Leaving stops an analysis under way
  await page.click("#gv-analyze");
  await expect(page.locator("#gv-analyze")).toHaveText("Stop");
  await page.click("#nav-stats");
  await expect.poll(() => asked.at(-1)).toBe("stop");
});

test("drills: the Today card counts every kind of new card, and Focus mode says the same as the top bar", async ({ app: page }) => {
  const seen = await page.evaluate(() => {
    const a = window.app;
    a._training().adaptive = false;
    const [one, two] = a.state.exercises;
    Object.assign(one, { state: "due", status: "solved" });
    Object.assign(two, { state: "new", status: "", personal: true });
    Object.assign(a.state.training.limits.exercise, { started: 1, seconds: 60, timed: true });
    Object.assign(a.state.training.limits.personal, { cap: 2, started: 1, recommended: 2, seconds: 60, timed: true });
    // The Review button shows only what's due
    document.getElementById("filter-status").value = "due";
    a.filtered = a._computeFilteredQueue();
    a.renderSummary();
    const read = () => ({
      bar: document.getElementById("today-text").textContent,
      focus: document.getElementById("zen-session-text").textContent,
      card: JSON.parse(document.getElementById("today-pill").dataset.hud),
    });
    const timed = read();
    a.state.training.limits.personal.timed = false;
    a.renderSummary();
    return { timed, untimed: read() };
  });
  expect(seen.timed.focus).toBe(seen.timed.bar);
  expect(seen.timed.bar).toMatch(/[1-9]\d* new · ~\d+ min$/);
  expect(seen.timed.card.footLeft).toBe("2 new started today");
  expect(seen.timed.card.note).toContain("1 from Game mistakes");
  // No guess while one of the kinds has never been timed
  expect(seen.untimed.bar).not.toContain("min");
});

test("drills: a wrong first move says what it did to the card and what to do next", async ({ app: page }) => {
  await page.evaluate(() => window.app.loadExercise(window.app.state.exercises[1]));
  await expect(page.locator("#btn-restart")).toHaveAttribute("title", /hint you already used/);
  await clickMove(page, await wrongMove(page));
  await expect(page.locator("#feedback-box")).toContainText("Counted as Again: back in");
  await expect(page.locator("#feedback-box")).toContainText("Try again, or show the answer.");
  await expect(page.locator("#btn-restart")).toHaveAttribute("title", /ungraded/);
});

test("a book's popup says when you'll have started all of it, at today's limit", async ({ app: page }) => {
  const finish = await page.evaluate(() => {
    const a = window.app;
    a._training().adaptive = false;
    a.state.settings.new_per_day = 5;
    a.state.study_day = "2026-12-27";
    a.state.training.limits.exercise.started = 2;
    const fresh = (n) => Array.from({ length: n }, () => ({ kind: "exercise", state: "new" }));
    const days = [3, 4, 13, 14].map((n) => a._finish(fresh(n)).date);
    a.state.settings.new_per_day = 0;
    return { days, off: a._finish(fresh(3)), none: a._finish([]) };
  });
  const day = (y, m, d, year) => page.evaluate(([t, yr]) => new Date(t).toLocaleDateString([], { day: "numeric", month: "short", ...(yr ? { year: "numeric" } : {}) }),
    [new Date(y, m, d, 12).getTime(), year]);
  expect(finish.days).toEqual(["today", await day(2026, 11, 28), await day(2026, 11, 29), await day(2026, 11, 30)]);
  expect([finish.off, finish.none]).toEqual([null, null]);
});

test("guess the move: the strip counts the games of the list, and a level score has no sign", async ({ app: page }) => {
  await page.click("#nav-games");
  const seen = await page.evaluate(() => {
    const a = window.app;
    a.state.games.push({ ...a.state.games[0], id: "one-of-mine", mine: true, db_label: "My games" });
    a.renderQueueTable();
    const move = { san: "h6", uci: "h7h6", mover_cp: -4 };
    return {
      strip: JSON.parse(document.getElementById("memory-strip").dataset.hud).badge,
      games: a.state.games.filter((g) => !g.mine).length,
      text: a._gameEngineText({ move, game: move }, { yoursOnly: true }),
    };
  });
  expect(seen.strip).toBe(`${seen.games} game${seen.games === 1 ? "" : "s"}`);
  expect(seen.text).toBe("Engine, for you: h6 0.0.");
});

test("library: a book switched off doesn't show its size as cards you've started", async ({ app: page }) => {
  const cell = await page.evaluate(() => {
    const a = window.app;
    const html = a._bookRowHtml({ name: "x.pgn", kind: "exercise", display_name: "X", off: true, count: 12, cards: [] }, true);
    const table = document.createElement("table");
    table.innerHTML = html;
    return table.querySelector("td.num").textContent;
  });
  expect(cell).toBe("–/12");
});

test("stats: a mistake you repeat says what you played, not the answer, and a click practises it ungraded", async ({ app: page }) => {
  await page.click("#nav-stats");
  await expect(page.locator("#insights .repeats")).toContainText("None in the last 30 days.");
  const id = await page.evaluate(() => {
    const a = window.app;
    const ex = a.state.exercises[1];
    const row = { total: 10, clean: 5, hint: 3, miss: 2 };
    Object.assign(a.statsData.insights[30], {
      groups: { All: { current: row, previous: {} }, "Book exercises": { current: row, previous: {} } },
      sources: [{ group: "Book exercises", db: ex.db_name, label: ex.db_label, side: "", chapter: ex.event, current: row, previous: {} }],
      mistakes: [{ id: ex.id, ply: 0, count: 4, helped: 1, since: 0, played: [{ san: "Ra2", count: 2 }, { san: "Kf1", count: 1 }] }],
    });
    a._renderInsights();
    return ex.id;
  });
  const row = page.locator(".repeat-row");
  await expect(row).toContainText("4×");
  await expect(row).toContainText("move 1");
  await expect(row).toContainText("played Ra2, Kf1");
  await row.hover();
  await expect(page.locator("#hover-hud")).toContainText("Needed help");
  await expect(page.locator("#hover-hud")).toContainText("Not yet");
  for (const name of ["Clean recall", "Assisted", "Missed"]) {
    await expect(page.locator("#insights th", { hasText: name })).toHaveAttribute("title", /.+/);
  }
  await row.click();
  await page.waitForFunction((x) => window.app.currentRow?.id === x && window.app.study?.replay, id);
  await expect(page.locator("#study-chips .study-chip.is-ungraded")).toHaveText("Ungraded");
});

test("stats: zooming out makes the activity squares smaller, not bigger", async ({ app: page }) => {
  await page.click("#nav-stats");
  await expect(page.locator("#stats-activity-heatmap .hm-anki")).toBeVisible();
  for (const size of [{ width: 2000, height: 1190 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size);
    const cells = await page.evaluate(() => [0.75, 0.9, 1].map((zoom) => {
      document.documentElement.style.setProperty("--ui-scale", zoom);
      window.app._fitActivityHeatmap();
      return parseInt(document.querySelector("#stats-activity-heatmap .hm-anki").style.getPropertyValue("--hm-cell"), 10);
    }));
    expect(cells).toEqual([...cells].sort((a, b) => a - b));
    expect(cells[0]).toBeLessThan(cells[2]);
  }
});

test("games: a narrow list leaves out Event and ECO rather than cut off the last fields", async ({ app: page }) => {
  await page.setViewportSize({ width: 1900, height: 900 });
  await page.click("#nav-viewer");
  await expect(page.locator("#gv-heads [data-col=event]")).toBeVisible();
  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(page.locator("#gv-heads [data-col=event]")).toHaveCount(0);
  await expect(page.locator("#gv-heads [data-col=opening]")).toBeVisible();
  expect(await page.locator("#gv-games").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.click("#gv-columns");
  await expect(page.locator("#gv-columns-pop p")).toContainText("Event");
  // Fields you picked yourself all stay
  await page.locator("#gv-columns-pop input[value=round]").check();
  await expect(page.locator("#gv-heads [data-col=event]")).toHaveCount(1);
});
