/**
 * Firzan: the Explorer page. A reference database (see refdb.js) position by position: the moves
 * played, how they scored, when they were popular, and the games.
 *
 * The server sends each move's games as cells: rating band x period x result (see explore.py). Every
 * figure on the page is added up from them here, through the same two filters, so they always agree.
 */

const XP_BANDS = [[0, "All"], [2, "2200+"], [3, "2400+"], [4, "2600+"]];
const XP_BAND_NAMES = ["Unrated", "Under 2200", "2200–2399", "2400–2599", "2600+"];
const XP_BAND_FLOOR = [0, 0, 2200, 2400, 2600];
const XP_ERAS = [[0, "All"], [1, "2010+"], [2, "2020+"]];
const XP_ERA_SINCE = [0, 2010, 2020];
const XP_ERA_PERIOD = [0, 13, 15]; // the first period of each era
const XP_PERIODS = 17; // 0 undated, 1 up to 1954, then five years each
const XP_FEW = 20; // below this a share says little, so the popularity graphs leave it out
const XP_GAP_SHARE = 0.05; // opponent moves played in >= 5% of games with no prepared reply
const XP_GAP_MIN_GAMES = 100; // minimum games for a gap on large databases (lowered when filtered/small)
const XP_VIA_MIN_SHARE = 0.70; // 2-ply conditional transpositions suppress gap warnings at >= 70% reply share
const XP_TOP_SHOWN = 10;
const XP_LINE_COLORS = ["#d8dde4", "#5b9bd5", "#dba35c", "#5ec49f"];
const XP_WDL_HEAD = `<span class="xp-wide">White / draw / Black</span><span class="xp-tight" title="White won, drawn, Black won">W/D/B</span>`;

// Spread the labels at the lines' ends so that none overlap, each as near to its own line as that allows
function xpPlaceLabels(items, minY, maxY, minGap) {
  const sorted = [...items].sort((a, b) => a.y - b.y);
  const groups = []; // labels that touch, spread around the middle of their lines
  sorted.forEach((it, i) => {
    groups.push({ sum: it.y - i * minGap, n: 1 });
    while (groups.length > 1) {
      const [above, below] = groups.slice(-2);
      if (above.sum / above.n <= below.sum / below.n) break;
      above.sum += below.sum;
      above.n += below.n;
      groups.pop();
    }
  });
  const lowest = Math.max(minY, maxY - (sorted.length - 1) * minGap);
  const starts = groups.flatMap((g) => new Array(g.n).fill(Math.max(minY, Math.min(lowest, g.sum / g.n))));
  return sorted.map((it, i) => ({ ...it, at: starts[i] + i * minGap }));
}

// The graphs' scale: the first round top that clears the highest share, and the step between its lines
function xpAxis(peak) {
  const scales = [[0.2, 0.1], [0.3, 0.1], [0.4, 0.1], [0.5, 0.25], [0.6, 0.2], [0.8, 0.2]];
  const [top, step] = scales.find(([t]) => peak <= t - 0.01) || [1, 0.25];
  return { top, marks: Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step) };
}

// Games in the cells a filter lets through, as [White wins, Black wins, draws]
function xpResults(cells, band, era) {
  const out = [0, 0, 0];
  for (let i = 0; i < cells.length; i += 2) {
    const cell = cells[i];
    if (cell >= band * 51 && Math.floor(cell / 3) % XP_PERIODS >= XP_ERA_PERIOD[era]) out[cell % 3] += cells[i + 1];
  }
  return out;
}

const xpSum = (list) => list.reduce((a, b) => a + b, 0);

// Points per game for a side, 0 to 1
function xpScore([white, black, draws], side) {
  const n = white + black + draws;
  return n ? ((side === "white" ? white : black) + draws / 2) / n : 0;
}

// Where a score falls on the colour scale: 0 is 8 points below what that side usually scores, 1 is 8 above
const xpUsual = (side) => (side === "white" ? 0.54 : 0.46);
const xpPlace = (score, side) => Math.max(0, Math.min(1, (score - xpUsual(side) + 0.08) / 0.16));

function xpColor(score, side) {
  const t = xpPlace(score, side) * 3;
  const i = Math.min(2, Math.floor(t));
  return `color-mix(in srgb, var(--hm-s${i + 2}) ${Math.round((t - i) * 100)}%, var(--hm-s${i + 1}))`;
}

const xpCount = (n) => n.toLocaleString("en-US");
const xpShort = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : xpCount(n));
const xpPct = (part, whole) => {
  const p = whole ? (100 * part) / whole : 0;
  return p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`;
};
// `base`: how many half-moves into its game the first one is
const xpMoveButtons = (sans, attr, cls, extra = null, base = 0) => (extra?.ply === 0 ? extra.html : "") + sans.map((san, i) => {
  const btn = `<button type="button" ${attr}="${i + 1}" class="${cls(i + 1)}">${escapeHtml(san)}</button>${extra?.ply === i + 1 ? extra.html : ""}`;
  // A move number stays with its move when the line wraps
  return (base + i) % 2 && i ? btn : `<span class="xp-pair"><span class="xp-no">${xpMoveNo(base + i)}</span>${btn}</span>`;
}).join(" ");
// "3." before White's third move, "3…" before Black's
const xpMoveNo = (ply) => `${Math.floor(ply / 2) + 1}${ply % 2 ? "…" : "."}`;

// `least`: the share a part needs before its percentage fits in it
function xpBar(result, least = 0.11) {
  const n = xpSum(result) || 1;
  const parts = [["w", result[0]], ["d", result[2]], ["b", result[1]]];
  return `<div class="xp-wdl">${parts.map(([k, v]) =>
    `<span class="${k}" style="flex:${(100 * v) / n} 0 0">${v / n >= least ? `${Math.round((100 * v) / n)}%` : ""}</span>`).join("")}</div>`;
}

function xpBarHud(title, result, side) {
  const n = xpSum(result);
  return {
    title,
    badge: `${xpCount(n)} game${n === 1 ? "" : "s"}`,
    rows: [["White won", result[0], "var(--xp-w)"], ["Drawn", result[2], "var(--xp-d)"], ["Black won", result[1], "var(--xp-b)"]]
      .map(([k, v, dot]) => ({ k, v: `${xpCount(v)} · ${xpPct(v, n)}`, dot })),
    note: `${side === "white" ? "White" : "Black"} scores ${(100 * xpScore(result, side)).toFixed(1)}%`,
  };
}

mixinMethods(FirzanApp, class DbExplorerMethods {
  _initExplorer() {
    this.xp = {
      start: "",              // the position the line starts from: a FEN, or "" for the start of the game
      line: [], at: 0,        // the moves on the page ({uci, san}), and how many of them are on the board
      treeId: "xp-tree", columns: 4, // where the tree is drawn, and how many moves deep
      data: null, db: "", seen: new Map(), trees: new Map(), request: 0, fetching: false,
      _abort: null, _treeAbort: null, _treePending: null, _treeGen: 0, _movesCache: null,
      band: 0, era: 0, side: "white", view: "moves", chart: "year", game: null, allGames: false, searching: false,
      sort: "games", sortDir: "desc", gameResult: "all", gameSort: "rating", treeColor: "memory",
    };
    this.xpBoard = new window.ChessBoardWidget(document.getElementById("xp-board"), {
      onMove: (uci, san) => this._xpPlay([{ uci, san }]),
      outerRanks: document.getElementById("xp-outer-ranks"),
      outerFiles: document.getElementById("xp-outer-files"),
    });
    const on = (id, type, fn, opts) => document.getElementById(id).addEventListener(type, fn, opts);
    on("xp-start", "click", () => this._xpJump(0));
    on("xp-back", "click", () => this._xpStep(-1));
    on("xp-fwd", "click", () => this._xpStep(1));
    on("xp-end", "click", () => this._xpJump(Infinity));
    on("xp-copy", "click", () => this._xpCopyLine());
    on("xp-clear", "click", () => this._xpClear());
    on("xp-return", "click", () => this._xpReturnToDrill());
    on("xp-db", "change", (e) => {
      this._xpSave({ db: e.target.value });
      this.loadExplorer();
    });
    for (const [id, key] of [["xp-band", "band"], ["xp-era", "era"], ["xp-side", "side"]]) {
      on(id, "click", (e) => {
        const btn = e.target.closest("[data-v]");
        if (btn) this._xpSet(key, key === "side" ? btn.dataset.v : Number(btn.dataset.v));
      });
    }
    on("xp-line", "click", (e) => {
      if (e.target.closest("[data-xp-cut]")) {
        this._xpCut(this.xp.at);
        return;
      }
      const btn = e.target.closest("[data-ply]");
      if (btn) this._xpJump(Number(btn.dataset.ply));
    });
    // Typing or pasting moves. While the field is empty, the arrow keys and Backspace work as outside it.
    const type = document.getElementById("xp-type");
    type.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Enter") {
        e.preventDefault();
        this._xpType(type.value);
      } else if (e.key === "Escape") {
        type.value = "";
        this._xpTypeError("");
        type.blur();
      } else if (!type.value && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Backspace"].includes(e.key)) this._onExplorerKey(e);
    });
    type.addEventListener("input", () => this._xpTypeError(""));
    type.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text") || "";
      if (type.value || !text.trim()) return; // pasted into something half typed: Enter plays it
      e.preventDefault();
      this._xpType(text);
    });
    on("xp-type-box", "click", () => type.focus());
    on("xp-board", "wheel", (e) => {
      if (e.ctrlKey || !this.xp.data) return;
      e.preventDefault();
      this._xpStep(e.deltaY > 0 ? 1 : -1);
    }, { passive: false });
    on("xp-right", "click", (e) => this._onExplorerClick(e));
    on("xp-right", "keydown", (e) => {
      if (e.key === "Enter" && e.target.matches("tr[tabindex]")) e.target.click();
    });
    on("xp-right", "pointerover", (e) => {
      if (this.xp.loading || this.xp.game) return;
      const row = e.target.closest("[data-uci],[data-line]");
      const uci = row?.dataset.uci || row?.dataset.line?.split(" ")[0] || null;
      if (uci !== this._xpHot) {
        this._xpHot = uci;
        this._xpArrows();
      }
    });
    on("xp-right", "pointerleave", () => {
      this._xpHot = null;
      this._xpArrows();
    });
  }

  // ------------------------------------------------------------- settings
  _xpSet(key, value) {
    if (this.xp[key] === value) return;
    this._xpSave({ [key]: value });
    this._renderExplorer();
  }

  _xpSave(change) {
    Object.assign(this.xp, change);
    const { db, band, era, side, view, chart } = this.xp;
    if (this.state?.settings) this.state.settings.explorer = { db, band, era, side, view, chart };
    apiPost("/api/settings", { explorer: { db, band, era, side, view, chart } }).catch(() => {});
  }

  // ------------------------------------------------------------- opening the page
  _xpResetTrees() {
    this.xp._treeGen++;
    this.xp.trees.clear();
    for (const xp of [this.xp, this.gvXp?.xp]) {
      if (!xp) continue;
      xp._treeAbort?.abort();
      xp._treeAbort = null;
      xp._treePending = null;
    }
  }

  _xpApplyRefDb() {
    const xp = this.xp;
    const usable = this.refdb.databases.filter((d) => !d.outdated);
    const db = usable.find((d) => d.id === xp.db) || usable[0] || null;
    // A new version of the database: nothing remembered about the old one holds
    const version = db ? `${db.id} ${db.imported}` : "";
    if (version !== xp.version) {
      Object.assign(xp, { version, data: null, game: null });
      xp.seen.clear();
      this._xpResetTrees();
    }
    xp.current = db;
    if (db) xp.db = db.id;
    return usable;
  }

  // Settles which database is used, here and on the Games page. Returns the ones there are, or null.
  // Reuses cached this.refdb immediately when available and checks for updates in the background.
  async _xpOpenDb(refresh = true) {
    const xp = this.xp;
    if (!xp.ready) {
      const saved = this.state?.settings?.explorer || {};
      for (const k of ["db", "band", "era", "side", "view", "chart"]) if (k in saved) xp[k] = saved[k];
      xp.ready = true;
    }
    if (!this.refdb) {
      try {
        this.refdb = await apiGet("/api/refdb");
      } catch {
        return null;
      }
      return this._xpApplyRefDb();
    }
    const usable = this._xpApplyRefDb();
    if (refresh && !this._refdbRefreshing) {
      this._refdbRefreshing = true;
      const sig = (r) => `${r.import?.state || ""}:${r.import?.id || ""}|${(r.databases || [])
        .map((d) => `${d.id}:${d.name}:${d.games}:${d.imported}:${Boolean(d.outdated)}`).join(",")}`;
      const before = sig(this.refdb);
      apiGet("/api/refdb").then((fresh) => {
        this.refdb = fresh;
        this._xpApplyRefDb();
        if (sig(fresh) !== before) {
          if (this.activePage === "explorer") this.loadExplorer(false);
          else if (this._onViewer()) this._gvTree(true);
        }
      }).catch(() => {}).finally(() => {
        this._refdbRefreshing = false;
      });
    }
    return usable;
  }

  async loadExplorer(refresh = true) {
    const xp = this.xp;
    const usable = await this._xpOpenDb(refresh);
    if (!usable) return;
    const db = xp.current;
    if (this._xpWantedSide && this._xpWantedSide !== xp.side) this._xpSave({ side: this._xpWantedSide });
    this._xpWantedSide = null;
    const select = document.getElementById("xp-db");
    select.classList.toggle("hidden", usable.length < 2);
    select.innerHTML = usable.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}</option>`).join("");
    select.value = xp.db;
    document.getElementById("xp-meta").textContent = db
      ? `${usable.length < 2 ? `${db.name} · ` : ""}${xpCount(db.games)} games` : "";
    document.getElementById("page-explorer").classList.toggle("is-empty", !db);
    if (!db) {
      this._renderExplorerEmpty();
      return;
    }
    if (xp.data) this._renderExplorer();
    else await this._xpLoad();
  }

  _renderExplorerEmpty() {
    document.getElementById("xp-right").innerHTML = this._xpEmptyHtml();
  }

  _xpEmptyHtml() {
    const job = this.refdb?.import;
    const old = this.refdb?.databases.length;
    const text = job?.state === "running" ? `${escapeHtml(job.name)} is being imported. It will be here when that's done.`
      : old ? "Your database was imported by an older version of the app. Update it on the Library page to use it here."
        : "Import a big game collection, such as Lumbra's Gigabase, to see what's played in any position and how it scores.";
    return `<div class="xp-pane xp-none"><h2>No database yet</h2><p>${text}</p>
      <button type="button" class="btn btn-primary btn-sm" data-xp-sources>Go to the Library</button></div>`;
  }

  // ------------------------------------------------------------- moving around
  // What the server needs to find the position on the board
  _xpWhere() {
    const { db, start, line, at } = this.xp;
    return { db, moves: line.slice(0, at).map((m) => m.uci).join(","), ...(start ? { start } : {}) };
  }

  // How many half-moves into its game the line starts
  _xpBase() {
    const [, turn, , , , move] = this.xp.start.split(" ");
    return move ? 2 * (Math.max(1, Number(move)) - 1) + (turn === "b" ? 1 : 0) : 0;
  }

  // "3. Bb5": the line's move number `i`, or `san` if it were played there
  _xpLabel(i, san = this.xp.line[i].san) {
    const ply = this._xpBase() + i;
    return `${xpMoveNo(ply)}${ply % 2 ? "" : " "}${san}`;
  }

  // Play moves from the position on the board; ones that are already next in the line keep the rest of it
  _xpPlay(moves) {
    const xp = this.xp;
    if (!xp.data || xp.game || xp.fetching) {
      this.xpBoard._renderPieces();
      return;
    }
    for (const m of moves) {
      if (xp.line[xp.at]?.uci !== m.uci) xp.line = [...xp.line.slice(0, xp.at), m];
      xp.at++;
    }
    const last = moves[moves.length - 1];
    this._xpLoad({ sound: last });
  }

  _xpStep(by) {
    const xp = this.xp;
    if (xp.game) {
      this._xpJump(xp.game.at + by);
      return;
    }
    if (by < 0 || xp.at < xp.line.length) {
      this._xpJump(xp.at + by);
      return;
    }
    if (xp.loading) return;
    const best = this._xpMoves()[0];
    if (best?.n) this._xpPlay([best]);
  }

  _xpJump(ply) {
    const xp = this.xp;
    const to = Math.max(0, Math.min(xp.game ? xp.game.data.moves.length : xp.line.length, ply));
    if (to === (xp.game ? xp.game.at : xp.at)) return;
    const forward = to === (xp.game ? xp.game.at : xp.at) + 1;
    if (xp.game) {
      xp.game.at = to;
      if (forward) this._playMoveSound(xp.game.data.san[to - 1], { uci: xp.game.data.moves[to - 1] }, this.xpBoard);
      this._renderExplorer();
      return;
    }
    xp.at = to;
    this._xpLoad({ sound: forward ? xp.line[to - 1] : null });
  }

  // Keep only the first `ply` moves of the line
  _xpCut(ply) {
    const xp = this.xp;
    if (!xp.data) return;
    xp.game = null;
    xp.line = xp.line.slice(0, ply);
    if (ply < xp.at) {
      xp.at = ply;
      this._xpLoad();
    } else if (xp.data.search) this._xpLoad();
    else this._renderExplorer();
  }

  // Back to an empty line from the start of the game
  _xpClear() {
    const xp = this.xp;
    if (!xp.data) return;
    Object.assign(xp, { start: "", line: [], at: 0, game: null });
    this._xpLoad();
  }

  // Play typed or pasted moves; the server reads them (explore.read_moves)
  async _xpType(text) {
    const xp = this.xp;
    if (!xp.data || xp.reading || !text.trim()) return;
    const input = document.getElementById("xp-type");
    xp.reading = true;
    try {
      const { line, at, start, error } = await apiPost("/api/explore/line", {
        text, moves: xp.line.map((m) => m.uci).join(","), at: xp.at, start: xp.start,
      });
      if (error) throw new Error(error);
      const last = start === xp.start && at === xp.at + 1 ? line[at - 1] : null;
      Object.assign(xp, { line, at, start });
      input.value = "";
      this._xpLoad({ sound: last });
    } catch (err) {
      if (!input.value) input.value = text.replace(/\s+/g, " ").trim();
      this._xpTypeError(`${err.message}.`);
    } finally {
      xp.reading = false;
    }
  }

  _xpTypeError(text) {
    document.getElementById("xp-type-error").textContent = text;
    document.getElementById("xp-type").classList.toggle("is-bad", Boolean(text));
  }

  // Open the page on a line from somewhere else in the app, with the first `at` moves played. `start`:
  // the position it starts from, if that isn't the start of the game; `back`: the page to return to.
  openInExplorer(line, at, side, start = "", back = null) {
    this.xp.request++; // a search still running is for the position before, and must not end up here
    this.xp._abort?.abort();
    Object.assign(this.xp, { line, at, start: this._isStandardStartFen(start) ? "" : start || "", game: null, data: null, loading: false, fetching: false });
    this._xpWantedSide = side === "Black" ? "black" : "white";
    this.showPage("explorer");
    this._xpBack = back;
    const from = { viewer: "game", book: "book" }[back] || "drill";
    document.querySelector("#xp-return span").textContent = `Back to the ${from}`;
    document.getElementById("xp-return").title = `Back to the ${from} you came from${from === "drill" ? ", as you left it" : ""} (X)`;
    document.getElementById("xp-return").classList.toggle("hidden", !back);
  }

  // The drill you came from, as you left it
  _xpReturnToDrill() {
    const page = this._xpBack;
    if (page) this.showPage(page, false, false, true);
  }

  // One of your own games changed: your score with each move is counted again when it's next asked for
  _xpForgetYours() {
    this.xp.seen.clear();
    this.xp.data = null;
  }

  // Changed books, a settings change or new Lichess games: what's remembered about your lines is out of date
  _xpLinksChanged() {
    const xp = this.xp;
    xp.seen.clear();
    this._xpResetTrees();
    this._gvTree(true);
    if (this.activePage === "explorer" && xp.data) this._xpLoad({ stay: true });
    else xp.data = null;
  }

  // Show the position on the board. A rare one arrives in two steps: the position at once, and its
  // games when the search through the whole database is done.
  async _xpLoad({ sound = null, stay = false } = {}) {
    const xp = this.xp;
    const request = ++xp.request;
    xp._abort?.abort();
    const controller = (xp._abort = new AbortController());
    const current = () => request === xp.request;
    const show = (data) => {
      xp.data = data;
      xp.fetching = false;
      xp.loading = data.search;
      xp.allGames = false;
      data.path.forEach((m, i) => { xp.line[i] = m; });
      this._renderExplorer();
      if (!stay) document.getElementById("xp-right").scrollTop = 0;
    };
    if (sound) this._playMoveSound(sound.san, sound, this.xpBoard);
    if (this._xpHot) {
      this._xpHot = null;
      this._xpArrows();
    }
    xp.fetching = true;
    xp.loading = true;
    const where = this._xpWhere();
    if (xp.view === "tree" && !xp.game) {
      this._xpFetchTree(this._xpTreeQuery()).catch(() => {});
    }
    try {
      await this._xpFetch(where, current, show, 150, controller.signal);
    } catch (err) {
      if (!current()) return;
      xp.fetching = false;
      xp.loading = false;
      if (err.name === "AbortError") return;
      // Back to the last position that worked
      xp.line = xp.data ? xp.data.path.slice() : [];
      xp.start = xp.data ? xp.data.start : "";
      xp.at = xp.line.length;
      this.showToast(`Explorer: ${err.message}`, "bad", 6000);
      if (xp.data) this._renderExplorer();
    }
  }

  // What the database has on a position. A rare one is shown twice: without its games, then with them.
  async _xpFetch(where, current, show, wait = 150, signal = null) {
    const query = String(new URLSearchParams(where));
    let data = this.xp.seen.get(query);
    if (!data) {
      data = await apiGet(`/api/explore?${query}`, signal);
      if (!current()) return;
    }
    if (!data.search) this._xpKeep(query, data);
    show(data);
    if (!data.search) return;
    // Stepping quickly through a line starts no search until you stop
    await new Promise((ok) => setTimeout(ok, wait));
    while (current()) {
      const found = await apiPost("/api/explore/search", where);
      if (found.superseded) { // another window asked for one meanwhile
        await new Promise((ok) => setTimeout(ok, 400));
        continue;
      }
      this._xpKeep(query, found);
      if (current()) show(found);
      return;
    }
  }

  _xpKeep(query, data) {
    const seen = this.xp.seen;
    seen.delete(query);
    seen.set(query, data);
    if (seen.size > 300) seen.delete(seen.keys().next().value);
  }

  async _xpCopyLine() {
    const { line, at, game } = this.xp;
    const sans = game ? game.data.san.slice(0, game.at) : line.slice(0, at).map((m) => m.san);
    if (!sans.length) {
      this.showToast("No moves to copy yet.", "info", 2500);
      return;
    }
    const base = game ? 0 : this._xpBase();
    const moves = sans.map((san, i) => ((base + i) % 2 ? `${i ? "" : `${(base + 1) / 2}... `}${san}` : `${(base + i) / 2 + 1}. ${san}`)).join(" ");
    const text = !game && this.xp.start ? `[SetUp "1"]\n[FEN "${this.xp.start}"]\n\n${moves} *` : moves;
    await this._copy(text, "Line copied as PGN.", "good");
  }

  _onExplorerKey(e) {
    const start = () => this._xpJump(0);
    const end = () => this._xpJump(Infinity);
    const steps = { ArrowLeft: () => this._xpStep(-1), ArrowRight: () => this._xpStep(1), Home: start, ArrowUp: start, End: end, ArrowDown: end };
    if (e.key.toLowerCase() === "l") this.xpEngine.toggle(!this.xpEngine.on);
    if (!this.xp.data) return;
    if (steps[e.key]) {
      e.preventDefault();
      steps[e.key]();
    } else if (e.key === "Backspace") {
      e.preventDefault();
      if (!this.xp.game && this.xp.at) this._xpCut(this.xp.at - 1);
    } else if (e.key === "Escape") {
      this.xpBoard._cancelPromotion();
      if (this.xp.game) this._xpCloseGame();
    } else if (e.key.toLowerCase() === "f") this._xpSet("side", this.xp.side === "white" ? "black" : "white");
    else if (
      !this.xp.game && !this.xp.loading && !this.xp.data.search && this.xp.view === "moves"
      && !document.querySelector("dialog[open]")
      && /^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey
    ) {
      const idx = Number(e.key) - 1;
      const shown = this._xpShownMoves();
      if (shown[idx]) {
        e.preventDefault();
        this._xpPlay([shown[idx]]);
      }
    }
  }

  _onExplorerClick(e) {
    const hit = (name) => e.target.closest(`[data-${name}]`);
    const xp = this.xp;
    let el;
    if (hit("xp-sources")) this.showPage("databases");
    else if (hit("xp-drill")) this._xpDrillLines();
    else if ((el = hit("xp-reply"))) {
      e.stopPropagation();
      const parentLine = el.dataset.xpParent ? el.dataset.xpParent.split(" ").filter(Boolean) : null;
      const parentLines = el.dataset.xpLines ? el.dataset.xpLines.split(",").filter(Boolean) : null;
      this._xpAddReply(el.dataset.xpReply, parentLine, parentLines, el.dataset.xpFen || "");
    } else if (hit("xp-clear")) {
      this._xpSave({ band: 0, era: 0 });
      this._renderExplorer();
    } else if ((el = hit("xp-view"))) this._xpSet("view", el.dataset.xpView);
    else if ((el = hit("xp-chart"))) this._xpSet("chart", el.dataset.xpChart);
    else if ((el = hit("xp-sort"))) {
      this._xpToggleSort(el.dataset.xpSort);
      this._renderExplorer();
    } else if ((el = hit("xp-gres"))) {
      xp.gameResult = el.dataset.xpGres;
      xp.allGames = false;
      this._renderExplorer();
    } else if ((el = hit("xp-gsort"))) {
      xp.gameSort = el.dataset.xpGsort;
      xp.allGames = false;
      this._renderExplorer();
    } else if ((el = hit("xp-tcolor"))) {
      xp.treeColor = el.dataset.xpTcolor;
      this._renderExplorer();
    } else if ((el = hit("xp-drill-due"))) {
      const ids = (el.dataset.xpDrillDue || "").split(",").filter(Boolean);
      if (ids.length) {
        const last = xp.at ? this._xpLabel(xp.at - 1) : "";
        const label = last ? `Due through ${last}` : `${ids.length} due line${ids.length === 1 ? "" : "s"}`;
        this._bkFresh().then((ok) => ok && this.drillLines(ids, this._xpSideName(), last, label));
      }
    } else if (hit("xp-guess")) this._xpGuessGame();
    else if (hit("xp-save-game")) {
      const g = xp.game?.data;
      if (g) this._xpSaveGameDialog(this._xpGamePgn(g), `${g.white || "Unknown"} – ${g.black || "Unknown"}`);
    } else if (hit("xp-all-games")) {
      xp.allGames = !xp.allGames;
      this._renderExplorer();
    } else if (hit("xp-close-game")) this._xpCloseGame();
    else if (hit("xp-from-game")) {
      const { data, at } = xp.game;
      xp.start = "";
      xp.line = data.moves.map((uci, i) => ({ uci, san: data.san[i] }));
      xp.at = at;
      xp.game = null;
      this._xpLoad();
    } else if ((el = hit("game-ply"))) this._xpJump(Number(el.dataset.gamePly));
    else if ((el = hit("line"))) {
      this._xpPlay(el.dataset.line.split(" ").map((uci, i) => ({ uci, san: el.dataset.sans.split(" ")[i] })));
    } else if ((el = hit("uci"))) this._xpPlay([{ uci: el.dataset.uci, san: el.dataset.san }]);
    else if ((el = hit("game"))) this._xpOpenGame(Number(el.dataset.game));
  }

  async _xpOpenGame(id) {
    const xp = this.xp;
    const request = ++xp.request;
    xp._abort?.abort();
    if (xp.fetching && xp.data) {
      xp.line = xp.data.path.slice();
      xp.start = xp.data.start || "";
      xp.at = xp.line.length;
    }
    xp.fetching = false;
    xp.loading = false;
    try {
      const data = await apiGet(`/api/explore/game?${new URLSearchParams({ ...this._xpWhere(), id })}`);
      if (request !== xp.request) return;
      xp.game = { data, at: data.at };
      this._renderExplorer();
      document.getElementById("xp-right").scrollTop = 0;
      this._xpShowGameMove();
    } catch (err) {
      if (request !== xp.request) return;
      this.showToast(`Explorer: ${err.message}`, "bad", 6000);
      if (xp.data) this._renderExplorer();
    }
  }

  _xpCloseGame() {
    this.xp.game = null;
    // Opening the game stopped a search that was still going
    if (this.xp.data?.search || this.xp.loading) this._xpLoad();
    else this._renderExplorer();
  }

  // ------------------------------------------------------------- figures through the filters
  // (with your repertoire's moves here that nobody in the database has played)
  _xpMoves() {
    const { data, band, era, side } = this.xp;
    const cache = this.xp._movesCache;
    if (cache && cache.data === data && cache.band === band && cache.era === era && cache.side === side) {
      return cache.moves;
    }
    const yours = this._xpYours().moves;
    const played = data?.moves || [];
    const known = new Set(played.map((m) => m.uci));
    const own = Object.keys(yours).filter((uci) => yours[uci].direct && !known.has(uci))
      .map((uci) => ({ uci, san: data.legal[uci], cells: [], ratings: {} }));
    const moves = [...played, ...own].map((m) => {
      const result = xpResults(m.cells, band, era);
      return { ...m, result, n: xpSum(result), yours: yours[m.uci] || null };
    }).sort((a, b) => b.n - a.n || (b.yours?.lines.length || 0) - (a.yours?.lines.length || 0));
    this.xp._movesCache = { data, band, era, side, moves };
    return moves;
  }

  // What your training has on the position, for the side you're looking from (see links.py)
  _xpYours() {
    return this.xp.data?.yours?.[this._xpSideName()] || { lines: [], moves: {}, via: {} };
  }

  _xpGapFloor(total) {
    return total >= 2000 ? XP_GAP_MIN_GAMES : total >= 400 ? 20 : 5;
  }

  // Whether `via` covers a move: 1-ply forced always counts; 2-ply conditional counts at >= 70% reply share
  _xpViaCovers(via) {
    return Boolean(via && (via.forced || (via.share || 0) >= XP_VIA_MIN_SHARE));
  }

  _xpViaTitle(via) {
    if (!via) return "";
    if (via.forced) return `Transposes into your repertoire via ${via.san[0]}.`;
    const pct = Math.round((via.share || 0) * 100);
    return `Transposes into your repertoire via ${via.san.join(" ")} (${pct}% of replies).`;
  }

  // Classify an unanswered opponent move at the current position: "via", "gap", or null
  _xpMoveGap(m, total, isOppTurn, hasParentLines) {
    if (!isOppTurn || !hasParentLines || !m.n || m.yours?.ready) return null;
    const via = this._xpYours().via?.[m.uci] || null;
    if (this._xpViaCovers(via)) return { kind: "via", via };
    if (total > 0 && m.n / total >= XP_GAP_SHARE && m.n >= this._xpGapFloor(total)) {
      return { kind: "gap", via };
    }
    return null;
  }

  // Resolve which repertoire book/chapter/position to open for a gap move
  _xpResolveReplyTarget(gapUci, parentMoves = null, parentLineIds = null, parentFen = "") {
    const xp = this.xp;
    const ids = parentLineIds?.length ? parentLineIds : this._xpYours().lines;
    const rows = this._xpRows(ids);
    const side = this._xpSideName();
    const candidates = rows.length ? rows : (this.state?.openings || []).filter((r) => r.side === side && r.state !== "retired");
    if (!candidates.length) {
      this.showToast(`Add a ${side} repertoire book in the Library first.`, "info", 4000);
      return null;
    }
    const counts = new Map();
    for (const r of candidates) counts.set(r.db_name, (counts.get(r.db_name) || 0) + 1);
    const bestBook = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const targetRow = candidates.find((r) => r.db_name === bestBook);
    const uciPath = xp.start ? null : (parentMoves ?? xp.line.slice(0, xp.at).map((m) => m.uci));
    const fen = parentFen || (!parentMoves ? (xp.data?.fen || "") : "");
    return {
      kind: "repertoire",
      bookName: bestBook,
      opts: { gameIndex: targetRow?.game_index || 1, uciPath, fen, addUci: gapUci },
    };
  }

  _xpAddReply(gapUci, parentMoves = null, parentLineIds = null, parentFen = "") {
    const target = this._xpResolveReplyTarget(gapUci, parentMoves, parentLineIds, parentFen);
    if (target) this.openBookEditor(target.kind, target.bookName, target.opts);
  }

  _xpSideName() {
    return this.xp.side === "white" ? "White" : "Black";
  }

  _xpHasRepertoire() {
    const side = this._xpSideName();
    return (this.state?.openings || []).some((r) => r.side === side);
  }

  // The Openings page's rows of some lines, leaving out retired ones as it does
  _xpRows(ids) {
    const wanted = new Set(ids);
    if (!wanted.size) return [];
    // In the book editor, the lines as they are after the last change
    const book = this.activePage === "book" && this.gv.book?.kind === "repertoire" ? this.gv.book : null;
    const rows = book ? [...this.state.openings.filter((r) => r.db_name !== book.name), ...book.cards.values()] : this.state.openings;
    return rows.filter((r) => wanted.has(r.id) && r.state !== "retired");
  }

  // A move's average rating: the averages of the bands and eras let through, by their games
  _xpRating(move) {
    const { band, era } = this.xp;
    const games = new Map();
    for (let i = 0; i < move.cells.length; i += 2) {
      const cell = move.cells[i];
      const period = Math.floor(cell / 3) % XP_PERIODS;
      const group = Math.floor(cell / 51) * 3 + (period >= 15 ? 2 : period >= 13 ? 1 : 0);
      games.set(group, (games.get(group) || 0) + move.cells[i + 1]);
    }
    let sum = 0;
    let n = 0;
    for (const [group, rating] of Object.entries(move.ratings)) {
      if (Math.floor(group / 3) < band || group % 3 < era) continue;
      sum += rating * games.get(Number(group));
      n += games.get(Number(group));
    }
    return n ? Math.round(sum / n) : 0;
  }

  // Games per period (the undated ones left out), in the ratings let through
  _xpYears(cells) {
    const out = new Array(XP_PERIODS - 1).fill(0);
    for (let i = 0; i < cells.length; i += 2) {
      const period = Math.floor(cells[i] / 3) % XP_PERIODS;
      if (period && cells[i] >= this.xp.band * 51) out[period - 1] += cells[i + 1];
    }
    return out;
  }

  _xpTopGames(applyResult = true) {
    const { data, band, era, gameResult, gameSort } = this.xp;
    let games = data.top[era].map((id) => data.games[id]).filter(Boolean);
    if (band) {
      games = games.filter((g) => g.white_elo && g.black_elo && (g.white_elo + g.black_elo) / 2 >= XP_BAND_FLOOR[band]);
    }
    if (applyResult && gameResult && gameResult !== "all") {
      games = games.filter((g) => g.result === gameResult);
    }
    const avg = (g) => (g.white_elo && g.black_elo ? (g.white_elo + g.black_elo) / 2 : 0);
    const dateKey = (g) => (g.year || 0) * 10000 + (g.month || 0) * 100 + (g.day || 0);
    const tier = (g) => {
      const rated = Boolean(g.white_elo && g.black_elo);
      const dated = Boolean(g.year);
      return rated ? (dated ? 3 : 2) : (dated ? 1 : 0);
    };
    return [...games].sort((a, b) => {
      if (gameSort === "newest") {
        const dated = (a.year ? 0 : 1) - (b.year ? 0 : 1);
        return dated || dateKey(b) - dateKey(a) || avg(b) - avg(a);
      }
      return tier(b) - tier(a) || avg(b) - avg(a) || dateKey(b) - dateKey(a);
    });
  }

  // ------------------------------------------------------------- drawing
  _renderExplorer() {
    const xp = this.xp;
    if (!xp.data) return;
    const { band, era, side, line, at, game } = xp;
    const buttons = (id, options, on) => {
      document.getElementById(id).innerHTML = options.map(([v, label]) =>
        `<button type="button" class="scope-btn${v === on ? " active" : ""}" data-v="${v}" aria-pressed="${v === on}">${label}</button>`).join("");
    };
    buttons("xp-band", XP_BANDS, band);
    buttons("xp-era", XP_ERAS, era);
    buttons("xp-side", [["white", "White"], ["black", "Black"]], side);
    const atStart = game ? !game.at : !at;
    const atEnd = game ? game.at === game.data.moves.length : at === line.length;
    document.getElementById("xp-start").disabled = document.getElementById("xp-back").disabled = atStart;
    document.getElementById("xp-end").disabled = atEnd;
    document.getElementById("xp-clear").disabled = !line.length && !game && !xp.start;
    document.getElementById("xp-fwd").disabled = game ? atEnd : atEnd && !this._xpMoves()[0]?.n;

    this._xpHot = null;
    this._renderExplorerBoard();
    const lineEl = document.getElementById("xp-line");
    document.getElementById("xp-type-box").classList.toggle("hidden", Boolean(game));
    document.getElementById("xp-type").placeholder = !line.length ? "Type or paste moves, or play one on the board"
      : at === line.length ? "Type or paste moves" : at ? `Type what follows ${this._xpLabel(at - 1)}` : "Type a new first move";
    if (game) {
      lineEl.innerHTML = `<span class="xp-hint">${escapeHtml(game.data.white)} – ${escapeHtml(game.data.black)}, ${game.at
        ? `after ${xpMoveNo(game.at - 1)}${game.at % 2 ? " " : ""}${escapeHtml(game.data.san[game.at - 1])}` : "at the start"}</span>`;
    } else {
      lineEl.innerHTML = line.length
        ? xpMoveButtons(line.map((m) => m.san), "data-ply", (ply) => (ply === at ? "is-current" : ply > at ? "is-later" : ""),
          at < line.length ? { ply: at, html: `<button type="button" class="xp-cut" data-xp-cut title="Remove the moves after this one" aria-label="Remove the moves after this one">✕</button>` } : null, this._xpBase())
        : `<span class="xp-hint">${xp.start ? "Set-up position" : "Start position"}</span>`;
      lineEl.querySelector(".is-current")?.scrollIntoView({ block: "nearest" });
    }
    document.getElementById("xp-right").innerHTML = game ? this._xpGameHtml() : this._xpPositionHtml();
    if (game) this._xpShowGameMove();
    else if (xp.view === "tree" && !xp.data.search) this._xpLoadTree();
    this.xpEngine.sync();
    this.xpEngine.render();
  }

  _renderExplorerBoard() {
    const { data, game, side, line, at } = this.xp;
    const flipped = side === "black";
    if (game) {
      const g = game.data;
      this.xpBoard.show({ fen: g.fens[game.at], flipped, lastMove: g.moves[game.at - 1], checkSq: g.checks[game.at], arrows: this.xpEngine.arrow() });
      return;
    }
    this.xpBoard.show({
      fen: data.fen, flipped, interactive: true, legal: data.legal, lastMove: line[at - 1]?.uci, checkSq: data.check,
      arrows: this._xpArrowList(),
    });
  }

  // The main moves, thicker the more they're played; or the one the pointer is on
  _xpArrowList() {
    const { data, game } = this.xp;
    if (!data) return [];
    if (game) return this.xpEngine.arrow();
    const arrow = (m, width, opacity) => ({ from: m.uci.slice(0, 2), to: m.uci.slice(2, 4), color: "var(--accent)", width, opacity });
    // Only draw a hovered move if it is legal in the position currently on the board
    const hot = this._xpHot && data.legal?.[this._xpHot] ? this._xpHot : null;
    if (hot) return [arrow({ uci: hot }, 15, 0.92)];
    const moves = this._xpMoves();
    const total = xpSum(moves.map((m) => m.n)) || 1;
    return [...moves.slice(0, 4).filter((m) => m.n / total > 0.04)
      .map((m) => arrow(m, 6 + 12 * Math.sqrt(m.n / total), 0.5 + (0.4 * m.n) / total)), ...this.xpEngine.arrow()];
  }

  _xpArrows() {
    if (!this.xp.data) return;
    this.xpBoard.arrows = this._xpArrowList();
    this.xpBoard._renderOverlay();
  }

  _xpIsDocked() {
    return this.xp.treeId !== "xp-tree";
  }

  _xpToggleSort(col) {
    const xp = this.xp;
    if ((xp.sort || "games") === col) xp.sortDir = xp.sortDir === "asc" ? "desc" : "asc";
    else {
      xp.sort = col;
      xp.sortDir = "desc";
    }
  }

  _xpEngineNumeric(uci) {
    const engine = this._xpIsDocked() ? this.gvEngine : this.xpEngine;
    if (!engine?.on) return null;
    if (engine.fen && this.xp.data?.fen && engine.fen !== this.xp.data.fen) return null;
    const ln = engine.lines().find((l) => l.pv?.[0]?.uci === uci);
    if (!ln) return null;
    if (ln.mate !== null && ln.mate !== undefined) return ln.mate > 0 ? 1e6 - ln.mate : -1e6 - ln.mate;
    return ln.cp ?? null;
  }

  // Visible rows of the Moves table, in the user's current sort order
  _xpShownMoves(moves = this._xpMoves()) {
    const shown = moves.filter((m, i) => (m.n && i < 12) || m.yours?.direct);
    const col = this.xp.sort || "games";
    const dir = this.xp.sortDir === "asc" ? 1 : -1;
    if (col === "games" && dir === -1) return shown;
    const { side } = this.xp;
    const val = (m) => {
      if (col === "games") return m.n;
      if (col === "score") return m.n >= 50 ? xpScore(m.result, side) : null;
      if (col === "rating") return this._xpRating(m) || null;
      if (col === "ev") return this._xpEngineNumeric(m.uci);
      if (col === "book") {
        const ids = m.yours?.lines || [];
        return ids.length ? (this._xpRows(ids).length || null) : null;
      }
      if (col === "own") {
        const you = m.yours?.you;
        if (!you) return null;
        const n = xpSum(you);
        return n ? (you[0] + you[1] / 2) / n : null;
      }
      return m.n;
    };
    return [...shown].sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      if (va === null || vb === null) {
        if (va === null && vb === null) return b.n - a.n;
        return va === null ? 1 : -1;
      }
      return (va < vb ? -dir : va > vb ? dir : 0) || b.n - a.n;
    });
  }

  _xpPositionHtml() {
    const { data, band, era, view, chart, at, side } = this.xp;
    const name = data.opening?.name || (this.xp.start ? "Set-up position" : at ? "Unnamed opening" : "Start position");
    const turn = data.fen.split(" ")[1] === "b" ? "Black" : "White";
    const head = (figures, bar = "") => `<div class="xp-pane xp-opening"><h2>${escapeHtml(name)}</h2>
      <div class="xp-facts">${data.opening ? `<b>${escapeHtml(data.opening.eco)}</b>` : ""}${figures}<span>${turn} to move</span></div>${bar}</div>`;
    if (data.search) {
      return `${head("")}<div class="xp-pane xp-none" role="status"><p>Fewer than three games got here. Looking through all ${xpCount(this.xp.current.games)} for them…</p><div class="xp-busy"><i></i></div></div>`;
    }
    const moves = this._xpMoves();
    const ended = xpResults(data.ended, band, era);
    const result = moves.reduce((sum, m) => sum.map((v, i) => v + m.result[i]), ended);
    const total = xpSum(result);
    const everything = xpSum([...data.moves.map((m) => m.cells), data.ended].map((c) => c.reduce((s, v, i) => s + (i % 2 ? v : 0), 0)));
    const filtered = band || era;
    const clear = filtered ? `<button type="button" class="xp-link" data-xp-clear>Clear filters</button>` : "";
    const figures = `<span><b>${xpCount(total)}</b>${filtered ? ` of ${xpCount(everything)}` : ""} game${(filtered ? everything : total) === 1 ? "" : "s"}</span>${clear}`;
    if (!total) {
      return `${head(figures)}<div class="xp-pane xp-none"><p>${everything
        ? "No games here with these filters."
        : `None of the ${xpCount(this.xp.current.games)} games reached this position.`}</p></div>${
        this._xpYours().lines.length ? `<div class="xp-pane"><div class="xp-head"><h2>Your repertoire</h2></div>${this._xpTableHtml(moves, ended, total, result)}${this._xpRepertoireHtml(moves)}</div>` : ""}`;
    }
    // A graph needs enough data points to compare: three periods, or two rating bands, with XP_FEW games each
    const enough = (totals, least) => totals.filter((n) => n >= XP_FEW).length >= least;
    const hasYear = enough(this._xpYearTotals(), 3);
    const hasRating = enough(this._xpBandTotals(), 2);
    const graphs = [hasYear && "year", hasRating && "rating"].filter(Boolean);
    const graph = graphs.includes(chart) ? chart : graphs[0];
    const toggle = (name, options, on, can = null) => `<div class="scope-switcher">${options.map(([v, label]) =>
      `<button type="button" class="scope-btn${v === on ? " active" : ""}" data-xp-${name}="${v}" aria-pressed="${v === on}"${can && !can.includes(v) ? ` disabled title="Too few games to compare"` : ""}>${label}</button>`).join("")}</div>`;
    const movesHint = view === "moves"
      ? `<small class="xp-moves-hint"><kbd>1</kbd>–<kbd>9</kbd> play a move · click a heading to sort</small>`
      : `<small>${this._xpHasRepertoire() && (this.xp.treeColor || "memory") === "memory"
        ? "coloured by how well you remember your lines"
        : `coloured by ${side === "white" ? "White" : "Black"}'s score`}</small>`;
    return `${head(figures, `<div ${hudAttrs(xpBarHud(name, result, side), "")}>${xpBar(result)}</div>`)}
      <div class="xp-pane"><div class="xp-head"><h2>Moves</h2>${movesHint}${toggle("view", [["moves", "Table"], ["tree", "Tree"]], view)}</div>
        ${view === "tree" ? `<div class="xp-tree" id="${this.xp.treeId}"></div>` : this._xpTableHtml(moves, ended, total, result)}${this._xpRepertoireHtml(moves)}</div>
      ${!graph ? "" : this._xpPopularityHtml(moves, graph, graphs, toggle)}
      ${this._xpGamesHtml(total)}`;
  }

  _xpTableHtml(moves, ended, total, posResult = null) {
    const { side, at } = this.xp;
    const isDocked = this._xpIsDocked();
    const shown = this._xpShownMoves(moves);
    const shownSet = new Set(shown);
    const rest = xpSum(moves.filter((m) => !shownSet.has(m)).map((m) => m.n));
    const book = this._xpHasRepertoire();
    const own = Boolean(this.state?.lichess?.games || this.state?.my_games?.length);
    const stopped = xpSum(ended);
    const who = this._xpSideName();
    const isOppTurn = Boolean(this.xp.data?.fen) && ((this.xp.data.fen.split(" ")[1] === "w") !== (who === "White"));
    const hasParentLines = this._xpYours().lines.length > 0;
    const baseResult = posResult || moves.reduce((sum, m) => sum.map((v, i) => v + m.result[i]), ended);
    const posScore = xpScore(baseResult, side);
    const sortCol = this.xp.sort || "games";
    const sortDir = this.xp.sortDir || "desc";
    const sortTh = (col, label, cls, title) => {
      const active = sortCol === col;
      const aria = active ? ` aria-sort="${sortDir === "asc" ? "ascending" : "descending"}"` : "";
      return `<th class="${cls}"${aria}><button type="button" class="xp-sort-btn" data-xp-sort="${col}" title="${escapeHtml(title)}">${label}</button></th>`;
    };
    const row = (m, idx) => {
      const score = xpScore(m.result, side);
      const label = this._xpLabel(at, m.san);
      const rating = this._xpRating(m);
      const gap = book ? this._xpMoveGap(m, total, isOppTurn, hasParentLines) : null;
      const rawDelta = 100 * (score - posScore);
      const delta = Math.abs(rawDelta) < 0.05 ? 0 : rawDelta;
      const few = m.n > 0 && m.n < 50;
      const keycap = !isDocked && idx < 9 ? `<kbd class="xp-keycap" aria-hidden="true">${idx + 1}</kbd>` : "";
      const deltaHtml = !m.n ? ""
        : few ? `<span class="xp-delta is-few" title="Only ${m.n} game${m.n === 1 ? "" : "s"}: small sample">n=${m.n}</span>`
          : `<span class="xp-delta${delta >= 0.5 ? " is-pos" : delta <= -0.5 ? " is-neg" : ""}" title="${delta > 0 ? "+" : ""}${delta.toFixed(1)}% vs position average (${(100 * posScore).toFixed(1)}%)">${delta > 0 ? "+" : ""}${delta.toFixed(1)}</span>`;
      const scoreCell = m.n
        ? `<span class="xp-score-wrap"><span class="xp-chip${few ? " is-few" : " is-score"}"${few ? ` title="Only ${m.n} game${m.n === 1 ? "" : "s"}: this score says little"` : ""}>${Math.round(100 * score)}%</span>${!isDocked ? deltaHtml : ""}</span>`
        : `<span class="is-muted">·</span>`;
      return `<tr tabindex="0" data-uci="${m.uci}" data-san="${escapeHtml(m.san)}">
        <td class="xp-move-cell">${keycap}<span class="xp-move">${escapeHtml(m.san)}</span></td><td class="num xp-ev xp-ev-col" data-ev="${m.uci}"></td>
        <td class="num"><div class="xp-games-cell" ${hudAttrs({ title: label, badge: `${xpCount(m.n)} game${m.n === 1 ? "" : "s"}`, rows: [{ k: "Played", v: `${((100 * m.n) / (total || 1)).toFixed(1)}% of the time` }] }, "")}><span>${xpShort(m.n)}</span><span class="xp-games-pct">${m.n ? xpPct(m.n, total) : ""}</span></div></td>
        <td class="c-wdl">${m.n ? `<div ${hudAttrs(xpBarHud(label, m.result, side), "")}>${xpBar(m.result, 0.14)}</div>` : `<span class="is-muted">No games</span>`}</td>
        <td class="num">${scoreCell}</td>
        <td class="num is-muted xp-rating">${rating || "·"}</td>
        ${book ? `<td class="xp-bk">${this._xpBookCell(m, label, gap)}</td>` : ""}${own ? `<td class="num xp-own">${this._xpOwnCell(m, label)}</td>` : ""}</tr>`;
    };
    const notes = [
      rest && `${xpCount(rest)} more game${rest === 1 ? "" : "s"} with other moves`,
      stopped && `${xpCount(stopped)} ended here`,
    ].filter(Boolean).join(" · ");
    return `${shown.length ? `<table class="xp-table xp-moves${book || own ? " has-yours" : ""}"><colgroup><col class="c-move"><col class="c-ev xp-ev-col"><col class="c-games"><col class="c-wdl"><col class="c-score"><col class="c-rating xp-rating">${book ? `<col class="c-book xp-bk">` : ""}${own ? `<col class="c-own xp-own">` : ""}</colgroup>
      <thead><tr><th>Move</th>${sortTh("ev", "Engine", "num xp-ev-col", "Stockfish's evaluation after its top moves here, from White's side (+ is good for White)")}${sortTh("games", "Games", "num", "Games played (and share of this position)")}<th class="c-wdl">${XP_WDL_HEAD}</th>${sortTh("score", isDocked ? "Score" : "Score ± avg", "num", isDocked ? `${who}'s score` : `${who}'s score and difference from the position average (${(100 * posScore).toFixed(1)}%)`)}${sortTh("rating", "Rating", "num xp-rating", "Average rating of both players")}${book ? sortTh("book", `<span class="xp-wide">Lines</span><span class="xp-tight">Rep.</span>`, "xp-bk", `Your ${who} repertoire lines after this move, and how well you remember them`) : ""}${own ? sortTh("own", "You", "num xp-own", `Your score and game count with ${who}`) : ""}</tr></thead>
      <tbody>${shown.map(row).join("")}</tbody></table>` : ""}${notes ? `<div class="xp-note">${notes}</div>` : ""}`;
  }

  // Your lines after a move: the memory of the middle one, and how many; or a transposition / gap button
  _xpBookCell(m, label, gap = null) {
    const ids = m.yours?.lines || [];
    if (!ids.length) {
      if (gap?.kind === "via") {
        return `<span class="xp-via" title="${escapeHtml(this._xpViaTitle(gap.via))}">via <b>${escapeHtml(gap.via.san[0])}</b></span>`;
      }
      if (gap?.kind === "gap") {
        const extra = gap.via ? ` (${this._xpViaTitle(gap.via)})` : "";
        const tip = `No prepared reply to ${label} yet.${extra} Open in the repertoire editor to add a reply.`;
        return `<button type="button" class="xp-reply-btn" data-xp-reply="${m.uci}" title="${escapeHtml(tip)}" aria-label="Add reply to ${escapeHtml(label)}"><span class="xp-wide">+ Reply</span><span class="xp-tight">+</span></button>`;
      }
      return `<span class="is-muted">·</span>`;
    }
    const rows = this._xpRows(ids);
    if (!rows.length) return `<span class="is-muted">Retired</span>`;
    const started = rows.filter((r) => r.status).sort((a, b) => a.stability - b.stability);
    const middle = started[Math.floor(started.length / 2)];
    const due = rows.filter((r) => r.state === "due").length;
    const note = [
      !m.yours.direct && "Your lines get to this position by another move order.",
      middle && started.length > 1 && `Half of the lines you've started have a memory of ${middle.stability_text} or more.`,
      due && `${due} due now.`,
    ].filter(Boolean).join(" ");
    const chip = middle
      ? `<span class="xp-chip is-mem" style="--tile:${memoryColor({ ...middle, status: "solved" })}">${escapeHtml(middle.stability_text)}</span>`
      : `<span class="xp-chip is-new">new</span>`;
    return `<div class="xp-book${m.yours.direct ? "" : " is-transposed"}" ${hudAttrs(memoryHud(label, rows, "line", note), "")}>${chip}<span class="xp-line-cnt">${rows.length}</span></div>`;
  }

  // Your own games with a move
  _xpOwnCell(m, label) {
    const you = m.yours?.you;
    if (!you) return `<span class="is-muted">·</span>`;
    const n = xpSum(you);
    const months = this.state.settings.lichess_months;
    const hud = {
      title: label,
      badge: `${n} of your games`,
      rows: [["Won", you[0]], ["Drawn", you[1]], ["Lost", you[2]]].map(([k, v]) => ({ k, v: `${v} · ${xpPct(v, n)}` })),
      note: `Your games with ${this._xpSideName()}: ${[
        this.state.lichess?.games && `Lichess${months ? ` in the last ${months === 1 ? "month" : `${months} months`}` : ""}`,
        this.state.my_games?.length && "My games in the Library",
      ].filter(Boolean).join(", and ")}.`,
    };
    return `<span class="xp-own-cell" ${hudAttrs(hud, "")}><span>${Math.round((100 * (you[0] + you[1] / 2)) / n)}%</span><span class="is-muted xp-own-of">${n}</span></span>`;
  }

  // Under the moves: what your repertoire does here, how well you know it, and a way to drill it
  _xpRepertoireHtml(moves) {
    if (!this._xpHasRepertoire()) return "";
    const who = this._xpSideName();
    const yours = this._xpYours();
    const { at } = this.xp;
    const mine = (this.xp.data.fen.split(" ")[1] === "w") === (who === "White");
    const names = (list) => list.map((m) => `<b>${escapeHtml(m.san)}</b>`).join(", ");
    if (!yours.lines.length) {
      const back = moves.filter((m) => m.yours?.lines.length);
      return `<div class="xp-rep"><span>This position isn't in your ${who} repertoire.${back.length
        ? ` ${names(back)} ${back.length === 1 ? "leads" : "lead"} back into it.` : ""}</span></div>`;
    }
    const direct = moves.filter((m) => m.yours?.direct);
    let text;
    if (!direct.length) text = `Your ${yours.lines.length === 1 ? "line ends" : "lines end"} here.`;
    else if (mine) text = `Your move here: ${names(direct)}`;
    else {
      const total = xpSum(moves.map((m) => m.n));
      const viaMap = yours.via || {};
      const isCovered = (m) => Boolean(m.yours?.ready || this._xpViaCovers(viaMap[m.uci]));
      const covered = xpSum(moves.filter(isCovered).map((m) => m.n));
      const gap = moves.find((m) => m.n && !isCovered(m));
      if (!total) text = `You've prepared for ${names(direct)}.`;
      else {
        // Rounded down, so it only says 100% when nothing is missing
        text = `Your repertoire answers <b>${covered === total ? 100 : (Math.floor((1000 * covered) / total) / 10).toFixed(1)}%</b> of these games.`;
        if (gap && gap.n / total > 0.0005) {
          text += ` Biggest gap: <button type="button" class="xp-link xp-gap" data-uci="${gap.uci}" data-san="${escapeHtml(gap.san)}">${escapeHtml(this._xpLabel(at, gap.san))}</button> (${xpCount(gap.n)})`;
        }
      }
    }
    const rows = this._xpRows(yours.lines);
    const drill = rows.length
      ? `<div class="xp-rep-drill"><span ${hudAttrs(memoryHud(`Your ${who} lines through this position`, rows, "line"), "")}>${progBarHtml(memoryColors(rows))}</span>
        <button type="button" class="btn btn-secondary btn-xs" data-xp-drill title="Open ${rows.length === 1 ? "it" : "them"} on the Openings page, the ones giving you most trouble first">Drill ${rows.length === 1 ? "this line" : `these ${rows.length} lines`}</button></div>`
      : `<span>Retired</span>`;
    return `<div class="xp-rep"><span>${text}</span>${drill}</div>`;
  }

  _xpDrillLines() {
    const { at } = this.xp;
    const last = at ? this._xpLabel(at - 1) : "";
    const { lines } = this._xpYours();
    this._bkFresh().then((ok) => ok && this.drillLines(lines, this._xpSideName(), last));
  }

  // Every game from here by period, and by rating band
  _xpYearTotals() {
    const { data } = this.xp;
    return [...data.moves.map((m) => m.cells), data.ended].map((c) => this._xpYears(c))
      .reduce((sum, y) => sum.map((v, i) => v + y[i]));
  }

  // One band's results: everything from it up, less everything from the next one up
  _xpInBand(cells, b) {
    const from = xpResults(cells, b, this.xp.era);
    const above = b < 4 ? xpResults(cells, b + 1, this.xp.era) : [0, 0, 0];
    return from.map((v, i) => v - above[i]);
  }

  _xpBandTotals() {
    const { data } = this.xp;
    return [1, 2, 3, 4].map((b) => xpSum([...data.moves.map((m) => m.cells), data.ended].map((c) => xpSum(this._xpInBand(c, b)))));
  }

  // Top 4 moves ordered by overall (unfiltered) game count so line colours stay stable while filtering
  _xpChartMoves(moves) {
    const byUci = new Map(moves.map((m) => [m.uci, m]));
    const overall = (this.xp.data?.moves || []).map((m) => ({
      uci: m.uci,
      allN: m.cells.reduce((s, v, i) => s + (i % 2 ? v : 0), 0),
    })).sort((a, b) => b.allN - a.allN);
    const out = [];
    for (const item of overall) {
      const m = byUci.get(item.uci);
      if (m && (m.n || item.allN)) out.push(m);
      if (out.length === 4) break;
    }
    return out;
  }

  // Only the lines are in the SVG, which is stretched to the plot. The text is HTML, so it keeps its size at any
  // width and follows the zoom. Every x label stands centred under its own point.
  _xpLineGraphHtml({ name, series, totals, axis, xTicks, activeFrom, hudFor }) {
    const last = totals.length - 1;
    const xOf = (i) => (100 * i) / last;
    const yOf = (share) => 100 * (1 - share / axis.top);
    const at = (i, share) => `${xOf(i).toFixed(2)},${yOf(share).toFixed(2)}`;
    const dot = (i, share, color, cls = "") => `<path d="M${at(i, share)}h0" stroke="${color}" class="xp-lg-dot${cls}"/>`;

    const grid = axis.marks.map((v) => `<path d="M0,${yOf(v).toFixed(2)}H100" class="xp-lg-grid${v ? "" : " is-base"}"/>`).join("")
      + xTicks.map(({ i }) => `<path d="M${xOf(i).toFixed(2)},0V100" class="xp-lg-grid is-tick"/>`).join("");
    const yLabels = axis.marks.map((v) => `<span class="xp-lg-y" style="top:${yOf(v).toFixed(2)}%">${Math.round(100 * v)}%</span>`).join("");
    const xLabels = xTicks.map(({ i, text }) => `<span class="xp-lg-x" style="left:${xOf(i).toFixed(2)}%">${escapeHtml(text)}</span>`).join("");

    // The points from lo to hi: a line where neighbours have a share, a dot where one stands alone
    const run = (s, lo, hi, cls) => {
      let d = "";
      let alone = "";
      for (let i = lo; i <= hi; i++) {
        if (s.shares[i] === null) continue;
        const before = i > lo && s.shares[i - 1] !== null;
        const after = i < hi && s.shares[i + 1] !== null;
        if (before || after) d += `${before ? "L" : "M"}${at(i, s.shares[i])}`;
        else alone += dot(i, s.shares[i], s.color, cls);
      }
      return (d ? `<path d="${d}" stroke="${s.color}" class="xp-lg-line${cls}"/>` : "") + alone;
    };

    const ends = [];
    const lines = series.map((s, idx) => {
      // Labelled at its last point the filter lets through, or else its last of all
      const end = s.shares.findLastIndex((v) => v !== null);
      let html = (activeFrom ? run(s, 0, activeFrom, " is-out") : "") + run(s, activeFrom, last, "");
      if (end >= 0) {
        const share = s.shares[end];
        if (end < last) html += `<path d="M${at(end, share)}H100" stroke="${s.color}" class="xp-lg-lead"/>`;
        html += dot(end, share, s.color);
        ends.push({ idx, san: s.san, pct: xpPct(share, 1), color: s.color, y: yOf(share) });
      }
      return `<g data-xp-move="${idx}">${html}</g>`;
    }).reverse().join(""); // the most played move is drawn last, over the others

    const placed = xpPlaceLabels(ends, 2, 98, 18);
    const leads = placed.map((e) => `<path d="M0,${e.y.toFixed(2)}L100,${e.at.toFixed(2)}" stroke="${e.color}" class="xp-lg-lead" data-xp-move="${e.idx}"/>`).join("");
    const labels = placed.map((e) => `<span class="xp-lg-lbl" data-xp-move="${e.idx}" style="top:${e.at.toFixed(2)}%"><b style="color:${e.color}">${escapeHtml(e.san)}</b> ${escapeHtml(e.pct)}</span>`).join("");

    const cols = totals.map((_, i) => {
      const x0 = Math.max(0, xOf(i - 0.5));
      const x1 = Math.min(100, xOf(i + 0.5));
      return `<g class="xp-lg-col" data-hud="${encodeHud(hudFor(i))}" data-hud-above><path d="M${xOf(i).toFixed(2)},0V100" class="xp-lg-guide"/>${
        series.map((s) => (s.shares[i] === null ? "" : dot(i, s.shares[i], s.color))).join("")
      }<rect x="${x0.toFixed(2)}" y="0" width="${(x1 - x0).toFixed(2)}" height="100" class="xp-lg-hit"/></g>`;
    }).join("");

    const summary = ends.map((e) => `${e.san} ${e.pct}`).join(", ");
    return `<div class="xp-lg" role="img" aria-label="${escapeHtml(`${name}. Latest: ${summary}`)}"><div class="xp-lg-plot">
      <svg class="xp-lg-svg" viewBox="0 0 100 100" preserveAspectRatio="none">${grid}${lines}${cols}</svg>
      <svg class="xp-lg-leads" viewBox="0 0 100 100" preserveAspectRatio="none">${leads}</svg>${yLabels}${xLabels}${labels}</div></div>`;
  }

  // Each move's share of the games in every period or rating band. null where there are too few to say.
  _xpGraphSeries(topMoves, counts, totals) {
    return topMoves.map((m, idx) => ({
      san: m.san,
      color: XP_LINE_COLORS[idx],
      shares: totals.map((n, i) => (n >= XP_FEW ? counts[idx][i] / n : null)),
    }));
  }

  _xpYearGraph(topMoves) {
    const totals = this._xpYearTotals();
    const last = totals.length - 1;
    const periodName = (i) => (i === 0 ? "Up to 1954" : i === last ? "Since 2025" : `${1950 + 5 * i}–${1954 + 5 * i}`);
    const counts = topMoves.map((m) => this._xpYears(m.cells));
    const hudFor = (i) => {
      const enough = totals[i] >= XP_FEW;
      return {
        title: periodName(i),
        badge: `${xpCount(totals[i])} game${totals[i] === 1 ? "" : "s"}`,
        rows: enough ? topMoves.map((m, idx) => ({
          k: m.san,
          v: `${xpCount(counts[idx][i])} · ${(100 * counts[idx][i] / totals[i]).toFixed(1)}%`,
          dot: XP_LINE_COLORS[idx],
        })) : [],
        note: enough ? "" : `Only ${totals[i]} game${totals[i] === 1 ? "" : "s"}, too few to plot`,
      };
    };
    return {
      name: "Popularity by year",
      series: this._xpGraphSeries(topMoves, counts, totals),
      totals,
      // Every 25 years: equal steps that take in both the first period and the last
      xTicks: [0, 5, 10, 15].map((i) => ({ i, text: String(1950 + 5 * i) })),
      activeFrom: Math.max(0, XP_ERA_PERIOD[this.xp.era] - 1),
      hudFor,
    };
  }

  _xpRatingGraph(topMoves) {
    const { band, side } = this.xp;
    const bands = [1, 2, 3, 4];
    const totals = this._xpBandTotals();
    const results = topMoves.map((m) => bands.map((b) => this._xpInBand(m.cells, b)));
    const hudFor = (i) => {
      const enough = totals[i] >= XP_FEW;
      return {
        title: XP_BAND_NAMES[bands[i]],
        badge: `${xpCount(totals[i])} game${totals[i] === 1 ? "" : "s"}`,
        rows: enough ? topMoves.map((m, idx) => {
          const res = results[idx][i];
          const n = xpSum(res);
          const sc = n ? ` · scores ${Math.round(100 * xpScore(res, side))}%` : "";
          return {
            k: m.san,
            v: `${xpCount(n)} · ${(100 * n / totals[i]).toFixed(1)}%${sc}`,
            dot: XP_LINE_COLORS[idx],
          };
        }) : [],
        note: enough ? "" : `Only ${totals[i]} game${totals[i] === 1 ? "" : "s"}, too few to plot`,
      };
    };
    return {
      name: "Popularity by rating",
      series: this._xpGraphSeries(topMoves, results.map((r) => r.map(xpSum)), totals),
      totals,
      xTicks: ["<2200", "2200", "2400", "2600+"].map((text, i) => ({ i, text })),
      activeFrom: Math.max(0, band - 1),
      hudFor,
    };
  }

  _xpPopularityHtml(moves, graph, graphs, toggle) {
    const { band, era } = this.xp;
    const topMoves = this._xpChartMoves(moves);
    if (!topMoves.length) return "";
    const hasYear = graphs.includes("year");
    const hasRating = graphs.includes("rating");
    const both = hasYear && hasRating;
    const year = hasYear && this._xpYearGraph(topMoves);
    const rating = hasRating && this._xpRatingGraph(topMoves);
    // One scale for both, so that a height means the same share in either
    const axis = xpAxis(Math.max(...[year, rating].filter(Boolean).flatMap((g) => g.series.flatMap((s) => s.shares))));
    const yearSub = `share of ${band ? `${XP_BAND_FLOOR[band]}+ ` : ""}games, five-year periods`;
    const ratingSub = `players' average${era ? `, since ${XP_ERA_SINCE[era]}` : ""}`;
    const yearCard = hasYear ? `<div class="xp-pop-card${graph === "year" ? " is-active" : ""}">
      <div class="xp-pop-head"><h3>Popularity by year</h3><small>${yearSub}</small></div>
      ${this._xpLineGraphHtml({ ...year, axis })}</div>` : "";
    const ratingCard = hasRating ? `<div class="xp-pop-card${graph === "rating" ? " is-active" : ""}">
      <div class="xp-pop-head"><h3>By rating</h3><small>${ratingSub}</small></div>
      ${this._xpLineGraphHtml({ ...rating, axis })}</div>` : "";
    return `<div class="xp-pane xp-pop-pane${both ? " has-both" : ""}">
      ${both ? `<div class="xp-head xp-pop-narrow-head"><h2>${graph === "year" ? "Popularity by year" : "Popularity by rating"}</h2>${toggle("chart", [["year", "By year"], ["rating", "By rating"]], graph, graphs)}</div>` : ""}
      <div class="xp-pop-grid${both ? "" : " is-single"}">${yearCard}${ratingCard}</div></div>`;
  }

  _xpGamesHtml(total) {
    const baseGames = this._xpTopGames(false);
    if (!baseGames.length) return "";
    const games = this._xpTopGames(true);
    const { gameResult = "all", gameSort = "rating", allGames, band, era } = this.xp;
    const shown = allGames ? games : games.slice(0, XP_TOP_SHOWN);
    const every = baseGames.length === total;
    const resOpts = [["all", "All"], ["1-0", "1–0"], ["1/2-1/2", "½–½"], ["0-1", "0–1"]];
    const sortOpts = [["rating", "Top rated"], ["newest", "Newest"]];
    const pills = (attr, opts, cur) => `<div class="scope-switcher">${opts.map(([v, label]) =>
      `<button type="button" class="scope-btn${v === cur ? " active" : ""}" data-${attr}="${v}" aria-pressed="${v === cur}">${label}</button>`).join("")}</div>`;
    const player = (name, elo, won) => `${won ? `<b class="xp-winner">${escapeHtml(name || "Unknown")}</b>` : escapeHtml(name || "Unknown")}${elo ? ` <span class="is-muted">${elo}</span>` : ""}`;
    const sub = every
      ? `every game from here${band || era ? ", with your filters" : ""}`
      : `the ${baseGames.length} highest rated${band || era ? ", with your filters" : ""}`;
    const body = shown.length
      ? `<table class="xp-table xp-games"><colgroup><col><col><col class="c-result"><col class="c-moves"><col class="c-year"><col class="c-event"></colgroup>
        <thead><tr><th>White</th><th>Black</th><th>Result</th><th class="num">Moves</th><th class="num">Year</th><th class="xp-event">Event</th></tr></thead>
        <tbody>${shown.map((g) => `<tr tabindex="0" data-game="${g.id}"><td>${player(g.white, g.white_elo, g.result === "1-0")}</td><td>${player(g.black, g.black_elo, g.result === "0-1")}</td>
          <td class="xp-result">${escapeHtml(String(g.result || "").replaceAll("1/2", "½"))}</td><td class="num is-muted">${g.plies ? Math.ceil(g.plies / 2) : "·"}</td><td class="num">${g.year || "·"}</td><td class="is-muted xp-event" title="${escapeHtml(g.event)}">${escapeHtml(g.event)}</td></tr>`).join("")}</tbody></table>
        ${games.length > XP_TOP_SHOWN ? `<div class="xp-games-foot"><button type="button" class="xp-link" data-xp-all-games>${allGames ? "Show fewer" : `Show all ${games.length}`}</button></div>` : ""}`
      : `<div class="xp-note">No ${escapeHtml(gameResult.replaceAll("1/2", "½"))} games among the ${baseGames.length} stored here.</div>`;
    return `<div class="xp-pane"><div class="xp-head xp-games-head"><h2>${every ? "Games" : "Model games"}</h2><small>${sub}</small><div class="xp-games-ctrl">${pills("xp-gres", resOpts, gameResult)}${pills("xp-gsort", sortOpts, gameSort)}</div></div>${body}</div>`;
  }

  _xpGamePgn(g) {
    const esc = (v) => (String(v || "?").replace(/\p{Cc}+/gu, " ").trim() || "?")
      .replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const rawRes = String(g.result || "*").trim();
    const res = ["1-0", "0-1", "1/2-1/2", "*"].includes(rawRes) ? rawRes : "*";
    const y = g.year ? String(g.year).padStart(4, "0") : "????";
    const m = g.month ? String(g.month).padStart(2, "0") : "??";
    const d = g.day ? String(g.day).padStart(2, "0") : "??";
    const tags = [
      ["Event", g.event || "?"],
      ["Site", g.site || "?"],
      ["Date", `${y}.${m}.${d}`],
      ["Round", g.round || "?"],
      ["White", g.white || "?"],
      ["Black", g.black || "?"],
      ["Result", res],
      ...(g.white_elo ? [["WhiteElo", String(g.white_elo)]] : []),
      ...(g.black_elo ? [["BlackElo", String(g.black_elo)]] : []),
    ];
    const moves = (g.san || []).map((san, i) => (i % 2 ? san : `${i / 2 + 1}. ${san}`)).join(" ");
    return `${tags.map(([k, v]) => `[${k} "${esc(v)}"]`).join("\n")}\n\n${moves} ${res}\n`;
  }

  async _xpGuessGame() {
    const { game, db, side } = this.xp;
    if (!game) return;
    const gameId = game.data.id;
    const atPly = game.at;
    const request = ++this.xp.request;
    try {
      const detail = await apiGet(`/api/explore/game-detail?${new URLSearchParams({ db, id: gameId })}`);
      if (request !== this.xp.request || this.activePage !== "explorer") return;
      const startMove = Math.max(1, side === "black" ? Math.floor(atPly / 2) + 1 : Math.floor((atPly + 1) / 2) + 1);
      this.startTemporaryGame(detail, { side: side === "black" ? "Black" : "White", startMove });
    } catch (err) {
      if (request === this.xp.request) this.showToast(`Could not start Guess the Move: ${err.message}`, "bad", 6000);
    }
  }

  _xpSaveGameDialog(pgn, label = "this game", onSaved = null) {
    const master = this._books("game");
    const mine = this._books("mine");
    const opts = [
      master.length ? `<optgroup label="Master games">${master.map((b) => `<option value="game:${escapeHtml(b.name)}">${escapeHtml(b.display_name)}</option>`).join("")}</optgroup>` : "",
      mine.length ? `<optgroup label="My games">${mine.map((b) => `<option value="mine:${escapeHtml(b.name)}">${escapeHtml(b.display_name)}</option>`).join("")}</optgroup>` : "",
      `<option value="__new__">+ New book…</option>`,
    ].join("");
    const hasExisting = master.length + mine.length > 0;
    const { dlg } = this._libraryDialog("Save game to a book", `
      <p>Copy <strong>${escapeHtml(label)}</strong> into one of your game books.</p>
      <label class="lib-field"><span>Book</span><select name="target">${opts}</select></label>
      <div class="lib-row xp-save-new${hasExisting ? " hidden" : ""}" data-save-new>
        <label class="lib-field"><span>New book name</span><input type="text" name="title" maxlength="80" autocomplete="off" placeholder="e.g. Model games"></label>
        <label class="lib-field"><span>Kind</span><select name="kind"><option value="game">Master games</option><option value="mine">My games</option></select></label>
      </div>`,
    "Save", async () => {
      const form = new FormData(dlg.querySelector("form"));
      const target = String(form.get("target") || "");
      if (target === "__new__") {
        const title = String(form.get("title") || "").trim().replace(/\s+/g, " ");
        const kind = String(form.get("kind") || "game");
        if (!title) throw new Error("Give the new book a name");
        await this._libraryAction({ action: "add", kind, title, text: pgn }, `Saved to new book "${title}".`, true);
      } else {
        const idx = target.indexOf(":");
        const kind = target.slice(0, idx);
        const name = target.slice(idx + 1);
        const book = this._books(kind).find((b) => b.name === name);
        await this._libraryAction({ action: "append", kind, name, text: pgn }, `Saved to ${book?.display_name || name}.`, true);
      }
      onSaved?.();
    });
    const sel = dlg.querySelector('select[name="target"]');
    const newRow = dlg.querySelector("[data-save-new]");
    const sync = () => {
      newRow.classList.toggle("hidden", sel.value !== "__new__");
    };
    sel.addEventListener("change", sync);
    sync();
  }

  _xpGameHtml() {
    const { data: g, at } = this.xp.game;
    const resDisp = escapeHtml(String(g.result || "").replaceAll("1/2", "½"));
    const date = [g.year || "", g.month ? String(g.month).padStart(2, "0") : "", g.day ? String(g.day).padStart(2, "0") : ""].filter(Boolean).join("-");
    const place = [g.event, g.site].filter((s, i, all) => s && s !== "?" && all.indexOf(s) === i).join(", ");
    const round = g.round && g.round !== "?" ? `round ${g.round}` : "";
    return `<div class="xp-pane xp-opening"><h2>${escapeHtml(g.white || "Unknown")} ${g.white_elo ? `<small>${g.white_elo}</small>` : ""} – ${escapeHtml(g.black || "Unknown")} ${g.black_elo ? `<small>${g.black_elo}</small>` : ""}</h2>
      <div class="xp-facts"><b>${resDisp}</b>${[place, round, date].filter(Boolean).map((x) => `<span>${escapeHtml(x)}</span>`).join("")}</div>
      <div class="xp-buttons"><button type="button" class="btn btn-ghost btn-xs" data-xp-close-game title="Back to the position you came from (Esc)">← Explorer</button>
      <button type="button" class="btn btn-secondary btn-xs" data-xp-from-game title="See what else was played from the position on the board">Explore this position</button>
      <button type="button" class="btn btn-primary btn-xs" data-xp-guess title="Play Guess the Move from this position as a temporary game">Guess the Move from here</button>
      <button type="button" class="btn btn-secondary btn-xs" data-xp-save-game title="Copy this game into a Master Games or My Games book">Save to a book…</button></div></div>
      <div class="xp-pane xp-score">${xpMoveButtons(g.san, "data-game-ply", (ply) => (ply === at ? "is-current" : ""))} <b class="xp-result">${resDisp}</b></div>`;
  }

  _xpShowGameMove() {
    document.querySelector("#xp-right .xp-score .is-current")?.scrollIntoView({ block: "nearest" });
  }

  // ------------------------------------------------------------- the tree
  _xpTreeQuery() {
    const xp = this.xp;
    return String(new URLSearchParams({ ...this._xpWhere(), band: xp.band, era: xp.era }));
  }

  _xpFetchTree(key) {
    const xp = this.xp;
    if (xp.trees.has(key)) return Promise.resolve(xp.trees.get(key));
    if (xp._treePending?.key === key) return xp._treePending.promise;
    xp._treeAbort?.abort();
    const controller = (xp._treeAbort = new AbortController());
    const gen = xp._treeGen;
    const promise = apiGet(`/api/explore/tree?${key}`, controller.signal).then((tree) => {
      if (!controller.signal.aborted && xp._treeGen === gen) {
        xp.trees.set(key, tree);
        if (xp.trees.size > 100) xp.trees.delete(xp.trees.keys().next().value);
      }
      return tree;
    }).finally(() => {
      if (xp._treePending?.promise === promise) xp._treePending = null;
    });
    xp._treePending = { key, promise };
    return promise;
  }

  async _xpLoadTree() {
    const xp = this.xp;
    const key = this._xpTreeQuery();
    let tree;
    try {
      tree = await this._xpFetchTree(key);
    } catch (err) {
      if (err.name !== "AbortError" && key === this._xpTreeQuery()) {
        this.showToast(`Explorer: ${err.message}`, "bad", 6000);
      }
      return;
    }
    const el = document.getElementById(xp.treeId);
    if (el && key === this._xpTreeQuery()) el.innerHTML = this._xpTreeHtml(tree.lines);
  }

  // Moves from left to right; each line ends with its result
  _xpTreeHtml(lines) {
    if (!lines.length) return `<div class="xp-note">Too few games for a tree. The table has them all.</div>`;
    const { side, data, band, era } = this.xp;
    const at = this._xpBase() + this.xp.at;
    const total = xpSum([...this._xpMoves().map((m) => m.n), ...xpResults(data.ended, band, era)]) || 1;
    const who = side === "white" ? "White" : "Black";
    const book = this._xpHasRepertoire();
    const useMemory = book && (this.xp.treeColor || "memory") === "memory";
    const rootIds = this._xpYours().lines || [];
    const rootMoves = this.xp.line.slice(0, this.xp.at).map((m) => m.uci);
    const inBook = (node) => book && Boolean(node.book?.includes(who));
    const COLS = this.xp.columns;
    const W = COLS === 4 ? 14.5 : 20; // a card's width, and from one column to the next, in %
    const STEP = COLS === 4 ? 17.3 : 23.5;
    let rows = 0;
    let covered = 0;
    let cards = "";
    let links = "";
    let ends = "";
    let gapCount = 0;
    const dueIds = new Set();

    // Returns the row a move is drawn in: its most played reply's
    const draw = (node, before, parentInBook, parentIds, parentN) => {
      const depth = before.length;
      const line = [...before, node];
      const x = depth * STEP;
      const next = depth < COLS - 1 ? node.kids : [];
      const nodeInBook = inBook(node);
      const nodeIds = book ? (node.lines?.[who] || []) : [];
      const nodeRows = nodeInBook ? this._xpRows(nodeIds) : [];
      const dueRows = nodeRows.filter((r) => r.state === "due");
      for (const r of dueRows) dueIds.add(r.id);

      const kids = next.map((k) => draw(k, line, nodeInBook, nodeIds, node.n));
      const row = kids.length ? kids[0] : rows++;
      next.forEach((k, i) => {
        const [a, b] = [x + W, x + STEP];
        const mid = (a + b) / 2;
        links += `<path d="M${a},${row + 0.5}C${mid},${row + 0.5} ${mid},${kids[i] + 0.5} ${b},${kids[i] + 0.5}" stroke-width="${(1.5 + (9 * k.n) / total).toFixed(1)}"${inBook(k) ? ` class="is-book"` : ""}/>`;
      });

      const rootWhite = data.fen.split(" ")[1] === "w";
      const moveIsWhite = depth % 2 === 0 ? rootWhite : !rootWhite;
      const isOppMove = moveIsWhite !== (who === "White");
      const ready = Boolean(node.ready?.includes(who));
      const via = book ? (node.via?.[who] || null) : null;
      const viaCovers = this._xpViaCovers(via);
      const isGap = book && parentInBook && isOppMove && !ready && !viaCovers
        && node.share >= XP_GAP_SHARE && node.n >= this._xpGapFloor(parentN);
      if (isGap) gapCount++;

      const text = line.map((m, i) => (i && (at + i) % 2 ? m.san : `${xpMoveNo(at + i)}${(at + i) % 2 ? "" : " "}${m.san}`)).join(" ");
      const hud = { ...xpBarHud(text, node.result, side) };
      hud.rows = [{ k: "Chosen", v: `${xpPct(node.share, 1)} of the time` }, ...hud.rows];
      if (book) {
        if (nodeInBook) {
          const started = nodeRows.filter((r) => r.status).sort((a, b) => a.stability - b.stability);
          const mid = started[Math.floor(started.length / 2)];
          hud.note += `. In your ${who} repertoire (${nodeRows.length} line${nodeRows.length === 1 ? "" : "s"}${mid ? `, median memory ${mid.stability_text}` : ""}${dueRows.length ? `, ${dueRows.length} due` : ""}).`;
        } else if (viaCovers) {
          hud.note += `. ${this._xpViaTitle(via)}`;
        } else if (isGap) {
          hud.note += `. Gap: no prepared ${who} reply yet.${via ? ` (${this._xpViaTitle(via)})` : ""}`;
        } else {
          hud.note += `. Not in your ${who} repertoire.`;
        }
      }

      let edgeColor = xpColor(xpScore(node.result, side), side);
      if (useMemory) {
        if (nodeInBook) {
          const started = nodeRows.filter((r) => r.status).sort((a, b) => a.stability - b.stability);
          const mid = started[Math.floor(started.length / 2)];
          edgeColor = mid ? memoryColor({ ...mid, status: "solved" }) : "var(--border)";
        } else {
          edgeColor = "transparent";
        }
      }

      const top = `calc(${row} * var(--xp-row) + 0.2rem)`;
      const lineUcis = line.map((m) => m.uci).join(" ");
      const lineSans = line.map((m) => m.san).join(" ");
      const cls = `xp-card${nodeInBook ? " is-book" : isGap ? " is-gap" : viaCovers ? " is-via" : ""}`;
      const dueDot = useMemory && dueRows.length ? `<span class="xp-due-dot" title="${dueRows.length} due now"></span>` : "";
      let rightPart = `<i>${xpPct(node.share, 1)}</i>`;
      if (viaCovers) {
        rightPart = `<i class="xp-card-via" title="${escapeHtml(this._xpViaTitle(via))}">via ${escapeHtml(via.san[0])}</i>`;
      }
      const style = `left:${x}%;width:${W}%;top:${top};${isGap || viaCovers ? "" : `border-left-color:${edgeColor}`}`;
      if (isGap) {
        const parentUcis = [...rootMoves, ...before.map((m) => m.uci)].join(" ");
        const pIds = (parentIds.length ? parentIds : rootIds).join(",");
        const pFen = node.parent_fen || (!depth ? (data.fen || "") : "");
        cards += `<div class="${cls}" style="${style}" data-line="${lineUcis}" data-sans="${escapeHtml(lineSans)}" data-hud="${encodeHud(hud)}" data-hud-wait><button type="button" class="xp-card-main" data-line="${lineUcis}" data-sans="${escapeHtml(lineSans)}"><b>${escapeHtml(node.san)}</b></button><button type="button" class="xp-card-reply" data-xp-reply="${node.uci}" data-xp-parent="${parentUcis}" data-xp-lines="${escapeHtml(pIds)}" data-xp-fen="${escapeHtml(pFen)}" title="Open repertoire editor to add a reply" aria-label="Add reply to ${escapeHtml(node.san)}"><span class="xp-wide">+ Reply</span><span class="xp-tight">+</span></button></div>`;
      } else {
        cards += `<button type="button" class="${cls}" style="${style}" data-line="${lineUcis}" data-sans="${escapeHtml(lineSans)}" data-hud="${encodeHud(hud)}" data-hud-wait><span class="xp-card-move"><b>${escapeHtml(node.san)}</b>${dueDot}</span>${rightPart}</button>`;
      }
      if (!next.length) {
        covered += node.n;
        if (depth < COLS - 1) links += `<path class="is-dotted" d="M${x + W},${row + 0.5}L${(COLS - 1) * STEP + W},${row + 0.5}"/>`;
        ends += `<div class="xp-tree-end" style="top:${top}"><div ${hudAttrs(xpBarHud(text, node.result, side), "")}>${xpBar(node.result)}</div><span>${xpShort(node.n)}</span></div>`;
      }
      return row;
    };
    lines.forEach((node) => draw(node, [], rootIds.length > 0, rootIds, total));

    const treeBar = book ? `<div class="xp-tree-bar">
      <span class="xp-tree-bar-lbl">Colour by</span>
      <div class="scope-switcher">
        <button type="button" class="scope-btn${useMemory ? " active" : ""}" data-xp-tcolor="memory" aria-pressed="${useMemory}">Memory</button>
        <button type="button" class="scope-btn${!useMemory ? " active" : ""}" data-xp-tcolor="score" aria-pressed="${!useMemory}">Database score</button>
      </div>
      <div class="xp-tree-summary">
        ${gapCount ? `<span class="xp-gap">${gapCount} gap${gapCount === 1 ? "" : "s"}</span>` : ""}
        ${dueIds.size ? `${gapCount ? " · " : ""}<span class="xp-tree-due">${dueIds.size} line${dueIds.size === 1 ? "" : "s"} due</span><button type="button" class="btn btn-secondary btn-xs" data-xp-drill-due="${escapeHtml([...dueIds].join(","))}" title="Drill these due lines on the Openings page">Drill ${dueIds.size} due</button>` : ""}
      </div>
    </div>` : "";

    const key = useMemory
      ? `<span>Median memory of your lines:</span><i class="is-mem"></i><span>1 day to 3 weeks</span><span class="xp-due-dot"></span><span>due</span><span class="xp-swatch is-gap"></span><span>5%+ of games, no reply yet</span>`
      : `${book ? `<span class="xp-swatch is-book"></span><span>In your repertoire</span><span class="xp-swatch"></span><span>Not in it</span>` : ""}<span>Left edge: ${who} scores ${Math.round(100 * xpUsual(side) - 8)}%</span><i></i><span>${Math.round(100 * xpUsual(side) + 8)}%</span>`;

    return `${treeBar}<div class="xp-tree-head">${Array.from({ length: COLS }, (_, i) => `<span style="left:${i * STEP}%">${xpMoveNo(at + i)} ${(at + i) % 2 ? "Black" : "White"}</span>`).join("")}<span style="left:69%">${XP_WDL_HEAD}</span><span style="right:0">Games</span></div>
      <div class="xp-tree-body" style="height:calc(${rows} * var(--xp-row))"><svg viewBox="0 0 100 ${rows}" preserveAspectRatio="none" aria-hidden="true">${links}</svg>${cards}${ends}</div>
      <div class="xp-key">${key}<span class="xp-key-note">Percentages: how often each move is chosen. ${rows === 1 ? "This line covers" : `These ${rows} lines cover`} ${xpPct(covered, total)} of the games.</span></div>`;
  }
});
