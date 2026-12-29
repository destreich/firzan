/**
 * Firzan: the Games page. Your master games and your own, to play through, analyse and edit.
 * The book editor (bookeditor.js) is the same page with a book's exercises or chapters in place of the games.
 *
 * Every change is one request (see gameedit.py on the server), saved at once in the book's PGN file and
 * answered with the game as it is now. Undo and redo put back the game's earlier text. What the engine
 * found is kept by position on the server, and comes with the game.
 */

const GV_NOTE_DELAY_MS = 900;
const GV_POLL_MS = 700;
const GV_DEEPER = 4; // how much deeper an analysis can go once every move has the depth in Settings
const GV_UNDO_KEPT = 200;
const GV_QUALITY = [[3, "Brilliant"], [1, "Good"], [5, "Interesting"], [6, "Dubious"], [2, "Mistake"], [4, "Blunder"]];
const GV_BALANCE = [[18, "White is winning"], [16, "White is better"], [14, "White is slightly better"], [10, "Equal"],
  [13, "Unclear"], [15, "Black is slightly better"], [17, "Black is better"], [19, "Black is winning"]];
const GV_GLYPHS = { 1: "!", 2: "?", 3: "!!", 4: "??", 5: "!?", 6: "?!", 10: "=", 13: "∞", 14: "⩲", 15: "⩱", 16: "±", 17: "∓", 18: "+−", 19: "−+" };
const GV_ARROWS = { green: "#22c55e", red: "#ef4444", blue: "#3b82f6", yellow: "#f59e0b" };
// How much of the winning chances (-1 to 1) a move gives away, as Lichess counts them
const GV_SPLITS = { left: [44, 25, 65], list: [33, 12, 75], moves: [50, 25, 75], note: [80, 25, 88] }; // %: usual, least, most
const GV_TREE_WIDE = 560; // px: room for four moves next to each other in the tree
const GV_SLIPS = [[0.3, "blunder"], [0.2, "mistake"], [0.1, "inaccuracy"]];
const GV_SLIP_GLYPHS = { blunder: "??", mistake: "?", inaccuracy: "?!" };

// "blunder", "mistake", "inaccuracy" or "" for a move, from the evaluations before and after it
function slipOf(before, after, move) {
  const a = evalWinningChances(before);
  const b = evalWinningChances(after);
  if (a === null || b === null || before.pv?.[0]?.uci === move.uci) return "";
  const lost = move._parent.turn === "w" ? a - b : b - a;
  return GV_SLIPS.find(([least]) => lost >= least)?.[1] || "";
}

// How the Games page was left: "panes" (their sizes), "list" (its columns, order and book) and "game".
// The browser keeps it for this window, and the app's settings for the next start: the app then has
// another address, for which the browser keeps nothing. Your other devices each keep their own.
const gvKept = (what) => {
  try {
    return JSON.parse(localStorage.getItem(`viewer_${what}`)) || null;
  } catch {
    return null;
  }
};
let gvKeepTimer = 0;
function gvKeep(what, value) {
  localStorage.setItem(`viewer_${what}`, JSON.stringify(value));
  if (SCID_REMOTE) return;
  clearTimeout(gvKeepTimer);
  gvKeepTimer = setTimeout(() => {
    apiPost("/api/settings", { games_page: { panes: gvKept("panes"), list: gvKept("list"), game: gvKept("game") } }).catch(() => {});
  }, 300);
}

mixinMethods(FirzanApp, class ViewerMethods {
  _initViewer() {
    // `open`: the game on the page: what the server sent, `node` (the move on the board), undo and redo.
    // The Games page and the book editor each have one, and `kept` is the other's. `book`: the book in
    // the editor; `setup`: a position being set up there; `removed`: the games deleted here, last one last
    this.gv = { open: null, timer: 0, analysis: null, hover: null, hot: null, page: "viewer", kept: null, book: null, setup: null, removed: [] };
    // The Explorer's own drawing, with a line, a side and a place of its own: `this.xp` in there is this
    const pane = Object.assign(Object.create(this.xp), {
      treeId: "gv-xp-tree", start: "", line: [], at: 0, data: null, game: null, side: "white", request: 0,
      sort: "games", sortDir: "desc", treeColor: "memory",
      _abort: null, _treeAbort: null, _treePending: null, _movesCache: null,
    });
    this.gvXp = Object.create(this, { xp: { value: pane } });
    this.gvBoard = new window.ChessBoardWidget(document.getElementById("gv-board"), {
      onMove: (uci) => this._gvPlay([uci]),
      outerRanks: document.getElementById("gv-outer-ranks"),
      outerFiles: document.getElementById("gv-outer-files"),
    });
    const on = (id, type, fn, opts) => document.getElementById(id).addEventListener(type, fn, opts);
    on("gv-start", "click", () => this._gvGo("Home"));
    on("gv-back", "click", () => this._gvGo("ArrowLeft"));
    on("gv-fwd", "click", () => this._gvGo("ArrowRight"));
    on("gv-end", "click", () => this._gvGo("End"));
    on("gv-flip", "click", () => this._gvFlip());
    this._initGameList();
    this._initBookEditor();
    this._initViewerSplits();
    this._initViewerTree();
    on("gv-explore", "click", () => this._gvExplore());
    on("gv-guess", "click", () => this._gvGuess());
    on("gv-undo", "click", () => this._gvUndo("undo", "redo"));
    on("gv-redo", "click", () => this._gvUndo("redo", "undo"));
    on("gv-analyze", "click", () => this._gvAnalyzeClick());
    on("gv-board", "wheel", (e) => {
      if (e.ctrlKey || !this.gv.open) return;
      e.preventDefault();
      this._gvGo(e.deltaY > 0 ? "ArrowRight" : "ArrowLeft");
    }, { passive: false });
    on("gv-moves", "click", (e) => {
      const el = e.target.closest("[data-nid]");
      if (el) this._gvShow(this.gv.open.nodes.get(Number(el.dataset.nid)), true);
    });
    on("gv-tools", "click", (e) => {
      const tool = e.target.closest("[data-tool]")?.dataset.tool;
      if (tool === "up") this._gvChange("up");
      else if (tool === "start") this._gvChange("start");
      else if (tool === "delete") this._gvDelete();
    });
    on("gv-marks", "click", (e) => {
      const mark = Number(e.target.closest("[data-mark]")?.dataset.mark);
      if (mark) this._gvMark(mark);
    });
    const note = document.getElementById("gv-note");
    note.addEventListener("input", () => {
      clearTimeout(this.gv.timer);
      this.gv.timer = setTimeout(() => this._gvSaveNote(), GV_NOTE_DELAY_MS);
    });
    note.addEventListener("blur", () => this._gvSaveNote());
    note.addEventListener("keydown", (e) => {
      if (e.key === "Escape") note.blur();
    });
    window.addEventListener("pagehide", () => {
      this._gvSaveNote();
      this._gvStopAnalysis();
    });
    const svg = document.getElementById("gv-graph");
    svg.addEventListener("pointermove", (e) => this._gvHover(evalGraphPlyAt(svg, this._gvLine().length, e)));
    svg.addEventListener("pointerleave", () => this._gvHover(null));
    on("gv-slips", "click", (e) => {
      const btn = e.target.closest("[data-slip]");
      if (btn) this._gvNextSlip(btn.dataset.slip, btn.dataset.turn);
    });
    svg.addEventListener("click", (e) => this._gvShow(this._gvLine()[evalGraphPlyAt(svg, this._gvLine().length, e)], true));
    new ResizeObserver(() => this._gvGraph()).observe(svg);

    this.gvEngine = new EnginePanel(this, "gv", {
      fen: () => (this._onViewer() && this.gv.open && !this.gv.setup ? this.gv.open.node.fen : null),
      ply: () => {
        const node = this.gv.open?.node;
        return node ? 2 * (node.fullmove - 1) + (node.turn === "b" ? 1 : 0) : 0;
      },
      flipped: () => Boolean(this.gv.open?.flipped),
      playable: () => !this.gv.setup,
      play: (moves) => this._gvPlay(moves.map((m) => m.uci)),
      saved: () => this.gv.open && this._gvEval(this.gv.open.node),
      toggled: (on) => { // one Stockfish at a time
        if (!on || !this.gv.analysis) return;
        this._gvStopAnalysis();
        this._gvMoves();
        this._gvAnalysisHead();
        this._gvGraph();
      },
      changed: (evals) => {
        this._gvKeepLive();
        EnginePanel.column(document.getElementById("gv-tree-body"), this.gvEngine?.on || false, evals);
        this._gvDrawArrows();
      },
    });
  }

  _onViewer(page = this.activePage) {
    return page === "viewer" || page === "book";
  }

  // The other of the two pages: each has its own game open
  _gvTurnTo(page) {
    const { gv } = this;
    if (gv.page === page) return;
    this._gvSaveNote();
    this._gvStopAnalysis();
    Object.assign(gv, { page, open: gv.kept, kept: gv.open, setup: null, opening: null });
    this._gvRequest = (this._gvRequest || 0) + 1; // a game still on its way was for the page left
    if (gv.open) gv.open.shown = null;
    const el = document.getElementById("page-viewer");
    el.classList.toggle("is-book", page === "book");
    el.classList.remove("is-setup");
  }

  async loadViewer() {
    this._gvTurnTo("viewer");
    this._renderViewerList();
    this._xpOpenDb().then(() => this._gvTree(true));
    const id = this.gv.open?.id || gvKept("game");
    if (this._viewerGame(id)) await this.openGame(id, true);
    else this._openFirstGame();
  }

  _viewerGame(id) {
    return (this.state?.games || []).find((g) => g.id === id);
  }

  _openFirstGame() {
    const first = this._viewerRows()[0];
    document.getElementById("page-viewer").classList.toggle("is-empty", !first && !this.gv.open);
    return first && this.openGame(first.id);
  }

  // Show a book's games on the page (from the Library)
  openBookGames(book) {
    this._gvTurnTo("viewer");
    this._gvListSet({ book: `${book.kind}/${book.name}` });
    this._gvClearFilters();
    if (!book.cards.some((g) => g.id === this.gv.open?.id)) this._gvClose();
    this.showPage("viewer", false, true);
  }

  _gvClose() {
    this._gvSaveNote();
    this._gvStopAnalysis();
    this.gv.open = null;
    gvKeep("game", null);
  }

  // ------------------------------------------------------------- opening a game
  // `again`: it may be open already, and is only brought up to date
  // Done when the game is on the page, also when it was already on its way
  openGame(id, again = false) {
    const { gv } = this;
    if ((gv.opening ?? gv.open?.id) !== id || again) gv.arriving = this._gvFetchGame(id);
    return gv.arriving;
  }

  async _gvFetchGame(id) {
    const { gv } = this;
    const was = gv.open;
    gv.opening = id; // chosen, but not here yet
    this._gvSaveNote();
    if (was && was.id !== id) this._gvStopAnalysis();
    const request = (this._gvRequest = (this._gvRequest || 0) + 1);
    let view;
    try {
      await was?.saving;
      view = await apiGet(`/api/games/view/${encodeURIComponent(id)}`);
    } catch (err) {
      if (request !== this._gvRequest) return;
      gv.opening = null;
      this.showToast(`Could not open the game: ${err.message}`, "bad");
      return;
    }
    if (request !== this._gvRequest) return;
    gv.opening = null;
    if (gv.open?.id === id) {
      const open = gv.open;
      if (open.base === view.base) Object.assign(open.evals, view.evals);
      else if (!open.busy) this._gvTake(open, view, this._gvPath(open.node));
      this._renderViewer();
      return;
    }
    const game = view.game;
    const side = view.side || (game.mine ? "" : "White");
    gv.open = { id, undo: [], redo: [], saving: Promise.resolve(), busy: 0, flipped: side === "Black" };
    this._gvTake(gv.open, view, []);
    gvKeep("game", id);
    document.getElementById("page-viewer").classList.remove("is-empty");
    this._gvMarkOpen();
    document.getElementById("gv-moves").scrollTop = 0;
    this._gvStatus("");
    this._renderViewer();
  }

  // The game as the server has it now, with the move at `path` on the board
  _gvTake(open, view, path) {
    for (const key of ["game", "tree", "text", "base", "ratings", "tags", "evals", "index", "side", "lines"]) open[key] = view[key];
    open.nodes = indexTree(view.tree);
    let node = view.tree;
    for (const i of path) {
      if (!node.children[i]) break;
      node = node.children[i];
    }
    open.node = node;
    if (open.book) return;
    const list = this.state.games;
    const i = list.findIndex((g) => g.id === open.id);
    if (i >= 0) list[i] = view.game;
  }

  _gvPath(node) {
    const path = [];
    for (let n = node; n._parent; n = n._parent) path.unshift(n._parent.children.indexOf(n));
    return path;
  }

  // The main line, from the start position
  _gvLine() {
    const line = [];
    for (let n = this.gv.open?.tree; n; n = getMainlineChild(n)) line.push(n);
    return line;
  }

  _gvEval(node) {
    return this.gv.open.evals[node.fen.split(" ").slice(0, 4).join(" ")] || (Object.keys(node.legal).length ? null
      : { over: !node.check_sq ? "1/2-1/2" : node.turn === "w" ? "0-1" : "1-0", cp: !node.check_sq ? 0 : node.turn === "w" ? -10000 : 10000 });
  }

  // What the live engine finds is kept by the server too: show it on coming back to the move
  _gvKeepLive() {
    const { found, fen, on } = this.gvEngine;
    const open = this.gv.open;
    if (!on || !open || !found?.lines?.length || found.depth < 12 || fen !== open.node.fen) return;
    const key = fen.split(" ").slice(0, 4).join(" ");
    if (!open.evals[key]?.pv || (open.evals[key].depth || 0) <= found.depth) open.evals[key] = { ...found.lines[0], depth: found.depth };
  }

  // ------------------------------------------------------------- drawing it
  _renderViewer() {
    const { open } = this.gv;
    if (!open) return;
    this._gvTitle();
    this._gvMoves();
    this._gvShow(open.node, false, true);
  }

  _gvFacts(game) {
    return [game.event, game.site.replace(/^https?:\/\//, ""), game.round && `Round ${game.round}`, gvDate(game.date),
      game.annotator && `Notes by ${game.annotator}`].filter(Boolean).join(" · ");
  }

  _gvTitle() {
    if (this.gv.open.book) {
      this._bkDetails();
      return;
    }
    const { game, ratings } = this.gv.open;
    const name = (who, rating) => `${escapeHtml(who || "?")}${rating && rating !== "0" ? ` <small>${escapeHtml(rating)}</small>` : ""}`;
    document.getElementById("gv-title").innerHTML = `<h2>${name(game.white, ratings[0])} – ${name(game.black, ratings[1])}
      <span>${gvResult(game.result)}</span></h2>
      <p><span title="${escapeHtml(this._gvFacts(game))}">${escapeHtml(this._gvFacts(game))}</span>
        <button type="button" class="btn btn-ghost btn-xs" data-details title="See and edit everything the PGN says about this game">Details</button>
        <button type="button" class="btn btn-ghost btn-xs" data-delete title="Delete this game from ${escapeHtml(game.db_label)}">Delete game</button></p>`;
  }

  _gvMoves() {
    const { open } = this.gv;
    const { html } = moveListHtml(open.tree, {
      full: true,
      row: open.book ? (node) => this._bkStartRow(node) : undefined,
      button: (node, isMain) => {
        if (open.book) return { tail: this._bkLineEnd(node) };
        const ev = isMain ? this._gvEval(node) : null;
        if (!ev || ev.over) return {};
        const slip = slipOf(this._gvEval(node._parent), ev, node);
        const hud = slip ? hudAttrs(this._gvEvalHud(node), "") : "";
        return { tail: `<span class="mv-eval${slip ? ` is-${slip}` : ""}" ${hud}>${evalText(ev)}</span>` };
      },
    });
    const intro = open.tree.comment;
    document.getElementById("gv-moves").innerHTML = (intro || open.book
      ? `<div class="gv-intro${intro ? "" : " is-muted"}" data-nid="${open.tree.nid}">${escapeHtml(intro || this._bkIntroHint())}</div>` : "") +
      (html || (open.book ? `<div class="gv-none">Play the first move on the board.</div>` : ""));
    if (open.book) return;
    document.getElementById("gv-guess").disabled = !open.tree.children.length;
    this._gvGraph();
    this._gvAnalysisHead();
  }

  // Put a move on the board
  _gvShow(node, sound = false, stay = false) {
    const { open } = this.gv;
    if (!open || !node) return;
    if (this.gv.setup) {
      this._bkDrawSetup();
      return;
    }
    if (node !== open.node) {
      this._gvSaveNote();
      if (sound && node._parent === open.node) this._playMoveSound(node.san, node, this.gvBoard);
    }
    const changed = open.shown !== node;
    open.node = open.shown = node;
    const badge = resolveNagBadge(node.nags);
    this.gvBoard.show({
      fen: node.fen, flipped: open.flipped, interactive: true, legal: node.legal, lastMove: node.uci || null, checkSq: node.check_sq,
      arrows: this._gvArrows(), nagBadge: badge && node.uci ? { sq: node.uci.slice(2, 4), sym: badge.sym, color: badge.color } : null,
      clearDrawings: changed,
    });
    const rings = node.arrows.filter(([from, to]) => from === to);
    if (changed && rings.length) {
      for (const [sq, , color] of rings) this.gvBoard.userCircles.set(sq, GV_ARROWS[color] || GV_ARROWS.green);
      this.gvBoard._renderOverlay();
    }
    const moves = document.getElementById("gv-moves");
    moves.querySelectorAll(".active").forEach((el) => el.classList.remove("active"));
    const active = moves.querySelector(`.mv-btn[data-nid="${node.nid}"], .gv-intro[data-nid="${node.nid}"]`);
    active?.classList.add("active");
    if (!stay && window.innerWidth > 1000) active?.scrollIntoView({ block: "nearest" });
    for (const [id, off] of [["gv-start", !node._parent], ["gv-back", !node._parent], ["gv-fwd", !node.children.length], ["gv-end", !node.children.length]]) {
      document.getElementById(id).disabled = off;
    }
    this._gvNote();
    this._gvTools();
    if (open.book) this._bkShown();
    else this._gvGraph();
    this._gvTree();
    this.gvEngine.sync();
    this.gvEngine.render();
  }

  _gvDrawArrows() {
    this.gvBoard.arrows = this._gvArrows();
    this.gvBoard._renderOverlay();
  }

  _gvArrows() {
    const node = this.gv.open?.node;
    if (!node) return [];
    return [...node.arrows.filter(([from, to]) => from !== to)
      .map(([from, to, color]) => ({ from, to, color: GV_ARROWS[color] || GV_ARROWS.green, width: 11, opacity: 0.78 })), ...this.gvEngine.arrow(), ...(!this.gv.hot ? []
      : [{ from: this.gv.hot.slice(0, 2), to: this.gv.hot.slice(2, 4), color: "var(--accent)", width: 15, opacity: 0.92 }])];
  }

  _gvLabel(node) {
    if (!node._parent) return "the introduction";
    return `${node._parent.fullmove}${node._parent.turn === "w" ? "." : "…"}${node.san}`;
  }

  _gvNote() {
    const { open } = this.gv;
    const { node } = open;
    document.getElementById("gv-note-label").textContent = open.book?.kind === "exercise" && !node._parent ? "Question or hint" : node._parent ? this._gvLabel(node) + (node.nag_text ? ` ${node.nag_text}` : "") : "Introduction";
    const row = (list) => `<div class="gv-glyphs">${list.map(([n, title]) =>
      `<button type="button" data-mark="${n}" title="${title}" aria-pressed="${node.nags.includes(n)}">${GV_GLYPHS[n]}</button>`).join("")}</div>`;
    document.getElementById("gv-marks").innerHTML = node._parent ? row(GV_QUALITY) + row(GV_BALANCE) : "";
    const note = document.getElementById("gv-note");
    // While you type, your own words stay as you typed them
    if (open.noteOf === node.nid && document.activeElement === note && open.noteGame === open.id) return;
    note.value = node.comment;
    note.placeholder = open.book ? this._bkNoteHint(node) : node._parent ? "Add a note to this move" : "Add an introduction to the game";
    Object.assign(open, { noteOf: node.nid, noteGame: open.id });
  }

  _gvTools() {
    const { open } = this.gv;
    const { node } = open;
    const i = node._parent ? node._parent.children.indexOf(node) : 0;
    const up = !i ? "" : `<button type="button" class="btn btn-ghost btn-xs" data-tool="up" title="${i > 1 ? "One place higher among the moves here" : `Play this instead of ${escapeHtml(node._parent.children[0].san)}, which becomes a side line`}">${i > 1 ? "Move up" : "Make main move"}</button>`;
    document.getElementById("gv-tools").innerHTML = !node._parent ? "" : `${this._bkStartTool(node)}${up}<button type="button" class="btn btn-ghost btn-xs" data-tool="delete" title="Delete this move and everything after it (Delete)">Delete from ${escapeHtml(this._gvLabel(node))}</button>`;
    document.getElementById("gv-undo").disabled = !open.undo.length && !this._gvRemoved().length;
    document.getElementById("gv-redo").disabled = !open.redo.length;
  }

  _gvStatus(text) {
    document.getElementById("gv-saved").textContent = text;
  }

  // ------------------------------------------------------------- the Explorer's look at the position
  _initViewerTree() {
    const pane = document.getElementById("gv-tree");
    const body = document.getElementById("gv-tree-body");
    pane.addEventListener("click", (e) => {
      const hit = (name) => e.target.closest(`[data-${name}]`);
      let el;
      if ((el = hit("xp-view"))) this._xpSave({ view: el.dataset.xpView });
      else if ((el = hit("xp-sort"))) this.gvXp._xpToggleSort(el.dataset.xpSort);
      else if ((el = hit("xp-tcolor"))) this.gvXp.xp.treeColor = el.dataset.xpTcolor;
      else if ((el = hit("xp-drill-due"))) {
        const ids = (el.dataset.xpDrillDue || "").split(",").filter(Boolean);
        const { xp } = this.gvXp;
        const last = xp.at ? this.gvXp._xpLabel(xp.at - 1) : "";
        const label = last ? `Due through ${last}` : `${ids.length} due line${ids.length === 1 ? "" : "s"}`;
        if (ids.length) this._bkFresh().then((ok) => ok && this.drillLines(ids, this.gvXp._xpSideName(), last, label));
        return;
      } else if (hit("xp-clear")) this._xpSave({ band: 0, era: 0 });
      else if (hit("xp-sources")) return void this.showPage("databases");
      else if (hit("xp-drill")) {
        const { xp } = this.gvXp;
        const last = xp.at ? this.gvXp._xpLabel(xp.at - 1) : "";
        this._bkFresh().then((ok) => ok && this.drillLines(this.gvXp._xpYours().lines, this.gvXp._xpSideName(), last));
        return;
      } else if ((el = hit("xp-reply"))) {
        e.stopPropagation();
        const parentLine = el.dataset.xpParent ? el.dataset.xpParent.split(" ").filter(Boolean) : null;
        const parentLines = el.dataset.xpLines ? el.dataset.xpLines.split(",").filter(Boolean) : null;
        const parentFen = el.dataset.xpFen || "";
        const target = this.gvXp._xpResolveReplyTarget(el.dataset.xpReply, parentLine, parentLines, parentFen);
        if (target) this.openBookEditor(target.kind, target.bookName, target.opts);
        return;
      } else if ((el = hit("line"))) return void this._gvPlay(el.dataset.line.split(" "));
      else if ((el = hit("uci"))) return void this._gvPlay([el.dataset.uci]);
      else return;
      this._gvTreeDraw();
    });
    for (const [id, key] of [["gv-band", "band"], ["gv-era", "era"]]) {
      document.getElementById(id).addEventListener("change", (e) => {
        this._xpSave({ [key]: Number(e.target.value) });
        this._gvTreeDraw();
      });
    }
    body.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target.matches("tr[tabindex]")) e.target.click();
    });
    const hot = (uci) => {
      if (uci === this.gv.hot) return;
      this.gv.hot = uci;
      this._gvDrawArrows();
    };
    body.addEventListener("pointerover", (e) => {
      const row = e.target.closest("[data-uci],[data-line]");
      hot(row?.dataset.uci || row?.dataset.line?.split(" ")[0] || null);
    });
    body.addEventListener("pointerleave", () => hot(null));
    new ResizeObserver(() => {
      const columns = body.clientWidth >= GV_TREE_WIDE ? 4 : 3;
      if (columns === this.gvXp.xp.columns) return;
      this.gvXp.xp.columns = columns;
      this._gvTreeDraw();
    }).observe(body);
  }

  // Look up the position on the board, unless that's what the pane shows already
  async _gvTree(again = false) {
    const { open } = this.gv;
    const { xp } = this.gvXp;
    if (!open || !xp.ready || !this._onViewer() || this.gv.setup) return;
    const line = this._gvPlayed();
    const start = this._isStandardStartFen(open.tree.fen) ? "" : open.tree.fen;
    const place = `${start} ${line.map((m) => m.uci).join(" ")}`;
    const side = open.flipped ? "black" : "white";
    if (!again && place === xp.place) {
      if (side !== xp.side) {
        xp.side = side;
        this._gvTreeDraw();
      }
      return;
    }
    Object.assign(xp, { place, side });
    if (!xp.current) {
      xp.data = null;
      this._gvTreeDraw();
      return;
    }
    const request = ++xp.request;
    xp._abort?.abort();
    const controller = (xp._abort = new AbortController());
    const body = document.getElementById("gv-tree-body");
    const where = { db: xp.db, moves: line.map((m) => m.uci).join(","), games: "0", ...(start ? { start } : {}) };
    if (xp.view === "tree") {
      const treeKey = String(new URLSearchParams({ db: xp.db, moves: where.moves, ...(start ? { start } : {}), band: xp.band, era: xp.era }));
      this.gvXp._xpFetchTree(treeKey).catch(() => {});
    }
    try {
      await this._xpFetch(where, () => request === xp.request && this._onViewer(), (data) => {
        Object.assign(xp, { data, line, at: line.length, start });
        this.gv.hot = null;
        this._gvTreeDraw();
        body.scrollTop = 0;
      }, 600, controller.signal);
    } catch (err) {
      if (request !== xp.request || err.name === "AbortError") return;
      xp.data = null;
      body.innerHTML = `<div class="xp-note" role="alert">${escapeHtml(err.message)}</div>`;
    }
  }

  _gvTreeDraw() {
    const { gvXp } = this;
    const { xp } = gvXp;
    const { data, band, era, view, side } = xp;
    const body = document.getElementById("gv-tree-body");
    document.getElementById("gv-tree").classList.toggle("is-empty", !xp.current);
    if (!xp.current) {
      if (xp.ready) body.innerHTML = this._xpEmptyHtml();
      return;
    }
    document.getElementById("gv-tree-view").innerHTML = [["moves", "Table"], ["tree", "Tree"]].map(([v, label]) =>
      `<button type="button" class="scope-btn${v === view ? " active" : ""}" data-xp-view="${v}" aria-pressed="${v === view}">${label}</button>`).join("");
    for (const [id, options, value] of [["gv-band", XP_BANDS, band], ["gv-era", XP_ERAS, era]]) {
      const select = document.getElementById(id);
      select.innerHTML = options.map(([v, label]) => `<option value="${v}">${label}</option>`).join("");
      select.value = value;
    }
    if (!data) return;
    const name = data.opening?.name || (xp.start ? "Set-up position" : xp.at ? "Unnamed opening" : "Start position");
    const head = (text, bar = "") => `<div class="gv-tree-name"><h3>${data.opening ? `<b>${escapeHtml(data.opening.eco)}</b> ` : ""}${escapeHtml(name)}</h3><span>${text}</span>${bar}</div>`;
    if (data.search) {
      body.innerHTML = `${head("")}<div class="xp-note" role="status">Fewer than three games got here. Looking for them…</div>`;
      return;
    }
    const moves = gvXp._xpMoves();
    const ended = xpResults(data.ended, band, era);
    const result = moves.reduce((sum, m) => sum.map((v, i) => v + m.result[i]), ended);
    const total = xpSum(result);
    const text = `${xpCount(total)} game${total === 1 ? "" : "s"}`;
    const mine = gvXp._xpRepertoireHtml(moves);
    if (!total) {
      const clear = band || era ? ` <button type="button" class="xp-link" data-xp-clear>Clear filters</button>` : "";
      body.innerHTML = `${head(text)}${moves.length ? gvXp._xpTableHtml(moves, ended, total) : `<div class="xp-note">${band || era ? `No games here with these filters.${clear}` : "Nobody in the database got here."}</div>`}${gvXp._xpYours().lines.length ? mine : ""}`;
      return;
    }
    body.innerHTML = `${head(text, `<div ${hudAttrs(xpBarHud(name, result, side), "")}>${xpBar(result)}</div>`)}${view === "tree"
      ? `<div class="xp-tree" id="${xp.treeId}"></div>` : gvXp._xpTableHtml(moves, ended, total)}${mine}`;
    if (view === "tree") gvXp._xpLoadTree();
    else this.gvEngine.render(); // its evaluations next to the moves
  }

  // The app has started: the page as it was left the last time
  _gvRestore() {
    const kept = this.state.settings.games_page;
    // After a reload the window's own copy is the latest
    const reloaded = sessionStorage.getItem("viewer_restored");
    sessionStorage.setItem("viewer_restored", "1");
    if (SCID_REMOTE || !kept || reloaded) return;
    for (const [what, value] of Object.entries(kept)) localStorage.setItem(`viewer_${what}`, JSON.stringify(value));
    if (kept.panes) this._gvPlacePanes(kept.panes);
    Object.assign(this.gvList, kept.list);
  }

  // ------------------------------------------------------------- the lines between the panes
  // Dragged, moved with the arrow keys, or put back with a double click. The places are remembered.
  _initViewerSplits() {
    const grid = document.getElementById("gv-grid");
    const saved = gvKept("panes") || {};
    const place = (name, value) => {
      const [usual, least, most] = GV_SPLITS[name];
      if (Number.isFinite(value)) saved[name] = Math.max(least, Math.min(most, value));
      else delete saved[name];
      const now = saved[name] ?? usual;
      if (name in saved) grid.style.setProperty(`--gv-${name}`, `${now}%`);
      else grid.style.removeProperty(`--gv-${name}`);
      grid.querySelector(`[data-split="${name}"]`).setAttribute("aria-valuenow", String(Math.round(now)));
      return now;
    };
    const keep = () => gvKeep("panes", saved);
    this._gvPlacePanes = (panes) => Object.keys(GV_SPLITS).forEach((name) => place(name, panes[name]));
    for (const el of grid.querySelectorAll("[data-split]")) {
      const name = el.dataset.split;
      const rows = el.classList.contains("is-row");
      let now = place(name, saved[name]);
      el.addEventListener("focus", () => { now = saved[name] ?? now; });
      el.addEventListener("pointerdown", (e) => {
        if (e.button) return;
        e.preventDefault();
        el.setPointerCapture(e.pointerId);
        el.classList.add("is-dragged");
      });
      el.addEventListener("pointermove", (e) => {
        if (!el.hasPointerCapture(e.pointerId)) return;
        const r = el.parentElement.getBoundingClientRect();
        now = place(name, 100 * (rows ? (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width));
      });
      el.addEventListener("lostpointercapture", () => {
        el.classList.remove("is-dragged");
        keep();
      });
      el.addEventListener("dblclick", () => {
        now = place(name, NaN);
        keep();
      });
      el.addEventListener("keydown", (e) => {
        const by = { [rows ? "ArrowUp" : "ArrowLeft"]: -2, [rows ? "ArrowDown" : "ArrowRight"]: 2 }[e.key];
        if (!by) return;
        e.preventDefault();
        e.stopPropagation();
        if (!(name in saved)) { // from where it is
          const r = el.parentElement.getBoundingClientRect();
          const at = el.getBoundingClientRect();
          now = 100 * (rows ? (at.top - r.top) / r.height : (at.left - r.left) / r.width);
        }
        now = place(name, now + by);
        keep();
      });
    }
  }

  // ------------------------------------------------------------- moving around
  // `aside`: up and down choose among the other moves here, in place of the start and the end
  _gvGo(key, aside = false) {
    const { open } = this.gv;
    if (!open) return;
    let to = open.node;
    if (key === "Home" || (key === "ArrowUp" && !aside)) to = open.tree;
    else if (key === "ArrowLeft") to = to._parent;
    else if (key === "ArrowRight") [to] = to.children;
    else if (key === "End" || (key === "ArrowDown" && !aside)) while (to.children.length) [to] = to.children;
    else if (to._parent) {
      const { children } = to._parent;
      to = children[children.indexOf(to) + (key === "ArrowUp" ? -1 : 1)];
    }
    this._gvShow(to, true);
  }

  _onViewerKey(e) {
    const aside = e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown");
    if (e.altKey || (e.shiftKey && !aside)) return;
    const find = document.getElementById(this.gv.page === "book" ? "bk-find" : "gv-find");
    if (e.key === "/") {
      e.preventDefault();
      find.focus();
      return;
    }
    if (this.gv.setup) {
      if (e.key === "Escape") this._bkCancelSetup();
      return;
    }
    if (!this.gv.open) return;
    const k = e.key.toLowerCase();
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      this._gvGo(e.key, aside);
    } else if (e.key === "Delete") this._gvDelete();
    else if (e.key === "Escape") this.gvBoard._cancelPromotion();
    else if (k === "f") this._gvFlip();
    else if (k === "l") this.gvEngine.toggle(!this.gvEngine.on);
  }

  // Ctrl+Z and Ctrl+Y, except in a text box, which has its own
  _onViewerCtrlKey(e) {
    const k = e.key.toLowerCase();
    if (k === "f") {
      e.preventDefault();
      document.getElementById(this.gv.page === "book" ? "bk-find" : "gv-find").select();
    }
    if (this.gv.setup || /^(input|textarea|select)$/i.test(e.target?.tagName) || !"zy".includes(k)) return;
    e.preventDefault();
    if (k === "y" || e.shiftKey) this._gvUndo("redo", "undo");
    else this._gvUndo("undo", "redo");
  }

  _gvFlip() {
    const { open } = this.gv;
    if (!open) return;
    open.flipped = !open.flipped;
    this._gvShow(open.node);
  }

  // The moves from the start of the game to the one on the board
  _gvPlayed() {
    const line = [];
    for (let n = this.gv.open.node; n._parent; n = n._parent) line.unshift({ uci: n.uci, san: n.san });
    return line;
  }

  _gvExplore() {
    const { open } = this.gv;
    if (!open) return;
    const line = this._gvPlayed();
    const at = line.length;
    for (let [n] = open.node.children; n; [n] = n.children) line.push({ uci: n.uci, san: n.san });
    this.openInExplorer(line, at, open.flipped ? "Black" : "White", open.tree.fen, this.gv.page);
  }

  _gvGuess() {
    if (this.gv.open) this._openGameFromStats(this.gv.open.id);
  }

  // Another page, or the window closing
  _gvLeave() {
    if (!this._onViewer()) {
      this._gvSaveNote();
      this._gvStopAnalysis();
    }
    this._bkRefreshState();
    this.gvEngine.sync();
  }

  // ------------------------------------------------------------- changing it
  // Send one change, after the ones before it. `note`: only a note, which moves nothing.
  _gvSend(open, op, { note = false, undo = null, quiet = false } = {}) {
    if (!note) open.busy++;
    // For undo: the text before, and which move was and is on the board
    const before = { text: null, path: op.path || this._gvPath(open.node), key: note ? `note ${op.path}` : "" };
    if (open === this.gv.open) this._gvStatus("Saving…");
    open.saving = open.saving.then(async () => {
      before.text = open.text;
      let res;
      try {
        do {
          if (res?.busy) await new Promise((ok) => setTimeout(ok, 500)); // the books are being read just now
          res = await (open.book ? apiPost("/api/book/edit", { kind: open.book.kind, name: open.book.name, index: open.index, base: open.base, op })
            : apiPost("/api/games/edit", { id: open.id, base: open.base, op }));
        } while (res.busy);
      } catch (err) {
        res = { error: err.message };
      }
      if (!note) open.busy--;
      const showing = open === this.gv.open;
      if (res.error || res.moved) {
        if (showing) {
          this._gvStatus("Not saved");
          this._gvShow(open.node); // the piece goes back
        }
        if (!quiet) this.showToast(res.moved ? "This game was changed somewhere else, so that wasn't saved. Here it is as it is now." : `Not saved: ${res.error}`, "bad", 7000);
        if (res.moved && showing) {
          if (open.book) this._bkOpen(open.index);
          else this.openGame(open.id, true);
        }
        return res;
      }
      if (undo) undo(before);
      else {
        open.redo = [];
        // Typing on in one note is one change
        if (!before.key || open.undo.at(-1)?.key !== before.key) open.undo.push(before);
        if (open.undo.length > GV_UNDO_KEPT) open.undo.shift();
      }
      before.after = res.path;
      const here = note ? this._gvPath(open.node) : res.path;
      this._gvTake(open, res, here);
      if (open.book) this._bkSaved(open, res);
      else if (res.game.mine && !note) this._xpForgetYours();
      if (open !== this.gv.open) return res;
      this._gvStatus("Saved");
      if (open.book) this._bkDetails();
      else if (op.type === "tags" || op.type === "text") {
        this._gvTitle();
        this._gvRows();
      }
      this._gvMoves();
      this._gvShow(open.node, false, note);
      return res;
    });
    return open.saving;
  }

  _gvChange(type, more = {}) {
    const { open } = this.gv;
    if (!open || open.busy) return null;
    this._gvSaveNote();
    return this._gvSend(open, { type, path: this._gvPath(open.node), ...more });
  }

  // Moves from the position on the board: ones the game has are only shown, new ones are added to it
  async _gvPlay(ucis) {
    const { open } = this.gv;
    if (!open || open.busy) return;
    let at = open.node;
    for (const uci of ucis) {
      const next = at.children.find((c) => c.uci === uci);
      if (!next) break;
      at = next;
    }
    let known = 0;
    for (let n = at; n !== open.node; n = n._parent) known++;
    if (known === ucis.length) {
      this._gvShow(at, true);
      return;
    }
    const aside = at.children.length > 0;
    const count = open.undo.length;
    await this._gvChange("play", { moves: ucis });
    if (open !== this.gv.open || open.undo.length === count) return;
    this._playMoveSound(open.node.san, open.node, this.gvBoard);
    if (aside) this.showToast(`Added ${this._gvLabel(open.node)} as a side line. Ctrl+Z takes it back.`, "info", 3500);
  }

  _gvDelete() {
    const node = this.gv.open?.node;
    if (!node?._parent) return;
    const label = this._gvLabel(node);
    const after = node.children.length > 0;
    this._gvChange("delete")?.then(() => {
      if (this._gvSavedText() === "Saved") this.showToast(`Deleted ${label}${after ? " and what followed" : ""}. Ctrl+Z brings it back.`, "info", 4000);
    });
  }

  _gvSavedText() {
    return document.getElementById("gv-saved").textContent;
  }

  // One mark of each kind: pressing it again takes it off
  _gvMark(mark) {
    const { open } = this.gv;
    const { node } = open;
    const path = this._gvPath(node);
    if (open.busy) { // still saving the one before: this one comes after it
      open.saving.then(() => open === this.gv.open && String(this._gvPath(open.node)) === String(path) && this._gvMark(mark));
      return;
    }
    const group = (GV_QUALITY.some(([n]) => n === mark) ? GV_QUALITY : GV_BALANCE).map(([n]) => n);
    const nags = node.nags.filter((n) => !group.includes(n));
    if (!node.nags.includes(mark)) nags.push(mark);
    this._gvChange("marks", { nags });
  }

  // Save the note in the box if it was changed
  _gvSaveNote() {
    const { open, timer } = this.gv;
    clearTimeout(timer);
    if (!open || open.noteGame !== open.id) return;
    const node = open.nodes.get(open.noteOf);
    const text = document.getElementById("gv-note").value.trim();
    // While a note is on its way, the move still has the old one
    const sent = open.noteSent?.nid === node?.nid ? open.noteSent : null;
    if (!node || text === (sent ? sent.text : node.comment)) return;
    const note = { nid: node.nid, text };
    open.noteSent = note;
    this._gvSend(open, { type: "note", path: this._gvPath(node), text }, { note: true }).then(() => {
      if (open.noteSent === note) open.noteSent = null;
    });
  }

  // What was deleted on this page and can come back: games, or a book's exercises or chapters
  _gvRemoved() {
    return this.gv.page === "book" ? this.gv.book?.removed || [] : this.gv.removed;
  }

  _gvUndo(from, to) {
    const { open } = this.gv;
    if (from === "undo" && !open?.undo.length && this._gvRemoved().length) {
      this._gvBringBack(this._gvRemoved().at(-1));
      return;
    }
    if (!open || open.busy) return;
    this._gvSaveNote();
    open.saving.then(() => {
      const step = open[from].at(-1);
      if (!step || open.busy || open !== this.gv.open) return;
      this._gvSend(open, { type: "text", text: step.text, path: step.path }, {
        undo: (before) => {
          open[from].pop();
          open[to].push({ text: before.text, path: step.after, after: step.path, key: "" });
        },
      });
    });
  }

  // ------------------------------------------------------------- the engine's look at the whole game
  // "none", "part" or "all" of the main line has been analysed. An opening that is known from another
  // game doesn't count as part.
  _gvAnalysed() {
    const evals = this._gvLine().map((n) => this._gvEval(n));
    const known = evals.filter((ev) => ev && (ev.over || ev.pv)).length;
    return known === evals.length ? "all" : known > Math.min(24, evals.length / 2) ? "part" : "none";
  }

  // How deep the next analysis goes: as in Settings, and once every move has that, GV_DEEPER more
  _gvNextDepth() {
    const base = this.state.settings.engine_depth;
    const least = Math.min(...this._gvLine().map((n) => this._gvEval(n)).map((ev) => (ev?.over ? Infinity : ev?.pv ? ev.depth || 0 : 0)));
    return least < base || least === Infinity ? base : least + GV_DEEPER;
  }

  _gvAnalysisHead() {
    const { analysis, open } = this.gv;
    const btn = document.getElementById("gv-analyze");
    const state = this._gvAnalysed();
    const depth = open ? this._gvNextDepth() : 0;
    btn.textContent = analysis ? "Stop" : state === "all" ? `Analyze to depth ${depth}` : state === "part" ? "Analyze the rest" : "Analyze game";
    btn.title = analysis ? "Stop. What it found so far is kept." : state === "all" ? `Look at the moves again that haven't been analyzed to depth ${depth}. That takes longer.`
      : `Let Stockfish evaluate every move of the game, to depth ${depth}. The result is saved.`;
    const line = this._gvLine();
    const count = { w: {}, b: {} };
    this._gvSlips = new Map();
    line.forEach((node, ply) => {
      const slip = ply && this._gvEval(node) && slipOf(this._gvEval(node._parent), this._gvEval(node), node);
      if (!slip) return;
      this._gvSlips.set(ply, slip);
      const side = count[node._parent.turn];
      side[slip] = (side[slip] || 0) + 1;
    });
    document.getElementById("gv-analysis-info").innerHTML = analysis?.error ? `<span class="gv-error">${escapeHtml(analysis.error)}</span>`
      : analysis ? `<span role="status">Analyzing to depth ${analysis.depth}… ${analysis.count}/${line.length}</span>`
        : state === "none" ? "<span>Not analyzed yet</span>" : "";
    const side = (turn, name) => `<div role="group" aria-label="${name}"><i class="gv-dot is-${turn}"></i><b>${name}</b>${GV_SLIPS.map(([, slip]) => {
      const n = count[turn][slip] || 0;
      const what = `${many(n, slip).replace("inaccuracys", "inaccuracies")} by ${name}`;
      return `<button type="button" class="is-${slip}" data-slip="${slip}" data-turn="${turn}"${n ? "" : " disabled"} aria-label="${what}" title="${what}${n ? `. Click to go to ${n === 1 ? "it" : "the next one"}.` : ""}"><i>${GV_SLIP_GLYPHS[slip]}</i>${n}</button>`;
    }).join("")}</div>`;
    const slips = document.getElementById("gv-slips");
    const counted = Boolean(open) && state !== "none" && !analysis;
    slips.classList.toggle("hidden", !counted);
    document.getElementById("gv-analysis-title").classList.toggle("sr-only", counted);
    const html = side("w", "White") + side("b", "Black");
    if (this._gvSlipsHtml !== html) slips.innerHTML = this._gvSlipsHtml = html;
  }

  // The next blunder, mistake or inaccuracy of one side after the move on the board, then round again
  _gvNextSlip(slip, turn) {
    const line = this._gvLine();
    let cur = this.gv.open.node;
    while (!cur.is_mainline && cur._parent) cur = cur._parent;
    const plies = [...this._gvSlips].filter(([ply, s]) => s === slip && line[ply]._parent.turn === turn).map(([ply]) => ply);
    const next = plies.find((ply) => ply > cur.ply) ?? plies[0];
    if (next) this._gvShow(line[next], true);
  }

  _gvGraph() {
    const { open, hover } = this.gv;
    if (!open || open.book || this.activePage !== "viewer") return;
    const line = this._gvLine();
    const svg = document.getElementById("gv-graph");
    svg.classList.toggle("hidden", !this.gv.analysis && this._gvAnalysed() === "none");
    let cur = open.node;
    while (!cur.is_mainline) cur = cur._parent;
    evalGraphDraw(svg, {
      evals: line.map((n) => this._gvEval(n)), total: line.length, marks: this._gvSlips || new Map(), cur: cur.ply, hover,
      moveNo: (ply) => (ply && line[ply]?._parent.turn === "w" ? line[ply]._parent.fullmove : 0),
    });
  }

  // The popup of a move's evaluation, in the list of moves and on the graph
  _gvEvalHud(node) {
    const ev = this._gvEval(node);
    if (!ev) return null;
    if (!node._parent) return { title: "Start", value: evalText(ev) };
    const before = this._gvEval(node._parent);
    const slip = slipOf(before, ev, node);
    if (!slip) return { title: this._gvLabel(node), value: evalText(ev) };
    const best = before.pv?.slice(0, 4).map((m) => m.san).join(" ");
    return {
      title: this._gvLabel(node), badge: slip[0].toUpperCase() + slip.slice(1), badgeCls: slip === "blunder" ? "bad" : "warn",
      rows: [{ k: "Evaluation", v: `${evalText(before)} → ${evalText(ev)}` }, ...(best ? [{ k: "Better was", v: best }] : [])],
    };
  }

  _gvHover(ply) {
    if (ply === this.gv.hover) return;
    this.gv.hover = ply;
    document.getElementById("gv-graph").dataset.hud = `@graph ${ply}`; // changed, so the popup is too
    this._gvGraph();
  }

  _gvAnalyzeClick() {
    const { gv } = this;
    if (!gv.open) return;
    if (gv.analysis && !gv.analysis.error) {
      this._gvStopAnalysis();
      this._gvMoves();
      this._gvShow(gv.open.node, false, true);
      return;
    }
    if (this.gvEngine.on) this.gvEngine.toggle(false); // one Stockfish at a time
    gv.analysis = { id: gv.open.id, depth: this._gvNextDepth(), count: 0, timer: 0 };
    this._gvAnalysisHead();
    this._gvPoll(gv.analysis, true);
  }

  async _gvPoll(analysis, start = false) {
    let res;
    try {
      res = await apiPost("/api/game/analysis", { game_id: analysis.id, lines: true, depth: analysis.depth, start });
    } catch (err) {
      res = { available: false, error: err.message };
    }
    const { gv } = this;
    if (gv.analysis !== analysis) return;
    const fresh = res.count !== analysis.count;
    analysis.count = res.count || 0;
    const line = this._gvLine();
    if (res.evals?.length === line.length) {
      line.forEach((node, ply) => {
        const ev = res.evals[ply];
        if (ev && !ev.over) gv.open.evals[node.fen.split(" ").slice(0, 4).join(" ")] = ev;
      });
    }
    if (res.available === false) analysis.error = res.error || "The engine isn't available";
    else if (res.done) gv.analysis = null;
    else analysis.timer = setTimeout(() => this._gvPoll(analysis), GV_POLL_MS);
    if (fresh || !gv.analysis || analysis.error) {
      this._gvMoves();
      this._gvShow(gv.open.node, false, true);
    }
  }

  _gvStopAnalysis() {
    const { analysis } = this.gv;
    if (!analysis) return;
    this.gv.analysis = null;
    clearTimeout(analysis.timer);
    apiPost("/api/game/analysis/stop", { game_id: analysis.id }, true).catch(() => {});
  }
});
