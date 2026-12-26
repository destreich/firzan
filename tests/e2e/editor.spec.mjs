// The book editor (bookeditor.js), and adding games on the Games page
import { test, expect, solveCurrent } from "./fixtures.mjs";

const board = async (page, ...squares) => {
  for (const sq of squares) {
    const box = await page.locator(`#gv-board .sq[data-sq="${sq}"]`).boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  }
};
const play = async (page, ...moves) => {
  for (const uci of moves) {
    await board(page, uci.slice(0, 2), uci.slice(2, 4));
    await page.waitForFunction((m) => window.app.gv.open.node.uci === m, uci);
  }
};
const saved = (page) => expect(page.locator("#gv-saved")).toHaveText("Saved");
const openBook = async (page, kind) => {
  await page.click("#nav-databases");
  await page.locator(`tr[data-kind="${kind}"] .lib-name`).click();
  await expect(page.locator("#gv-title .bk-fields")).toBeVisible();
};
const progress = (page) => page.evaluate(() => window.app.state.exercises.map((e) => [e.id, e.attempts]));

test("editor: change an exercise, and its review history stays", async ({ app: page }) => {
  // One is solved first
  const id = await page.evaluate(() => {
    const { app } = window;
    const ex = app.state.exercises.find((e) => e.event === "Queen and king");
    app._openStatsItem({ kind: "exercise", id: ex.id });
    return ex.id;
  });
  await page.waitForFunction((want) => window.app.currentDetail?.id === want && window.app.drillState === "awaiting_first", id);
  await solveCurrent(page);
  await expect.poll(async () => (await progress(page)).find(([ex]) => ex === id)[1]).toBe(1);
  const before = await progress(page);
  await openBook(page, "exercise");
  await expect(page.locator("#bk-list h3")).toHaveCount(4);
  await page.locator("#bk-list .qg-tile", { hasText: "3" }).click();
  await expect(page.locator("#gv-title [data-field=Site]")).toHaveValue("3");

  // The queen stands somewhere else, and it's move 40
  await page.click('[data-bk="setup"]');
  const from = await page.locator('#gv-board .sq[data-sq="h1"]').boundingBox();
  const to = await page.locator('#gv-board .sq[data-sq="g1"]').boundingBox();
  await page.mouse.move(from.x + 10, from.y + 10);
  await page.mouse.down();
  await page.mouse.move(to.x + 10, to.y + 10, { steps: 3 });
  await page.mouse.up();
  await page.fill("#bk-setup [name=full]", "40");
  await page.press("#bk-setup [name=full]", "Enter");
  await expect(page.locator("#bk-setup [name=fen]")).toHaveValue("k7/8/1K6/8/8/8/8/6Q1 w - - 0 40");
  await page.click('[data-act="use"]');
  await expect(page.locator("#bk-foot")).toContainText("Now play the solution on the board");
  await play(page, "g1g8");
  await expect(page.locator("#gv-moves")).toContainText("40");
  await saved(page);

  // A question, and a chapter of its own
  await page.keyboard.press("Home");
  await page.locator("#gv-note").fill("White mates in one");
  await page.locator("#gv-title [data-field=Event]").selectOption("+");
  await page.locator(".lib-dialog input").fill("Mates");
  await page.click(".lib-dialog [type=submit]");
  await expect(page.locator("#bk-list h3").nth(2)).toContainText("Mates");

  // It's the same card, as it is now, on the Drills page
  await page.click("#bk-foot [data-drill]");
  await expect(page.locator("#page-drills")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.app.currentDetail?.tree.fen)).toBe("k7/8/1K6/8/8/8/8/6Q1 w - - 0 40");
  expect(await page.evaluate(() => window.app.currentRow.id)).toBe(id);
  expect(await page.evaluate(() => window.app.currentRow.event)).toBe("Mates");
  expect(await progress(page)).toEqual(before);
});

test("editor: a new exercise from a position, and where one in a game starts", async ({ app: page }) => {
  await openBook(page, "exercise");
  await page.click("#bk-new");
  await expect(page.locator("#gv-title [data-field=Site]")).toHaveValue("2"); // after 1, in its chapter
  await page.fill("#bk-setup [name=fen]", "nonsense");
  await page.press("#bk-setup [name=fen]", "Enter");
  await expect(page.locator(".bk-status")).toHaveText("That isn't a FEN");
  await page.click('[data-act="clear"]');
  await expect(page.locator('[data-act="use"]')).toBeDisabled();
  for (const [piece, square] of [["K", "g1"], ["k", "g8"], ["R", "a1"], ["p", "f7"], ["p", "g7"], ["p", "h7"]]) {
    await page.click(`[data-piece="${piece}"]`);
    await board(page, square);
  }
  await page.click('[data-act="use"]');
  await expect(page.locator("#bk-list .is-open")).toHaveClass(/is-bare/);
  await play(page, "a1a8");
  await expect(page.locator("#bk-list .is-open")).not.toHaveClass(/is-bare/);
  await expect(page.locator("#bk-foot")).toContainText("Not started yet");

  // Its popup says as much as any other's, also when it comes back after a look at another page
  const hud = page.locator("#hover-hud");
  const popup = () => expect.poll(async () => {
    await page.mouse.move(5, 5);
    await page.locator("#bk-list .is-open").hover();
    return hud.innerText();
  }).toContain("not started");
  await popup();
  await page.click('[data-bk="delete"]');
  await expect(page.locator("#bk-list [data-index]")).toHaveCount(4);
  await page.click("#nav-stats");
  await expect.poll(() => page.evaluate(() => window.app.state.exercises.length)).toBe(4);
  await page.evaluate(() => window.app.showPage("book"));
  await expect(page.locator("#gv-undo")).toBeEnabled();
  await page.keyboard.press("Control+z");
  await expect(page.locator("#bk-list [data-index]")).toHaveCount(5);
  await popup();

  // Deleted, and back again
  await page.click('[data-bk="delete"]');
  await expect(page.locator("#bk-list [data-index]")).toHaveCount(4);
  await page.locator(".toast.has-undo button").click();
  await expect(page.locator("#bk-list [data-index]")).toHaveCount(5);
  // The same from the list, on a right click
  await page.locator("#bk-list .is-open").click({ button: "right" });
  await page.click("#context-menu .ctx-danger");
  await expect(page.locator("#bk-list [data-index]")).toHaveCount(4);
  await page.locator("#bk-list [data-index]").first().click();
  await page.keyboard.press("Control+z");
  await expect(page.locator("#bk-list [data-index]")).toHaveCount(5);
  await expect(page.locator("#gv-moves")).toContainText("Ra8#");

  // The Sicilian's exercise starts after 4. Nxd4: a move earlier is another one
  await page.locator("#bk-list [data-index]", { hasText: "2" }).last().click();
  await expect(page.locator("#gv-moves .mv-start")).toHaveText("Exercise 2 starts here");
  await page.locator("#gv-moves .mv-btn", { hasText: "cxd4" }).click();
  await page.click('[data-tool="start"]');
  await expect(page.locator("#gv-moves .mv-start")).toHaveCount(2);
  await expect(page.locator("#bk-list [data-index]")).toHaveCount(6);
  await page.click('[data-tool="start"]');
  await expect(page.locator("#gv-moves .mv-start")).toHaveCount(1);
  await expect(page.locator("#bk-list [data-index]")).toHaveCount(5);

  // The other pages know about it
  await page.click('.nav-item[data-page="drills"]');
  await expect.poll(() => page.evaluate(() => window.app.state.exercises.length)).toBe(5);
});

test("editor: a repertoire's chapters and lines", async ({ app: page }) => {
  await openBook(page, "repertoire");
  await expect(page.locator("#bk-foot")).toContainText("2 lines · 0 started");
  await expect(page.locator("#gv-moves .bk-new")).toHaveCount(2);
  await page.click("#bk-new");
  await page.locator(".lib-dialog input").fill("W2 Italian Game");
  await page.click(".lib-dialog [type=submit]");
  await expect(page.locator(".bk-chapter")).toHaveCount(2);
  await play(page, "e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "g8f6", "d2d3");
  await page.locator("#gv-moves .mv-btn", { hasText: "Bc4" }).click();
  await play(page, "f8c5", "c2c3");
  await expect(page.locator("#bk-foot")).toContainText("2 lines · 0 started");
  await page.locator("#gv-title [data-field=Event]").fill("W2 Italian");
  await page.press("#gv-title [data-field=Event]", "Enter");
  await expect(page.locator(".bk-chapter.is-open")).toContainText("W2 Italian");
  await expect(page.locator(".bk-chapter.is-open")).not.toContainText("Game");
  await page.click("#bk-foot [data-drill]");
  await expect(page.locator("#line-scope")).toContainText("W2 Italian");
  expect(await page.evaluate(() => window.app.filtered.map((r) => r.event))).toEqual(["W2 Italian", "W2 Italian"]);

  // From a line on the Openings page to its moves in the book
  await page.evaluate(() => window.app.openContextMenu(300, 300, window.app.state.openings[0]));
  await page.click('#context-menu [data-act="edit"]');
  await expect(page.locator(".bk-chapter.is-open")).toContainText("W1 Ruy Lopez");
});

test("library: start an empty book in the editor", async ({ app: page }) => {
  await page.click("#nav-databases");
  await page.locator('[data-lib-add="exercise"]').click();
  await page.locator(".lib-dialog [name=title]").fill("From  scratch");
  await expect(page.locator(".lib-dialog [type=submit]")).toHaveText("Create empty");
  await page.click(".lib-dialog [type=submit]");
  await expect(page.locator("#bk-name")).toHaveText("From scratch");
  await expect(page.locator("#bk-setup")).toBeVisible();
  await page.click('[data-act="cancel"]');
  await expect(page.locator("#bk-list")).toContainText("No exercises yet.");
  await page.click("#bk-new");
  await page.click('[data-act="start"]');
  await page.click('[data-act="use"]');
  await page.waitForFunction(() => window.app.gv.book?.items.length === 1 && window.app.gv.open);
  await play(page, "e2e4", "e7e5");
  await expect(page.locator("#bk-foot")).toContainText("Not started yet");
  await page.click("#bk-back");
  await expect(page.locator("tr[data-book=From_scratch]")).toContainText("0/1");
});

test("games: a right click on a game that is still opening shows its menu", async ({ app: page }) => {
  await page.click("#nav-viewer");
  await expect(page.locator("#gv-title h2")).toBeVisible();
  await page.route("**/api/games/view/**", async (route) => {
    await new Promise((ok) => setTimeout(ok, 800));
    await route.continue();
  });
  const other = page.locator(".gv-game:not(.is-open)").first();
  await other.click();
  await other.click({ button: "right" });
  await expect(page.locator("#context-menu .ctx-danger", { hasText: "Delete game" })).toBeVisible();
});

test("games: enter a new one, and delete it", async ({ app: page }) => {
  await page.click("#nav-viewer");
  await page.click("#gv-new");
  const dlg = page.locator(".lib-dialog");
  await dlg.locator("[data-tag=White]").fill("Anna");
  await dlg.locator("[data-tag=Black]").fill("Bert");
  // Every field can be filled in at once, your own too
  await dlg.locator("[data-tag=WhiteElo]").fill("1850");
  await dlg.locator("[data-tag=Round]").fill("3");
  await dlg.locator("[data-tag=Result]").selectOption("1-0");
  await dlg.locator("[data-new]").fill("TimeControl");
  await page.keyboard.press("Enter");
  await page.keyboard.type("90+30");
  await dlg.locator("[data-tag=Date]").fill("someday");
  await dlg.locator("[type=submit]").click();
  await expect(dlg.locator(".lib-error")).toContainText("someday isn't a date"); // and nothing typed is lost
  await dlg.locator("[data-tag=Date]").fill("2026-12-5");
  await dlg.locator("[type=submit]").click();
  await expect(dlg).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => Object.fromEntries(window.app.gv.open.tags))).toMatchObject({
    White: "Anna", WhiteElo: "1850", Round: "3", Result: "1-0", TimeControl: "90+30", Date: "2026.12.05",
  });
  await expect(page.locator("#gv-title")).toContainText("Anna 1850 – Bert");
  await expect(page.locator(".gv-game")).toHaveCount(3);
  await play(page, "d2d4", "d7d5");
  await saved(page);
  // The editor keeps its own place
  await openBook(page, "exercise");
  await page.click("#nav-viewer");
  await expect(page.locator("#gv-title")).toContainText("Anna 1850 – Bert");
  await expect(page.locator("#gv-moves")).toContainText("d5");
  const games = page.locator(".gv-game");
  const order = () => page.evaluate(() => window.app.state.games.map((g) => [g.id, g.game_index]));
  const before = await order();
  await page.click("#gv-title [data-delete]");
  await expect(games).toHaveCount(2);
  await expect(page.locator("#gv-title")).not.toContainText("Anna");
  await saved(page);
  await page.locator(".toast.has-undo button").click();
  await expect(games).toHaveCount(3);
  await expect(page.locator("#gv-title")).toContainText("Anna 1850 – Bert");
  await expect(page.locator("#gv-moves")).toContainText("d5");
  expect(await order()).toEqual(before);
  await expect(page.locator("#gv-undo")).toBeDisabled();

  // Right-clicking games in the list; Ctrl+Z brings them back one after the other
  for (const left of [2, 1, 0]) {
    await games.last().click({ button: "right" });
    await page.locator("#context-menu .ctx-danger", { hasText: "Delete game" }).click();
    await expect(games).toHaveCount(left);
  }
  for (const back of [1, 2, 3]) {
    await page.keyboard.press("Control+z");
    await expect(games).toHaveCount(back);
    await expect(page.locator("#gv-title h2")).toBeVisible();
  }
  expect(await order()).toEqual(before);
});
