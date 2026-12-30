// Focused Playwright E2E tests for Explorer overhaul (Issue #5):
// transposition-aware gaps + '+ Reply', sortable table + Score ± avg + 1-9 hotkeys,
// side-by-side popularity line graphs, Model Games filters/undated sort, compact
// 1-line Tree memory overlay, and temporary Guess the Move + Save to a book.
import { test, expect } from "./fixtures.mjs";

function makeCells(bandCounts) {
  // bandCounts: [[band, period, w, b, d], ...]
  const out = [];
  for (const [band, period, w, b, d] of bandCounts) {
    const base = (band * 17 + period) * 3;
    if (w) out.push(base, w);
    if (b) out.push(base + 1, b);
    if (d) out.push(base + 2, d);
  }
  return out;
}

function sampleExplorerPayload(lineIds) {
  // Position after 1. e4 e5 2. Nf3 Nc6 3. Bb5 (Black to move, White repertoire in sample_books)
  return {
    db: "masters",
    start: "",
    fen: "r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3",
    path: [
      { uci: "e2e4", san: "e4" },
      { uci: "e7e5", san: "e5" },
      { uci: "g1f3", san: "Nf3" },
      { uci: "b8c6", san: "Nc6" },
      { uci: "f1b5", san: "Bb5" },
    ],
    opening: { eco: "C60", name: "Ruy Lopez" },
    check: null,
    legal: { a7a6: "a6", g8f6: "Nf6", f8c5: "Bc5", d7d6: "d6", f7f5: "f5" },
    moves: [
      {
        uci: "a7a6",
        san: "a6",
        cells: makeCells([
          [2, 8, 2500, 1500, 2000], [3, 13, 3000, 1800, 2200], [4, 15, 2200, 1200, 1600],
        ]),
        ratings: { 6: 2280, 10: 2480, 14: 2660 },
      },
      {
        uci: "g8f6",
        san: "Nf6",
        cells: makeCells([
          [2, 8, 1200, 900, 1400], [3, 13, 1800, 1200, 2000], [4, 15, 1600, 1000, 2400],
        ]),
        ratings: { 6: 2290, 10: 2510, 14: 2710 },
      },
      {
        uci: "f8c5",
        san: "Bc5",
        cells: makeCells([
          [2, 8, 800, 600, 500], [3, 13, 700, 500, 400], [4, 15, 450, 300, 250],
        ]),
        ratings: { 6: 2260, 10: 2450, 14: 2630 },
      },
      {
        uci: "d7d6",
        san: "d6",
        cells: makeCells([
          [2, 8, 600, 400, 400], [3, 13, 500, 350, 350], [4, 15, 300, 200, 200],
        ]),
        ratings: { 6: 2250, 10: 2440, 14: 2620 },
      },
      {
        uci: "f7f5",
        san: "f5",
        cells: makeCells([[3, 15, 24, 6, 7]]), // 37 games -> low sample (< 50)
        ratings: { 11: 2460 },
      },
    ],
    ended: [],
    top: [[10, 11, 12, 13], [11, 12, 13], [12, 13]],
    games: {
      10: { id: 10, white: "Undated, Bug", black: "Bot, Two", white_elo: 2886, black_elo: 2886, event: "TRE 2026 TC G09", year: 0, month: 0, day: 0, result: "1-0", plies: 70 },
      11: { id: 11, white: "Carlsen, Magnus", black: "Caruana, Fabiano", white_elo: 2850, black_elo: 2820, event: "Norway Chess", year: 2018, month: 6, day: 2, result: "1-0", plies: 84 },
      12: { id: 12, white: "Nakamura, Hikaru", black: "Carlsen, Magnus", white_elo: 2815, black_elo: 2835, event: "Clutch Chess", year: 2025, month: 5, day: 10, result: "0-1", plies: 108 },
      13: { id: 13, white: "Anand, Viswanathan", black: "Kramnik, Vladimir", white_elo: 2790, black_elo: 2785, event: "Tata Steel", year: 2022, month: 1, day: 20, result: "1/2-1/2", plies: 62 },
    },
    search: false,
    yours: {
      White: {
        lines: lineIds,
        moves: {
          a7a6: { lines: [lineIds[0]], direct: true, ready: true, you: [3, 1, 1] },
          g8f6: { lines: lineIds.slice(1), direct: true, ready: true, you: [2, 2, 1] },
        },
        via: {
          // d6 transposes via O-O (1-ply forced) -> NOT a gap!
          d7d6: { san: ["O-O"], uci: ["e1g1"], forced: true, share: 1.0, lines: [lineIds[0]] },
          // Bc5 only transposes 40% of the time -> STILL a gap!
          f8c5: { san: ["c3", "Nf6"], uci: ["c2c3", "g8f6"], forced: false, share: 0.4, lines: [lineIds[0]] },
        },
      },
      Black: { lines: [], moves: {}, via: {} },
    },
  };
}

async function setupMockedExplorer(page) {
  await page.waitForFunction(() => Boolean(window.app?.state?.openings?.length));
  const lineIds = await page.evaluate(() => window.app.state.openings.filter((o) => o.side === "White").map((o) => o.id));
  const payload = sampleExplorerPayload(lineIds);
  const playedRequests = [];

  await page.route("**/api/refdb", (route) => route.fulfill({
    json: {
      databases: [{ id: "masters", name: "Masters", games: 250000, size: 120_000_000, imported: 1700000000, seconds: 10, source: "masters.pgn", outdated: false }],
      import: null,
    },
  }));
  await page.route("**/api/explore?*", (route) => {
    const url = new URL(route.request().url());
    playedRequests.push(url.searchParams.get("moves") || "");
    route.fulfill({ json: payload });
  });
  await page.route("**/api/explore/tree?*", (route) => route.fulfill({
    json: {
      lines: [
        { uci: "a7a6", san: "a6", result: [7700, 4500, 5800], n: 18000, share: 0.48, book: ["White"], lines: { White: [lineIds[0]] }, ready: ["White"], kids: [] },
        { uci: "f8c5", san: "Bc5", result: [1950, 1400, 1150], n: 4500, share: 0.12, book: [], lines: {}, ready: [], kids: [] },
        {
          uci: "d7d6", san: "d6", result: [1400, 950, 950], n: 3300, share: 0.09, book: [], lines: {}, ready: [],
          via: { White: { san: ["O-O"], uci: ["e1g1"], forced: true, share: 1.0, lines: [lineIds[0]] } },
          kids: [],
        },
      ],
    },
  }));
  await page.route("**/api/explore/game?*", (route) => route.fulfill({
    json: {
      id: 12,
      white: "Nakamura, Hikaru",
      black: "Carlsen, Magnus",
      white_elo: 2815,
      black_elo: 2835,
      event: "Clutch Chess",
      site: "Saint Louis",
      round: "5",
      year: 2025,
      month: 5,
      day: 10,
      result: "0-1",
      moves: ["e2e4", "e7e5", "g1f3", "b8c6", "f1b5", "a7a6"],
      san: ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6"],
      fens: [
        "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
        "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
        "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2",
        "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3",
        "r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3",
        "r1bqkbnr/1ppp1ppp/p1n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4",
      ],
      checks: [null, null, null, null, null, null, null],
      at: 5,
    },
  }));

  await page.click("#nav-explorer");
  await expect(page.locator(".xp-moves tbody tr")).toHaveCount(5);
  await page.evaluate(() => {
    window.app.xp.at = window.app.xp.data.path.length;
    window.app._renderExplorer();
  });
  return { lineIds, playedRequests };
}

test("explorer overhaul: gaps/via, sorting, Score ± avg, 1-9 keys, line graphs, model games, and tree", async ({ app: page }) => {
  const { playedRequests } = await setupMockedExplorer(page);

  // 1. Transposition-aware gaps: Bc5 (40% via -> gap) gets '+ Reply', d6 (forced via -> covered) gets 'via O-O'
  expect(await page.locator('tr[data-uci="f8c5"] .xp-reply-btn').innerText()).toBe("+ Reply");
  await expect(page.locator('tr[data-uci="d7d6"] .xp-via')).toHaveText("via O-O");
  await expect(page.locator(".xp-rep")).toContainText("Biggest gap: 3…Bc5");

  // 2. Low-sample move (< 50 games) shows dashed chip and 'n=37', and sorts last by Score ± avg
  await expect(page.locator('tr[data-uci="f7f5"] .xp-delta')).toHaveText("n=37");
  await expect(page.locator('tr[data-uci="f7f5"] .xp-chip')).toHaveClass(/is-few/);
  await page.click('button[data-xp-sort="score"]');
  const firstMoveByScore = await page.locator(".xp-moves tbody tr").first().locator(".xp-move").innerText();
  const lastMoveByScore = await page.locator(".xp-moves tbody tr").last().locator(".xp-move").innerText();
  expect(firstMoveByScore).not.toBe("f5");
  expect(lastMoveByScore).toBe("f5");

  // Reset sort to Games; 1-9 hotkey must NOT fire while #xp-type input is focused
  await page.click('button[data-xp-sort="games"]');
  const beforeInputCalls = playedRequests.length;
  await page.locator("#xp-type").focus();
  await page.keyboard.press("1");
  expect(playedRequests.length).toBe(beforeInputCalls);
  await page.locator("#xp-type").fill("");
  await page.locator("#xp-type").blur();

  // Key '1' plays the top visible move (a6) when focus is outside text inputs
  const beforeCalls = playedRequests.length;
  await page.keyboard.press("1");
  await expect.poll(() => playedRequests.length).toBeGreaterThan(beforeCalls);
  expect(playedRequests[playedRequests.length - 1]).toContain("a7a6");

  // 3. Side-by-side popularity line graphs render two SVG graphs
  await expect(page.locator(".xp-pop-card .xp-lg-svg")).toHaveCount(2);

  // 4. Model Games: undated game (TRE 2026) drops below dated games; Result filter and Newest sort work
  const firstWhite = await page.locator(".xp-games tbody tr").first().locator("td").first().innerText();
  expect(firstWhite).toContain("Carlsen, Magnus");
  const lastWhite = await page.locator(".xp-games tbody tr").last().locator("td").first().innerText();
  expect(lastWhite).toContain("Undated, Bug");

  await page.click('button[data-xp-gres="0-1"]');
  await expect(page.locator(".xp-games tbody tr")).toHaveCount(1);
  await expect(page.locator(".xp-games tbody tr").first()).toContainText("Nakamura, Hikaru");
  await page.click('button[data-xp-gres="all"]');
  await page.click('button[data-xp-gsort="newest"]');
  await expect(page.locator(".xp-games tbody tr").first()).toContainText("2025");

  // 5. Compact 1-line Tree view: Memory toggle, gap '+ Reply', and 'via O-O' card
  await page.click('[data-xp-view="tree"]');
  await expect(page.locator(".xp-tree-bar")).toContainText("Colour by");
  expect(await page.locator(".xp-card.is-gap .xp-card-reply").innerText()).toMatch(/^\+( Reply)?$/);
  await expect(page.locator(".xp-card.is-via")).toContainText("via O-O");

  // 6. Clicking '+ Reply' in Tree opens the repertoire book editor at 3. Bb5 and adds 3... Bc5
  await page.locator(".xp-card.is-gap .xp-card-reply").click();
  await expect(page.locator("#page-viewer")).toBeVisible();
  expect(await page.evaluate(() => window.app.activePage)).toBe("book");
  await expect.poll(() => page.evaluate(() => window.app.gv.open?.node?.uci)).toBe("f8c5");

  // 7. Docked Explorer '+ Reply' in the Book Editor must open book editor on FirzanApp (not shadow gvXp.activePage)
  await page.click('#gv-tree [data-xp-view="moves"]');
  const dockedReply = page.locator("#gv-tree-body .xp-reply-btn").first();
  await expect(dockedReply).toBeVisible();
  await dockedReply.click();
  expect(await page.evaluate(() => window.app.activePage)).toBe("book");
  expect(await page.evaluate(() => Object.prototype.hasOwnProperty.call(window.app.gvXp, "activePage"))).toBe(false);
});

test("explorer: the popularity graphs space their labels evenly, share one scale, and single out a move", async ({ app: page }) => {
  await setupMockedExplorer(page);
  await page.setViewportSize({ width: 1600, height: 900 });
  const cards = page.locator(".xp-pop-card");
  await expect(cards.locator(".xp-lg-svg")).toHaveCount(2);

  for (const zoom of [0.75, 1]) {
    await page.evaluate((z) => window.app.applyUiScale(z, false, false), zoom);
    const graphs = await cards.evaluateAll((els) => els.map((card) => {
      const middle = (el) => { const r = el.getBoundingClientRect(); return (r.left + r.right) / 2; };
      const plot = card.querySelector(".xp-lg-plot").getBoundingClientRect();
      const labels = [...card.querySelectorAll(".xp-lg-x")];
      return {
        texts: labels.map((el) => el.textContent),
        at: labels.map((el) => (middle(el) - plot.left) / plot.width),
        scale: [...card.querySelectorAll(".xp-lg-y")].map((el) => el.textContent),
      };
    }));
    expect(graphs.map((g) => g.texts)).toEqual([["1950", "1975", "2000", "2025"], ["<2200", "2200", "2400", "2600+"]]);
    for (const { at } of graphs) at.forEach((x, i) => expect(x).toBeCloseTo(i / 3, 2));
    expect(graphs[0].scale).toEqual(graphs[1].scale);
  }

  // Pointing at a move's label fades the other moves, in both graphs
  await cards.first().locator('.xp-lg-lbl[data-xp-move="1"]').hover();
  for (const card of [cards.first(), cards.last()]) {
    await expect(card.locator('.xp-lg-svg [data-xp-move="0"]')).toHaveCSS("opacity", "0.18");
    await expect(card.locator('.xp-lg-svg [data-xp-move="1"]')).toHaveCSS("opacity", "1");
  }
});

test("explorer: the board's usual width is the same in a small window with a large zoom, and its buttons leave the engine its place", async ({ app: page }) => {
  await setupMockedExplorer(page);
  await page.setViewportSize({ width: 1010, height: 900 });
  await page.evaluate(() => window.app.applyUiScale(1.5, false, false));
  const share = () => page.evaluate(() => document.querySelector(".xp-left").getBoundingClientRect().width / document.getElementById("xp-grid").getBoundingClientRect().width);
  await expect(page.locator(".xp-left")).toBeVisible();
  expect(await share()).toBeCloseTo(0.44, 2);
  await page.setViewportSize({ width: 1600, height: 600 });
  const below = () => page.evaluate(() => document.querySelector(".xp-left").getBoundingClientRect().bottom - document.getElementById("xp-engine").getBoundingClientRect().bottom);
  await expect.poll(below).toBeGreaterThanOrEqual(0);
  // Also with the board as narrow as it goes
  await page.setViewportSize({ width: 1400, height: 620 });
  await page.evaluate(() => document.getElementById("xp-grid").style.setProperty("--split-explorer", "22%"));
  await expect.poll(share).toBeLessThan(0.4);
  await expect.poll(below).toBeGreaterThanOrEqual(0);
});

test("explorer: labels of popularity lines that end close together stay in order and apart", async ({ app: page }) => {
  // xpPlaceLabels is a global of the page's scripts
  const placed = await page.evaluate(() => [[50, 52, 10], [97, 96, 95, 94], [1, 0]].map((ys) =>
    // eslint-disable-next-line no-undef
    xpPlaceLabels(ys.map((y) => ({ y })), 2, 98, 18).map((l) => [l.y, l.at])));
  expect(placed).toEqual([
    [[10, 10], [50, 42], [52, 60]],
    [[94, 44], [95, 62], [96, 80], [97, 98]],
    [[0, 2], [1, 20]],
  ]);
});

test("games: the arrow of a move you point at in the Explorer goes with its position", async ({ app: page }) => {
  await setupMockedExplorer(page);
  await page.click("#nav-viewer");
  await page.locator(".gv-game").first().click();
  await page.evaluate(() => {
    window.app._xpSave({ view: "moves" });
    window.app._gvShow(window.app.gv.open.tree);
  });
  const row = page.locator('#gv-tree-body tr[data-uci="a7a6"]');
  await expect(row).toBeVisible();
  const arrows = () => page.evaluate(() => window.app.gvBoard.arrows.filter((a) => a.color === "var(--accent)").map((a) => a.from + a.to));

  // The mocked rows are Black's moves, so the first position where one can be pointed at is after a White move
  await page.keyboard.press("ArrowRight");
  await expect(row).toBeVisible();
  await row.hover();
  await expect.poll(arrows).toEqual(["a7a6"]);

  // The next position takes its time to be looked up: the old rows are still there, but not their arrows
  let answer;
  const waiting = new Promise((ok) => { answer = ok; });
  const holdRoute = async (route) => {
    await waiting;
    await route.fallback();
  };
  await page.route("**/api/explore?*", holdRoute);
  await page.keyboard.press("ArrowRight");
  expect(await arrows()).toEqual([]);
  await page.locator('#gv-tree-body tr[data-uci="d7d6"]').hover();
  expect(await arrows()).toEqual([]);
  // Leaving Games mid-fetch and returning cleanly resets loading state so hover arrows work again
  await page.click("#nav-stats");
  expect(await page.evaluate(() => window.app.gvXp.xp.loading)).toBe(false);
  answer();
  await page.unroute("**/api/explore?*", holdRoute);
  await page.click("#nav-viewer");
  await expect(row).toBeVisible();
  await page.evaluate(() => window.app._gvShow(window.app.gv.open.tree.children[0]));
  await expect.poll(() => page.evaluate(() => window.app.gvXp.xp.loading)).toBe(false);
  await row.hover();
  await expect.poll(arrows).toEqual(["a7a6"]);
});

test("explorer overhaul: temporary Guess the Move keeps active game on Save to a book and shows Temporary chip", async ({ app: page }) => {
  await setupMockedExplorer(page);
  const recordCalls = [];
  const analysisCalls = [];
  await page.route("**/api/game/record", (route) => {
    recordCalls.push(route.request().postDataJSON());
    route.fulfill({ json: {} });
  });
  await page.route("**/api/game/analysis", (route) => {
    analysisCalls.push(route.request().postDataJSON());
    route.fulfill({ json: { available: false } });
  });
  await page.route("**/api/explore/game-detail?*", (route) => route.fulfill({
    json: {
      id: "temp:12",
      kind: "game",
      temporary: true,
      db_label: "Explorer (unsaved)",
      players: "Nakamura, Hikaru – Carlsen, Magnus",
      white: "Nakamura, Hikaru",
      black: "Carlsen, Magnus",
      event: "Clutch Chess",
      year: "2025",
      result: "0-1",
      mainline_plies: 4,
      pgn: '[Event "Clutch Chess"]\n[White "Nakamura, Hikaru"]\n[Black "Carlsen, Magnus"]\n[Result "0-1"]\n\n1. e4 e5 2. Nf3 Nc6 0-1\n',
      repertoire_exit: { White: null, Black: null },
      tree: {
        nid: 1, ply: 0, fullmove: 1, turn: "w", san: "", uci: "", move_label: "", is_mainline: true,
        fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        legal: { e2e4: "e4" },
        children: [{
          nid: 2, ply: 1, fullmove: 1, turn: "b", san: "e4", uci: "e2e4", move_label: "1. e4", is_mainline: true,
          fen: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
          legal: { e7e5: "e5" },
          children: [{
            nid: 3, ply: 2, fullmove: 2, turn: "w", san: "e5", uci: "e7e5", move_label: "1... e5", is_mainline: true,
            fen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
            legal: { g1f3: "Nf3" },
            children: [{
              nid: 4, ply: 3, fullmove: 2, turn: "b", san: "Nf3", uci: "g1f3", move_label: "2. Nf3", is_mainline: true,
              fen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2",
              legal: { b8c6: "Nc6" },
              children: [{
                nid: 5, ply: 4, fullmove: 3, turn: "w", san: "Nc6", uci: "b8c6", move_label: "2... Nc6", is_mainline: true,
                fen: "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3",
                legal: {},
                children: [],
              }],
            }],
          }],
        }],
      },
    },
  }));

  // Open Nakamura–Carlsen model game
  await page.locator(".xp-games tbody tr", { hasText: "Nakamura, Hikaru" }).click();
  await expect(page.locator("[data-xp-close-game]")).toHaveText("← Explorer");
  await expect(page.locator("[data-xp-guess]")).toBeVisible();
  await expect(page.locator("[data-xp-save-game]")).toBeVisible();

  // Launch temporary Guess the Move from here
  await page.click("[data-xp-guess]");
  await page.waitForFunction(() => window.app.isGamesMode() && window.app.currentDetail?.temporary === true);
  // Temporary badge must be visible (not hidden by hide-in-games)
  await expect(page.locator("#study-chips")).toBeVisible();
  await expect(page.locator("#study-chips")).toContainText("Temporary");
  await expect(page.locator("#review-tools")).toContainText("Save to a book…");

  // Saving to a book mid-game must preserve the active temporary game and flip chip to "Saved"
  await page.locator("#review-tools button", { hasText: "Save to a book…" }).click();
  await expect(page.locator("dialog[open]")).toBeVisible();
  await page.locator("dialog[open] select[name='target']").selectOption("__new__");
  await page.locator("dialog[open] input[name='title']").fill("Saved Explorer Test");
  await page.locator("dialog[open] button[type='submit']").click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(page.locator("#study-chips")).toContainText("Saved");
  expect(await page.evaluate(() => window.app.currentDetail?.id)).toBe("temp:12");

  // Reveal the remaining move and step the opponent's final reply -> must NOT call /api/game/record or /api/game/analysis
  await page.keyboard.press("s");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.app.drillState === "completed");
  expect(recordCalls).toEqual([]);
  expect(analysisCalls).toEqual([]);
});

test("explorer overhaul: Drill N due at start position preserves due line scope", async ({ app: page }) => {
  await setupMockedExplorer(page);
  // Mark one White opening line as due so Tree shows "1 line due" + "Drill 1 due" even at start (at=0)
  await page.evaluate(() => {
    const whiteLines = window.app.state.openings.filter((o) => o.side === "White");
    whiteLines[0].state = "due";
    whiteLines[0].status = "solved";
    whiteLines[0].stability = 2;
    whiteLines[0].stability_text = "2d";
    for (let i = 1; i < whiteLines.length; i++) whiteLines[i].state = "new";
    window.app.xp.at = 0;
    window.app.xp.view = "tree";
    window.app._renderExplorer();
  });
  const drillDueBtn = page.locator("[data-xp-drill-due]");
  await expect(drillDueBtn).toBeVisible();
  await drillDueBtn.click();
  await page.waitForFunction(() => window.app.isOpeningMode());
  await expect(page.locator("#line-scope")).toBeVisible();
  await expect(page.locator("#line-scope")).toContainText("1 due line");
});

test("explorer: hovered move and stale engine arrows never persist onto the next position", async ({ app: page }) => {
  await setupMockedExplorer(page);
  const arrows = () => page.evaluate(() => window.app.xpBoard.arrows.map((a) => a.from + a.to));
  const rowA6 = page.locator('#page-explorer .xp-moves tr[data-uci="a7a6"]');
  await rowA6.hover();
  await expect.poll(arrows).toEqual(["a7a6"]);

  // Record every arrow list ever passed to xpBoard.show() so even a single-frame flash is caught
  await page.evaluate(() => {
    window.__shownArrows = [];
    const orig = window.app.xpBoard.show.bind(window.app.xpBoard);
    window.app.xpBoard.show = (opts) => {
      window.__shownArrows.push((opts.arrows || []).map((a) => a.from + a.to));
      return orig(opts);
    };
    // Simulate Stockfish having a cached best move for the previous position
    window.app.xpEngine.on = true;
    window.app.xpEngine.fen = window.app.xp.data.fen;
    window.app.xpEngine.found = {
      available: true,
      done: true,
      name: "Stockfish",
      depth: 18,
      lines: [{ cp: 20, pv: [{ uci: "a7a6", san: "a6" }] }],
    };
  });

  // Delay the next position (after 3...a6) where a7 is now empty and only White moves are legal
  let release;
  const waiting = new Promise((ok) => { release = ok; });
  await page.route("**/api/explore?*", async (route) => {
    await waiting;
    await route.fulfill({
      json: {
        db: "masters",
        start: "",
        fen: "r1bqkbnr/1ppp1ppp/p1n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4",
        path: [
          { uci: "e2e4", san: "e4" },
          { uci: "e7e5", san: "e5" },
          { uci: "g1f3", san: "Nf3" },
          { uci: "b8c6", san: "Nc6" },
          { uci: "f1b5", san: "Bb5" },
          { uci: "a7a6", san: "a6" },
        ],
        opening: { eco: "C70", name: "Ruy Lopez: Morphy Defense" },
        check: null,
        legal: { b5a4: "Ba4", b5c6: "Bxc6" },
        moves: [
          { uci: "b5a4", san: "Ba4", cells: makeCells([[3, 15, 400, 200, 400]]), ratings: { 11: 2520 } },
          { uci: "b5c6", san: "Bxc6", cells: makeCells([[3, 15, 100, 60, 140]]), ratings: { 11: 2480 } },
        ],
        ended: [],
        top: [[], [], []],
        games: {},
        yours: { White: { lines: [], moves: {}, via: {} }, Black: { lines: [], moves: {}, via: {} } },
        search: false,
      },
    });
  });
  await page.route("**/api/engine/live", (route) => route.fulfill({ json: { available: false, error: "off" } }));

  await rowA6.click();
  // While loading, clicking cleared the hover arrow and hovering another stale row is ignored
  expect(await page.evaluate(() => window.app._xpHot)).toBeNull();
  await page.locator('#page-explorer .xp-moves tr[data-uci="d7d6"]').hover();
  expect(await page.evaluate(() => window.app._xpHot)).toBeNull();
  expect(await arrows()).not.toEqual(["d7d6"]);

  // Release the new position and verify a7a6 (now an empty square) was never drawn on show()
  release();
  const rowBa4 = page.locator('#page-explorer .xp-moves tr[data-uci="b5a4"]');
  await expect(rowBa4).toBeVisible();
  const shown = await page.evaluate(() => window.__shownArrows);
  expect(shown.length).toBeGreaterThan(0);
  for (const list of shown) {
    expect(list).not.toContain("a7a6");
    expect(list).not.toContain("d7d6");
  }
  expect(await arrows()).toEqual(["b5a4", "b5c6"]);
  expect(await page.locator("#xp-board .svg-overlay > g").count()).toBe(2);

  // Hovering a legal row after load completes still draws its single hover arrow cleanly
  await rowBa4.hover();
  await expect.poll(arrows).toEqual(["b5a4"]);
  expect(await page.locator("#xp-board .svg-overlay > g").count()).toBe(1);

  // Even if _xpHot holds an illegal move, _xpArrowList ignores it; stale or null engine FEN yields []
  const guardCheck = await page.evaluate(() => {
    window.app._xpHot = "a7a6";
    const list = window.app._xpArrowList().map((a) => a.from + a.to);
    window.app._xpHot = null;
    window.app.xpEngine.on = true;
    window.app.xpEngine.fen = "8/8/8/8/8/8/8/8 w - - 0 1";
    window.app.xpEngine.found = { available: true, lines: [{ cp: 10, pv: [{ uci: "a7a6", san: "a6" }] }] };
    const staleEngineArrow = window.app.xpEngine.arrow();
    // stop() clears fen & found; when both fen and host.fen() are null, arrow() must still return []
    window.app.xpEngine.stop();
    const stoppedFound = window.app.xpEngine.found;
    const origFen = window.app.xpEngine.host.fen;
    window.app.xpEngine.host.fen = () => null;
    window.app.xpEngine.found = { available: true, lines: [{ cp: 10, pv: [{ uci: "a7a6", san: "a6" }] }] };
    const nullFenArrow = window.app.xpEngine.arrow();
    window.app.xpEngine.host.fen = origFen;
    window.app.xpEngine.found = null;
    window.app.xpEngine.on = false;
    return { list, staleEngineArrow, stoppedFound, nullFenArrow };
  });
  expect(guardCheck.list).toEqual(["b5a4", "b5c6"]);
  expect(guardCheck.staleEngineArrow).toEqual([]);
  expect(guardCheck.stoppedFound).toBeNull();
  expect(guardCheck.nullFenArrow).toEqual([]);
});

test("board: piece reconciliation keeps unchanged SVG nodes, deduplicates overlays, and cleans drag drops", async ({ app: page }) => {
  await setupMockedExplorer(page);
  const check = await page.evaluate(() => {
    const b = window.app.xpBoard;
    const keepBefore = ["e1", "e8", "e4", "e5"].map((sq) => b._pieceEls[sq]);
    const overlayChildBefore = b.svgOverlay.firstElementChild;
    const hasOverlayBefore = Boolean(overlayChildBefore);

    // Redrawing overlay with identical arrows must not rebuild SVG child nodes
    b._renderOverlay();
    const overlayUnchanged = b.svgOverlay.firstElementChild === overlayChildBefore;

    // Advance by 3...a6: only a7/a6 change; all other piece DOM nodes stay identical
    const fenAfterA6 = "r1bqkbnr/1ppp1ppp/p1n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4";
    b.show({
      fen: fenAfterA6,
      flipped: false,
      interactive: true,
      legal: { b5a4: "Ba4", b5c6: "Bxc6", e1g1: "O-O" },
      lastMove: "a7a6",
      arrows: [{ from: "b5", to: "a4", color: "var(--accent)", width: 12, opacity: 0.8 }],
    });
    const keptIdentity = ["e1", "e8", "e4", "e5"].every((sq, i) => b._pieceEls[sq] === keepBefore[i]);
    const a7Gone = !b.pieceLayer.querySelector('.piece-node[data-sq="a7"]');
    const a6Count = b.pieceLayer.querySelectorAll('.piece-node[data-sq="a6"]').length;
    const overlayUpdated = b.svgOverlay.firstElementChild !== overlayChildBefore;

    // Normal capture drag (Bb5xc6): hides captured piece, snaps cleanly at scale 1 with empty transform,
    // and re-rendering the same FEN (e.g. failed async fetch) restores both pieces cleanly
    const origOnMove = b.onMove;
    b.onMove = () => {};
    const bishop = b._pieceEls.b5;
    const knight = b._pieceEls.c6;
    const rect = b.el.getBoundingClientRect();
    b._drag = { from: "b5", pieceEl: bishop, startX: 0, startY: 0, moved: true };
    bishop.classList.add("dragging");
    bishop.style.transform = "translate(40px, -40px) scale(1.06)";
    // Drop onto c6 (col 2, row 2)
    b._onPointerUp({ button: 0, clientX: rect.left + rect.width * (2.5 / 8), clientY: rect.top + rect.height * (2.5 / 8) });
    const captureSnapClean = bishop.style.transform === "" && bishop.style.left === "25%" && bishop.style.top === "25%"
      && bishop.dataset.dragged === "1" && knight.style.visibility === "hidden" && knight.dataset.captured === "1";
    // Same-FEN rollback restores both bishop on b5 and visible knight on c6
    b.show({ fen: fenAfterA6, flipped: false, interactive: true, legal: { b5a4: "Ba4", b5c6: "Bxc6" } });
    const rollbackClean = b._pieceEls.b5.style.left === "12.5%" && b._pieceEls.b5.style.top === "37.5%"
      && !b._pieceEls.b5.dataset.dragged && b._pieceEls.c6.style.visibility !== "hidden" && !b._pieceEls.c6.dataset.captured;
    b.onMove = origOnMove;

    // Flipping rebuilds pieces cleanly at mirrored coordinates
    b.flip();
    const flippedA6Left = b._pieceEls.a6.style.left;

    // Cancelling a promotion drag leaves the pawn cleanly at its origin square with empty transform
    b.show({
      fen: "8/4P3/8/8/8/8/8/4K2k w - - 0 1",
      flipped: false,
      interactive: true,
      legal: { e7e8q: "e8=Q", e7e8r: "e8=R", e7e8b: "e8=B", e7e8n: "e8=N" },
    });
    const pawn = b._pieceEls.e7;
    const origLeft = pawn.style.left;
    const origTop = pawn.style.top;
    b._drag = { from: "e7", pieceEl: pawn, startX: 0, startY: 0, moved: true };
    pawn.classList.add("dragging");
    pawn.style.transform = "translate(0px, -60px) scale(1.06)";
    // Drop onto e8 (col 4, row 0)
    b._onPointerUp({ button: 0, clientX: rect.left + rect.width * (4.5 / 8), clientY: rect.top + rect.height * (0.5 / 8) });
    const promoOpen = Boolean(b._promoEl);
    b._cancelPromotion();
    const promoClean = pawn.style.transform === "" && pawn.style.left === origLeft && pawn.style.top === origTop;

    return {
      hasOverlayBefore, overlayUnchanged, keptIdentity, a7Gone, a6Count, overlayUpdated,
      captureSnapClean, rollbackClean, flippedA6Left, promoOpen, promoClean,
    };
  });

  expect(check).toEqual({
    hasOverlayBefore: true,
    overlayUnchanged: true,
    keptIdentity: true,
    a7Gone: true,
    a6Count: 1,
    overlayUpdated: true,
    captureSnapClean: true,
    rollbackClean: true,
    flippedA6Left: "87.5%",
    promoOpen: true,
    promoClean: true,
  });
});
