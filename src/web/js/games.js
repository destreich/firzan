/**
 * Firzan: guess the move in master games, or your own (the Guess the Move page).
 *
 * States: game_setup (choose a side and the move to start from) -> guessing -> completed.
 * While guessing, game.live is the position reached in the game. The explorer shows the moves,
 * comments and the annotator's side lines up to there: a side line appears once the move it
 * branches from has been played or revealed, and shows only as far as the game has got. You can click back through them while the game
 * waits at the live position. Finished attempts go to the guess history, never to FSRS.
 *
 * With Stockfish available, a guess that isn't the game move is checked by the engine: one it
 * prefers to the game move, or rates as good, scores like it, a decent alternative scores half,
 * and the game carries on with the game move. Anything worse is a miss as before. The score is
 * points per move; the match rate (the game move on the first try) is kept alongside it.
 *
 * A guess that starts one of the annotator's side lines is noted: once the move is settled the
 * feedback shows that line and its comment (not before, as it could give the game move away),
 * and the move is marked in the explorer as one you tried.
 */

// Queue columns on the Guess the Move page (the exercise and opening queue share the other set)
const GAME_QUEUE_HEAD = `<tr>
  <th class="col-res"><span class="sr-only">Played</span></th>
  <th class="col-g-game">Game</th>
  <th class="col-g-year">Year</th>
  <th class="col-g-result">Result</th>
  <th class="col-moves">Moves</th>
  <th class="col-g-best" title="Best score: points per move (the game move or a move as good: 1, a decent alternative or the second try: ½)">Best</th>
  <th class="col-menu"></th>
</tr>`;

const GAME_TRIES = 2; // a miss gets one retry before the game move is shown
const GAME_IMPROVE_PCT = 75; // Status "Worth another go": played, best score under this

mixinMethods(FirzanApp, class GameMethods {
  isGamesMode() {
    return this.trainerMode === "games";
  }

  _bindGameControls() {
    document.querySelectorAll("[data-game-side]").forEach((btn) => {
      btn.addEventListener("click", () => this._gameSetSide(btn.dataset.gameSide));
    });
    const startInput = document.getElementById("game-start-move");
    startInput.addEventListener("input", () => this._gameSetStartMove(startInput.value, false));
    startInput.addEventListener("change", () => this._gameSetStartMove(startInput.value, true));
    startInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this._gameSetStartMove(startInput.value, true);
        startInput.blur();
        this.gameStart();
      }
    });
    document.getElementById("btn-game-start").addEventListener("click", () => this.gameStart());
    document.getElementById("btn-game-review").addEventListener("click", () => this.gameReviewLast());
    document.getElementById("game-start-rep").addEventListener("click", () => this._gameToggleRepStart());
    document.getElementById("btn-game-return").addEventListener("click", () => this.gameReturnToLive());
  }

  // ------------------------------------------------------------- queue
  _gameQueueRows() {
    const dbVal = document.getElementById("filter-db").value;
    const era = document.getElementById("filter-game-era").value || "__all__";
    const status = document.getElementById("filter-game-status").value || "all";
    const order = document.getElementById("filter-game-order").value || "collection";
    const terms = this._searchTerms();
    document.getElementById("filter-db").title = "Show the games of one collection. Your own games show only when you pick them here.";
    const list = (this.state?.games || []).filter((g) => {
      if (!g.mainline_plies || !this._inCollection(g, dbVal)) return false; // no moves yet: nothing to guess
      if (era !== "__all__" && this._gameDecade(g) !== era) return false;
      const played = (g.attempts || 0) > 0;
      if (status === "unplayed" && played) return false;
      if (status === "played" && !played) return false;
      if (status === "improve" && !(played && (g.best_pct ?? 0) < GAME_IMPROVE_PCT)) return false;
      return !terms.length || this._matchesSearch(g, terms);
    });
    return this._sortGames(list, order);
  }

  // Your own games are played only when you choose them
  _inCollection(g, dbVal) {
    return dbVal === "__all__" ? !g.mine : g.db_label === dbVal;
  }

  _gameYear(g) {
    const y = parseInt(g.year, 10);
    return Number.isFinite(y) && y > 0 ? y : null;
  }

  // "1920" for the 1920s; "unknown" without a year
  _gameDecade(g) {
    const y = this._gameYear(g);
    return y === null ? "unknown" : String(Math.floor(y / 10) * 10);
  }

  _sortGames(list, order) {
    const base = (a, b) => a.db_name.localeCompare(b.db_name) || a.game_index - b.game_index;
    list.sort(base);
    if (order === "random") return this._seededShuffle(list, this._randomSeed);
    // Sort on a key; games without one go last, in collection order
    const by = (key, dir = 1) => (a, b) => {
      const ka = key(a);
      const kb = key(b);
      if (ka === null || kb === null) return (ka === null) - (kb === null) || base(a, b);
      return (ka < kb ? -dir : ka > kb ? dir : 0) || base(a, b);
    };
    const played = (g) => (g.attempts || 0) > 0;
    // The full date when it has one ("1858.??.??" sorts after the dated games of 1858)
    const when = (g) => {
      const y = this._gameYear(g);
      if (y === null) return null;
      return /^\d{4}\./.test(g.date || "") ? g.date : `${String(y).padStart(4, "0")}.??.??`;
    };
    const keys = {
      oldest: by(when),
      newest: by(when, -1),
      shortest: by((g) => g.mainline_plies ?? null),
      annotated: by((g) => (g.comment_count || 0) + (g.sideline_count || 0), -1),
      lowest: by((g) => (played(g) ? (g.best_pct ?? 0) : null)),
      // Never played first (in collection order), then the longest ago
      stale: by((g) => (played(g) ? (g.last_played || 0) : -1)),
    };
    return keys[order] ? list.sort(keys[order]) : list;
  }

  // The Guess the Move filters, as saved in Settings. The Era choices are the decades the chosen
  // collection's games come from, oldest first.
  _refreshGameFilters() {
    const cfg = this.state?.settings || {};
    const dbVal = document.getElementById("filter-db").value;
    const decades = new Set((this.state?.games || [])
      .filter((g) => this._inCollection(g, dbVal))
      .map((g) => this._gameDecade(g)));
    const known = [...decades].filter((d) => d !== "unknown").sort((a, b) => a - b);
    const eraSel = document.getElementById("filter-game-era");
    eraSel.innerHTML = `<option value="__all__">All eras</option>` +
      known.map((d) => `<option value="${d}">${d}s</option>`).join("") +
      (decades.has("unknown") ? `<option value="unknown">Unknown year</option>` : "");
    const pick = (sel, value, fallback) => {
      sel.value = [...sel.options].some((o) => o.value === value) ? value : fallback;
    };
    pick(eraSel, cfg.game_filter_era || "__all__", "__all__");
    pick(document.getElementById("filter-game-status"), cfg.game_filter_status || "all", "all");
    pick(document.getElementById("filter-game-order"), cfg.game_filter_order || "collection", "collection");
  }

  _gameHud(g) {
    if (!g) return null;
    const played = (g.attempts || 0) > 0;
    const pct = (v) => (v === null || v === undefined ? "—" : `${Math.round(v)}%`);
    return {
      title: g.players || g.event || `Game ${g.game_index}`,
      badge: played ? pct(g.best_pct) : "Not played",
      bar: played ? [{ pct: g.best_pct, color: gameScoreColor(g.best_pct) }] : [],
      rows: played ? [
        { k: "Best score as", v: g.best_side || "—" },
        { k: "Game move first try", v: pct(g.best_match_pct) },
        { k: "Attempts", v: `${g.attempts}` },
      ] : [],
      footLeft: `${g.moves} moves`,
      footRight: "Click to open",
      footRightCls: "due",
    };
  }

  _gameQueueRowsHtml(activeId) {
    return this.filtered.map((g) => {
      const played = (g.attempts || 0) > 0;
      const best = played && g.best_pct !== null && g.best_pct !== undefined ? `${Math.round(g.best_pct)}%` : "·";
      const bestTitle = played
        ? `Best score ${best} as ${g.best_side || "?"}` +
          (g.best_match_pct !== null && g.best_match_pct !== undefined ? ` (${Math.round(g.best_match_pct)}% the game move)` : "") +
          ` · ${g.attempts} attempt${g.attempts === 1 ? "" : "s"}`
        : "Not played yet";
      const game = g.players || g.event || `Game ${g.game_index}`;
      const title = [g.players, g.event, g.date, g.eco].filter(Boolean).join(" · ");
      return `<tr data-id="${escapeHtml(g.id)}" class="${g.id === activeId ? "active" : ""}">
        <td class="col-res">${played ? ICONS.resGood : ""}</td>
        <td class="col-g-game" title="${escapeHtml(title)}">${escapeHtml(game)}</td>
        <td class="col-g-year">${escapeHtml(g.year || "—")}</td>
        <td class="col-g-result">${escapeHtml(g.result === "1/2-1/2" ? "½-½" : g.result)}</td>
        <td class="col-moves">${g.moves}</td>
        <td class="col-g-best ${played ? "" : "is-dim"}" data-hud="@game" data-hud-wait title="${escapeHtml(bestTitle)}">${best === "·" ? best
          : `<span class="heat-chip ${g.best_pct < 60 ? "is-weak" : ""}" style="--tile: ${gameScoreColor(g.best_pct)}">${best}</span>`}</td>
        <td class="col-menu"><button class="row-menu-btn" data-menu-id="${escapeHtml(g.id)}" title="Show game actions, including clearing attempt history and copying the PGN.">⋯</button></td>
      </tr>`;
    }).join("");
  }

  // The queue's column headers: one set for games, the original set for exercises and openings
  _setQueueHead(games) {
    const thead = document.querySelector("#queue-table thead");
    if (!thead) return;
    if (this._queueHeadHtml === undefined) this._queueHeadHtml = thead.innerHTML;
    const mode = games ? "games" : "drills";
    if (thead.dataset.mode === mode) return;
    thead.dataset.mode = mode;
    thead.innerHTML = games ? GAME_QUEUE_HEAD : this._queueHeadHtml;
  }

  _patchGameRow(row, collections) {
    if (!this.state || !row) return;
    for (const list of [this.state.games || [], this.filtered]) {
      const idx = list.findIndex((g) => g.id === row.id);
      if (idx >= 0) list[idx] = row;
    }
    if (collections) this.state.game_collections = collections;
    if (this.currentRow?.id === row.id) this.currentRow = row;
    if (this.isGamesMode()) {
      this.renderSummary();
      this.renderQueueTable();
    }
    if (this.activePage === "databases") this.renderDatabases();
  }

  // ------------------------------------------------------------- setup
  _gameUserTurn(side) {
    return side === "Black" ? "b" : "w";
  }

  // Main-line positions where `side` is to move and has a game move to find
  _gameTurnNodes(side) {
    const turn = this._gameUserTurn(side);
    const out = [];
    let cur = this.currentDetail?.tree || null;
    while (cur) {
      const next = getMainlineChild(cur);
      if (!next) break;
      if (cur.turn === turn) out.push(cur);
      cur = next;
    }
    return out;
  }

  // Where guessing starts: the first position with `side` to move at or after `startMove`
  // (the last one if the game ends sooner)
  _gameStartNode(side, startMove) {
    const nodes = this._gameTurnNodes(side);
    return nodes.find((n) => n.fullmove >= startMove) || nodes[nodes.length - 1] || null;
  }

  _gameMovesToGuess(side, fromNode) {
    if (!fromNode) return 0;
    return this._gameTurnNodes(side).filter((n) => n.ply >= fromNode.ply).length;
  }

  _gamePlayerName(side) {
    const d = this.currentDetail;
    const name = side === "Black" ? d?.black : d?.white;
    // "Morphy, Paul" reads as "Morphy"
    return (name || "").split(",")[0].trim() || side;
  }

  // Launch an unsaved Explorer model game directly in Guess the Move (temporary: optional save)
  startTemporaryGame(detail, { side = "", startMove = 1 } = {}) {
    this.showPage("games", true, false, false);
    this._setBrowsing(false);
    this.filtered = this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();
    this._calc = null;
    this._evalGraphHide();
    this._clearTimers();
    this._drillToken++;
    this._queuePanel = null;
    this._drillTouched = false;
    this.currentRow = detail;
    this._highlightQueueRow(null);
    this.currentDetail = detail;
    this._newAttempt(detail, true);
    this.nodeIndex = indexTree(detail.tree);
    this._startGameSetup(detail);
    if (this._gamePrefs) {
      if (side) this._gamePrefs.side = side === "Black" ? "Black" : "White";
      this._gamePrefs.fromRep = false;
      this._gamePrefs.startMove = Math.max(1, startMove || 1);
      this._gameRenderSetup(true, true);
      if (this._gameStartNode(this._gamePrefs.side, this._gamePrefs.startMove)) {
        this.gameStart();
      }
    }
    this._recallControls();
  }

  _startGameSetup(d) {
    this._clearPausedGame();
    this._gameVarCollapsed = false;
    this.drillState = "game_setup";
    this.awaitingReply = false;
    this.drillRecorded = false;
    this.drillGrade = null;
    this.canUndoSlip = false;
    this.freePlayStack = [];
    this.game = null;
    this._setCoachComplete(false);
    document.getElementById("variation-card").classList.add("hidden");

    // Restarting the same game keeps its choices; a new game defaults to the winner, from move 1
    // or from where your repertoire ends (whichever you chose last)
    const keep = this._gamePrefs?.id === d.id ? this._gamePrefs : null;
    const winner = d.result === "0-1" ? "Black" : "White";
    this._gamePrefs = {
      id: d.id,
      side: keep?.side || winner,
      startMove: keep?.startMove || 1,
      fromRep: keep ? keep.fromRep : this.state?.settings?.game_start_repertoire === true,
    };

    const crumb = document.getElementById("coach-breadcrumb");
    crumb.innerHTML = `<span>${escapeHtml(d.db_label)}</span>` +
      (d.event ? `<span>/</span><span>${escapeHtml(d.event)}</span>` : "") +
      (d.eco ? `<span>/</span><span>${escapeHtml(d.eco)}</span>` : "");
    document.getElementById("coach-title").textContent =
      `${d.players || d.event || "Game"}${d.year ? ` (${d.year})` : ""}`;

    const preEl = document.getElementById("pre-prompt");
    preEl.textContent = d.intro_comment || "";
    preEl.classList.toggle("hidden", !d.intro_comment);

    document.getElementById("game-setup").classList.remove("hidden");
    this._gameRenderSetup(true);
  }

  // Where `side` leaves its repertoire in this game: { node, covered } (node null if the game
  // never leaves it), or null without a repertoire for that side
  _gameRepExit(side) {
    const exit = this.currentDetail?.repertoire_exit?.[side];
    if (!exit) return null;
    const node = exit.ply === null || exit.ply === undefined
      ? null
      : this._gameTurnNodes(side).find((n) => n.ply === exit.ply) || null;
    return { node, covered: exit.covered || 0 };
  }

  // Start where your repertoire ends, or from move 1 again; the choice is saved for new games
  async _gameToggleRepStart() {
    const p = this._gamePrefs;
    if (this.drillState !== "game_setup" || !p) return;
    p.fromRep = !p.fromRep;
    if (!p.fromRep) p.startMove = 1;
    this._gameRenderSetup(false, true);
    if (this.state) this.state.settings.game_start_repertoire = p.fromRep;
    try {
      await apiPost("/api/settings", { game_start_repertoire: p.fromRep });
    } catch (_) {
      // Only the default for later games is lost
    }
  }

  _gameSetSide(side) {
    if (this.drillState !== "game_setup" || !this._gamePrefs) return;
    this._gamePrefs.side = side === "Black" ? "Black" : "White";
    this._gameRenderSetup(false, true);
  }

  _gameSetStartMove(value, commit) {
    if (this.drillState !== "game_setup" || !this._gamePrefs) return;
    // A move typed in is for this game only; the saved choice of where to start stays as it is
    this._gamePrefs.fromRep = false;
    const n = parseInt(value, 10);
    if (!(n >= 1)) {
      if (!commit) return;
      this._gamePrefs.startMove = 1;
    } else {
      this._gamePrefs.startMove = n;
    }
    this._gameRenderSetup(false, commit);
  }

  // Show the chosen start position; writeInput puts the actual start move back in the field
  _gameRenderSetup(clearDrawings, writeInput = true) {
    const d = this.currentDetail;
    const p = this._gamePrefs;
    if (!d || !p) return;
    d.side = p.side; // flips the board for Black
    document.querySelectorAll("[data-game-side]").forEach((b) => {
      b.classList.toggle("active", b.dataset.gameSide === p.side);
    });

    const nodes = this._gameTurnNodes(p.side);
    const rep = this._gameRepExit(p.side);
    const repBtn = document.getElementById("game-start-rep");
    repBtn.disabled = !rep?.node;
    repBtn.title = !rep
      ? `No ${p.side} repertoire is in your library`
      : !rep.node
        ? "This game stays in your repertoire to the end"
        : `Your repertoire covers this game up to move ${rep.node.fullmove}: start guessing there`;
    const fromRep = Boolean(p.fromRep && rep?.node);
    repBtn.classList.toggle("active", fromRep);
    repBtn.setAttribute("aria-pressed", String(fromRep));
    if (fromRep) p.startMove = rep.node.fullmove;
    else if (p.fromRep) p.startMove = 1; // chosen, but this side has nothing to skip
    const node = this._gameStartNode(p.side, p.startMove);
    const input = document.getElementById("game-start-move");
    input.min = nodes.length ? String(nodes[0].fullmove) : "1";
    input.max = nodes.length ? String(nodes[nodes.length - 1].fullmove) : "1";
    if (node) p.startMove = node.fullmove;
    if (writeInput || document.activeElement !== input) input.value = String(p.startMove);

    // The Play as switch already shows the side while you set up
    document.getElementById("side-pill").classList.add("hidden");

    this.currentNode = node || d.tree;
    this._renderBoardForNode(this.currentNode, { interactive: false, clearDrawings });
    if (!node) {
      this.setFeedback("neutral", `${p.side} has no moves to guess in this game.`);
    } else {
      const count = this._gameMovesToGuess(p.side, node);
      let repText = "";
      if (fromRep) {
        repText = rep.covered
          ? `${rep.covered} ${rep.covered === 1 ? "move" : "moves"} from your repertoire played for you. `
          : "The game leaves your repertoire at once. ";
      }
      this.setFeedback(
        "neutral",
        `Guess ${this._gamePlayerName(p.side)}'s moves as ${p.side}.`,
        `${repText}${count} ${count === 1 ? "move" : "moves"} to guess from move ${node.fullmove}.`
      );
    }
    this._updateBoardFooter();
    this._updateActionButtons();
  }

  _updateGamesPausedDot() {
    document.getElementById("badge-games-paused")?.classList.toggle("hidden", !this._pausedGame);
  }

  _clearPausedGame() {
    if (!this._pausedGame) return;
    this._pausedGame = null;
    this._updateGamesPausedDot();
  }

  // Save the live guess-the-move session when leaving the page so switching to Drills or
  // Openings doesn't wipe an unfinished game
  _pauseActiveGame() {
    this._clearTimers();
    this._drillToken++;
    if (this.game) this.game.checking = false;
    this._pausedGame = {
      row: this.currentRow,
      detail: this.currentDetail,
      nodeIndex: this.nodeIndex,
      game: this.game,
      currentNode: this.currentNode,
      freePlayStack: this.freePlayStack,
      prefs: this._gamePrefs,
      awaitingReply: this.awaitingReply,
      gameVarCollapsed: this._gameVarCollapsed,
    };
    this._updateGamesPausedDot();
  }

  _resumePausedGame() {
    const p = this._pausedGame;
    if (!p) return;
    this._pausedGame = null;
    this._updateGamesPausedDot();

    this.filtered = this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();

    this._evalGraphHide();
    this._clearTimers();
    this._drillToken++;
    this.currentRow = this.filtered.find((g) => g.id === p.row?.id) || p.row;
    this.currentDetail = p.detail;
    this.nodeIndex = p.nodeIndex;
    this.game = p.game;
    this._gamePrefs = p.prefs;
    this.currentNode = p.currentNode;
    this.freePlayStack = p.freePlayStack || [];
    this.awaitingReply = p.awaitingReply;
    this._gameVarCollapsed = Boolean(p.gameVarCollapsed);
    this.drillState = "guessing";
    this._setCoachComplete(false);

    const d = this.currentDetail;
    const crumb = document.getElementById("coach-breadcrumb");
    crumb.innerHTML = `<span>${escapeHtml(d.db_label)}</span>` +
      (d.event ? `<span>/</span><span>${escapeHtml(d.event)}</span>` : "") +
      (d.eco ? `<span>/</span><span>${escapeHtml(d.eco)}</span>` : "");
    document.getElementById("coach-title").textContent =
      `${d.players || d.event || "Game"}${d.year ? ` (${d.year})` : ""}`;
    const preEl = document.getElementById("pre-prompt");
    preEl.textContent = d.intro_comment || "";
    preEl.classList.toggle("hidden", !d.intro_comment);
    document.getElementById("side-pill").classList.remove("hidden");
    document.getElementById("side-swatch").className = `side-swatch ${this.game.side === "Black" ? "black" : "white"}`;
    document.getElementById("side-label").textContent = `Playing ${this.game.side}`;
    document.getElementById("game-setup").classList.add("hidden");
    document.getElementById("btn-open-game")?.classList.add("hidden");
    document.getElementById("btn-open-lichess-game")?.classList.add("hidden");
    document.getElementById("btn-open-lichess")?.classList.remove("hidden");
    this._syncExplorerButton();
    document.getElementById("variation-card").classList.remove("hidden");
    this.renderVariationTree();
    this._applyVarCollapsed();
    this._highlightQueueRow(this.currentRow?.id);
    this._gameShowNode(this.currentNode, { animate: false });
    if (this.awaitingReply) {
      this._queueOpponentReply("Resumed game.", "Press Space for the opponent's reply.");
    } else {
      this._gamePromptMove(this.game.live.uci ? this.game.live : null);
    }
  }

  // ------------------------------------------------------------- guessing
  gameStart() {
    const d = this.currentDetail;
    const p = this._gamePrefs;
    if (this.drillState !== "game_setup" || !d || !p) return;
    const node = this._gameStartNode(p.side, p.startMove);
    if (!node) return;
    this._clearPausedGame();
    this._gameVarCollapsed = false;
    this._clearTimers();
    this._drillToken++;
    this.game = {
      id: d.id,
      side: p.side,
      turn: this._gameUserTurn(p.side),
      startPly: node.ply,
      live: node,
      tries: 0,
      results: [],         // [{ ply, result, try?, played?, loss? }] in play order
      marks: new Map(),    // nid -> "first" | "second" | "better" | "equal" | "decent" | "missed"
      markInfo: new Map(), // nid -> { try, played, loss } for moves the engine gave credit
      checking: false,     // waiting for the engine's verdict on a guess
      lineNotes: [],       // the annotator's notes on side lines you guessed this move
      tried: new Set(),    // nids of side-line moves you guessed
      total: this._gameMovesToGuess(p.side, node),
      recorded: false,
    };
    this.drillState = "guessing";
    this.awaitingReply = false;
    document.getElementById("game-setup").classList.add("hidden");
    document.getElementById("btn-open-game")?.classList.add("hidden");
    document.getElementById("btn-open-lichess-game")?.classList.add("hidden");
    document.getElementById("btn-open-lichess")?.classList.remove("hidden");
    this._syncExplorerButton();
    this.renderVariationTree();
    document.getElementById("variation-card").classList.remove("hidden");
    this._applyVarCollapsed();
    this._gameShowNode(node, { animate: false });
    this._gamePromptMove(null);
  }

  // From the setup screen of a game you've played: your last attempt as it ended (results, marks,
  // missed moves and the evaluation graph), without starting a new one. Restart goes back to
  // the setup screen, and the graph goes until that attempt is over.
  gameReviewLast() {
    const d = this.currentDetail;
    const a = d?.last_attempt;
    if (this.drillState !== "game_setup" || !a) return;
    this._clearTimers();
    this._drillToken++;
    let end = d.tree;
    while (getMainlineChild(end)) end = getMainlineChild(end);
    const side = a.side === "Black" ? "Black" : "White";
    d.side = side;
    const startNode = getNodeAtPly(d.tree, a.start_ply || 0);
    this.game = {
      id: d.id, side, turn: this._gameUserTurn(side), startPly: a.start_ply || 0, live: end,
      tries: 0, results: [], marks: new Map(), markInfo: new Map(), checking: false,
      lineNotes: [], tried: new Set(), total: this._gameMovesToGuess(side, startNode),
      recorded: true, review: true,
    };
    for (const r of a.results || []) {
      const node = getNodeAtPly(d.tree, r.ply);
      if (!node || node.ply !== r.ply) continue;
      const info = r.try || r.played || r.loss !== undefined
        ? { try: r.try, played: r.played, loss: r.loss }
        : null;
      this._gameMark(node, r.result, info);
    }
    document.getElementById("game-setup").classList.add("hidden");
    const s = this._gameSummary();
    const when = a.ts ? ` (${formatRelativeTime(a.ts)})` : "";
    this._enterCompleted(
      s.score >= 50 ? "good" : "warn",
      `Your last attempt${when}, as ${side}: you scored ${s.score}%.`,
      this._gameSummaryParts(s),
      end
    );
    this._gameShowMisses();
    this._evalGraphStart();
  }

  _gameCanGuessAt(node) {
    const g = this.game;
    return this.drillState === "guessing" && Boolean(g) && node === g.live && node.turn === g.turn &&
      !this.awaitingReply && !g.checking && Boolean(getMainlineChild(node));
  }

  // Show a node of the game on the board while guessing: the live position takes your move,
  // any other is just for looking at
  _gameShowNode(node, { arrows = [], playSound = false, animate = true } = {}) {
    const prev = this.freePlayStack.length === 0 ? this.currentNode : null;
    this.freePlayStack = [];
    this.currentNode = node;
    // The newest move: keep the end of the list in view as the game goes on
    this._highlightVarNode(node, node === this.game?.live ? "end" : true);
    this._updateFreePlayIndicator();
    const animateFrom = (animate && prev && node._parent === prev && node.uci)
      ? { from: node.uci.slice(0, 2), to: node.uci.slice(2, 4) }
      : null;
    if (playSound && node.uci) this._playMoveSound(node.san, node);
    this._renderBoardForNode(node, { interactive: this._gameCanGuessAt(node), arrows, animateFrom });
    this._updateGameReturnButton();
  }

  _updateGameReturnButton() {
    const show = this.drillState === "guessing" && Boolean(this.game) && this.currentNode !== this.game.live;
    document.getElementById("btn-game-return").classList.toggle("hidden", !show);
  }

  gameReturnToLive() {
    if (this.drillState !== "guessing" || !this.game || this.currentNode === this.game.live) return false;
    this._gameShowNode(this.game.live, { animate: false });
    return true;
  }

  // Notes on the moves played show in the explorer's note panel, not in the feedback
  _gamePromptMove(opp) {
    const g = this.game;
    const num = Math.min(g.results.length + 1, g.total);
    this.setFeedback(
      "neutral",
      opp ? `${opp.move_label} was played. Your move.` : `Your move as ${g.side}.`,
      `Move ${num} of ${g.total}.`
    );
    this._updateBoardFooter();
    this._updateActionButtons();
  }

  _handleGameMove(uci, san) {
    const g = this.game;
    if (!g || this.currentNode !== g.live || !this._gameCanGuessAt(g.live)) return;
    const expected = getMainlineChild(g.live);
    const line = uci === expected.uci ? null : getSidelines(g.live).find((n) => n.uci === uci);
    if (line && !g.tried.has(line.nid)) {
      g.tried.add(line.nid);
      g.lineNotes.push(this._gameLineNote(line));
    }
    if (uci === expected.uci) {
      const result = g.tries === 0 ? "first" : "second";
      this._gameMark(expected, result);
      if (getMainlineChild(expected)) this.sound.correct();
      this._gameAdvanceLive(expected);
      this._gameAfterYourMove(
        result === "first"
          ? `✓ ${expected.move_label}: the game move.`
          : `✓ ${expected.move_label}: found on the second try.`,
        result === "first" ? "good" : "warn"
      );
      return;
    }

    if (this._engineReady()) {
      this._gameGradeGuess(uci, san, expected);
      return;
    }
    this._gameMiss(uci, san, null);
  }

  // "The annotator considered 15. Bxf6 gxf6: <the first comment in that line>"
  _gameLineNote(start) {
    const moves = [];
    let comment = "";
    for (let n = start; n; n = n.children?.[0] || null) {
      if (moves.length < 6) {
        const white = n._parent.turn === "w";
        const num = white ? `${n._parent.fullmove}. ` : moves.length === 0 ? `${n._parent.fullmove}… ` : "";
        moves.push(`${num}${n.san}${n.nag_text || ""}`);
      } else if (moves.length === 6) {
        moves.push("…");
      }
      if (!comment && n.comment?.trim()) comment = n.comment.trim();
    }
    if (comment.length > 400) comment = `${comment.slice(0, 398).trimEnd()}…`;
    return `The annotator considered ${moves.join(" ")}${comment ? `: ${comment}` : "."}`;
  }

  // The notes on side lines guessed this move, once (when the move is settled)
  _gameTakeLineNotes() {
    const g = this.game;
    const text = (g?.lineNotes || []).join(" ");
    if (g) g.lineNotes = [];
    return text;
  }

  _engineReady() {
    return Boolean(this.state?.engine?.path);
  }

  // Ask the engine about a guess that isn't the game move; the board waits meanwhile
  async _gameGradeGuess(uci, san, expected) {
    const g = this.game;
    const live = g.live;
    const token = this._drillToken;
    g.checking = true;
    this._renderBoardForNode(live, {
      interactive: false,
      arrows: [{ from: uci.slice(0, 2), to: uci.slice(2, 4), kind: "info" }],
    });
    this.setFeedback("neutral", `${san || uci} isn't the game move. Checking with Stockfish…`, "");
    this._updateActionButtons();
    let res;
    try {
      res = await apiPost("/api/game/grade", { fen: live.fen, move: uci, game_move: expected.uci });
    } catch (err) {
      res = { available: false, error: err.message };
    }
    // The game moved on (restart, another game) while the engine was thinking
    if (token !== this._drillToken || this.game !== g || g.live !== live || this.drillState !== "guessing") return;
    g.checking = false;
    if (!res.available) {
      if (!this._engineWarned) {
        this._engineWarned = true;
        this.showToast(`${res.error || "The engine isn't available"}. Only the game move counts for now.`, "bad", 6000);
      }
      this._gameMiss(uci, san, null);
      return;
    }
    if (res.verdict === "miss") this._gameMiss(uci, san, res);
    else this._gameCredit(uci, san, expected, res);
  }

  // "Engine, for you: Nf3 +0.3, Nc3 +0.4. Its pick: Bd3 (+0.9)." (evaluations from the mover's side)
  // While the game move is still to be found, naming it (or the engine's pick) would give the
  // answer away: hideGame gives the two evaluations without the game move's name, and yoursOnly
  // (a missed-move card) just your move's.
  _gameEngineText(res, { yoursOnly = false, hideGame = false, refLabel = "the game move" } = {}) {
    // From the side that moves, so + is good for you whichever colour you play
    const fmt = (s) => {
      const mate = s.mover_mate ?? s.mate;
      if (mate !== null && mate !== undefined) return mate < 0 ? `−#${-mate}` : `#${mate}`;
      return evalText({ cp: Number.isFinite(s.mover_cp) ? s.mover_cp : s.cp });
    };
    const head = "Engine, for you:";
    if (yoursOnly) return `${head} ${res.move.san} ${fmt(res.move)}.`;
    if (hideGame) return `${head} ${res.move.san} ${fmt(res.move)}, ${refLabel} ${fmt(res.game)}.`;
    let text = `${head} ${res.move.san} ${fmt(res.move)}, ${refLabel} ${res.game.san} ${fmt(res.game)}.`;
    const best = res.best;
    const moveCp = res.move?.mover_cp;
    const gameCp = res.game?.mover_cp;
    const haveMoverCp = Number.isFinite(moveCp) && Number.isFinite(gameCp);
    if (best && best.uci === res.move.uci) {
      if (!haveMoverCp || moveCp >= gameCp) text += " Yours is its pick.";
    } else if (best && best.uci !== res.game.uci) {
      const bestCp = best.mover_cp;
      if (!haveMoverCp || !Number.isFinite(bestCp) || bestCp > Math.max(moveCp, gameCp)) {
        text += ` Its pick: ${best.san} (${fmt(best)}).`;
      }
    }
    return text;
  }

  // A move the engine prefers to the game move, rates as good, or calls a decent alternative:
  // credit, then the game move is played and the game carries on
  _gameCredit(uci, san, expected, res) {
    const g = this.game;
    const equal = res.verdict === "equal" || res.verdict === "better";
    const played = san || uci;
    this._gameMark(expected, res.verdict, { try: g.tries + 1, played, loss: res.loss });
    if (equal) this.sound.correct();
    this._gameAdvanceLive(expected, {
      arrows: [
        { from: uci.slice(0, 2), to: uci.slice(2, 4), kind: "info" },
        { from: expected.uci.slice(0, 2), to: expected.uci.slice(2, 4), kind: "best" },
      ],
      playSound: !equal,
      fromLive: true,
    });
    const HEADLINES = {
      // "Prefers", not "better": a short search can misjudge a master's deeper idea
      better: `✓ ${played}: the engine prefers it to the game move, ${expected.move_label}.`,
      equal: `✓ ${played} is as good as the game move, ${expected.move_label}.`,
      decent: `${played} is a decent alternative. The game move was ${expected.move_label}.`,
    };
    this._gameAfterYourMove(
      HEADLINES[res.verdict],
      equal ? "good" : "warn",
      `${this._gameEngineText(res)} `
    );
  }

  // Not the game move, and not close enough to it: one more try, then the game move is shown
  _gameMiss(uci, san, res) {
    const g = this.game;
    g.tries += 1;
    this.sound.wrong();
    // The last try shows the game move anyway; before it, keep the game move's name hidden
    const last = g.tries >= GAME_TRIES;
    const engineText = res ? `${this._gameEngineText(res, { hideGame: !last })} ` : "";
    if (last) {
      this.gameReveal(san || uci, engineText);
      return;
    }
    if (this.currentNode === g.live) {
      this._renderBoardForNode(g.live, {
        interactive: false,
        arrows: [{ from: uci.slice(0, 2), to: uci.slice(2, 4), kind: "wrong" }],
      });
    }
    const annotated = g.tried.has(getSidelines(g.live).find((n) => n.uci === uci)?.nid)
      ? "The annotator looked at this move too. "
      : "";
    this.setFeedback(
      "bad",
      `✗ ${san || uci} isn't the game move.`,
      `${engineText}${annotated}One more try.`
    );
    this._updateActionButtons();
    const live = g.live;
    this._schedule(650, () => {
      if (this.drillState === "guessing" && this.currentNode === live) {
        this._renderBoardForNode(live, { interactive: this._gameCanGuessAt(live) });
      }
    });
  }

  // S, or a second miss: play the game move with an arrow on it and carry on
  gameReveal(wrongSan = "", engineText = "") {
    const g = this.game;
    if (this.drillState !== "guessing" || !g || this.awaitingReply || g.checking || g.live.turn !== g.turn) return;
    const mv = getMainlineChild(g.live);
    if (!mv) return;
    this._clearTimers();
    this._gameMark(mv, "missed");
    this._gameAdvanceLive(mv, {
      arrows: [{ from: mv.uci.slice(0, 2), to: mv.uci.slice(2, 4), kind: "best" }],
      playSound: true,
      fromLive: true,
    });
    this._gameAfterYourMove(
      wrongSan
        ? `✗ ${wrongSan} isn't it either. The game move was ${mv.move_label}.`
        : `The game move was ${mv.move_label}.`,
      "warn",
      engineText
    );
  }

  _gameMark(node, result, info = null) {
    this.game.results.push({ ply: node.ply, result, ...(info || {}) });
    this.game.marks.set(node.nid, result);
    if (info) this.game.markInfo.set(node.nid, info);
  }

  // Move the game on to `node`. Your own moves always bring the board back to the game; the
  // opponent's reply leaves you where you are if you're looking at an earlier move.
  _gameAdvanceLive(node, { arrows = [], playSound = false, follow = true, fromLive = false } = {}) {
    const g = this.game;
    const wasAtLive = this.currentNode === g.live;
    g.live = node;
    g.tries = 0;
    this.renderVariationTree();
    if (follow || wasAtLive) {
      // A reveal from an earlier move: start from the live position so the move animates
      if (fromLive && !wasAtLive) this.currentNode = node._parent;
      this._gameShowNode(node, { arrows, playSound });
    } else {
      if (playSound) this._playMoveSound(node.san, node);
      this._highlightVarNode(this.currentNode, false);
      this._updateGameReturnButton();
    }
    this._updateBoardFooter();
  }

  // `sub` (the engine's view, if any) leads the line under the headline; the annotator's notes on
  // side lines you guessed show as the note
  _gameAfterYourMove(strong, kind, sub = "") {
    const note = this._gameTakeLineNotes();
    if (!getMainlineChild(this.game.live)) {
      this._gameFinish(strong.replace(/^[✓✗] /, ""), note);
      return;
    }
    this._queueOpponentReply(strong, sub, note, kind);
  }

  // Called by _playOpponentReply while guessing
  _gamePlayOpponent() {
    const g = this.game;
    if (!g) return;
    const opp = getMainlineChild(g.live);
    if (!opp) {
      this._gameFinish("");
      return;
    }
    this._gameAdvanceLive(opp, { playSound: true, follow: false });
    if (!getMainlineChild(opp)) {
      this._gameFinish(`${opp.move_label} ended the game.`);
      return;
    }
    this._gamePromptMove(opp);
    if (this.currentNode !== g.live) {
      // Looking at an earlier move: say how to get back
      this.setFeedback("neutral", `${opp.move_label} was played. Your move.`);
    }
  }

  // Points per move, as games.py counts them: the game move or a move as good (or better), 1; a
  // decent alternative or the game move on the second try, ½; a second-try alternative, half that
  _gameSummary() {
    const results = this.game?.results || [];
    const count = (k) => results.filter((r) => r.result === k).length;
    const pointsMap = this.state?.constants?.result_points || RESULT_POINTS;
    const points = results.reduce((acc, r) => {
      const p = pointsMap[r.result] || 0;
      return acc + (ENGINE_RESULT_KINDS.includes(r.result) && r.try === 2 ? p / 2 : p);
    }, 0);
    const guessed = results.length;
    const first = count("first");
    return {
      first,
      second: count("second"),
      better: count("better"),
      equal: count("equal"),
      decent: count("decent"),
      missed: count("missed"),
      guessed,
      match: guessed ? Math.round((100 * first) / guessed) : 0,
      score: guessed ? Math.round((100 * points) / guessed) : 0,
    };
  }

  // "3 first try · 1 on the second try · 2 missed."
  _gameSummaryParts(s) {
    const parts = [`${s.first} first try`];
    if (s.second) parts.push(`${s.second} on the second try`);
    if (s.better) parts.push(`${s.better} the engine preferred`);
    if (s.equal) parts.push(`${s.equal} as good as the game move`);
    if (s.decent) parts.push(`${s.decent} decent ${s.decent === 1 ? "alternative" : "alternatives"}`);
    parts.push(`${s.missed} missed`);
    return `${parts.join(" · ")}.`;
  }

  // lastText describes the final move (yours or the opponent's); note is the annotator's on a
  // side line you guessed for it
  _gameFinish(lastText, note = "") {
    const g = this.game;
    if (!g) return;
    this.sound.complete();
    this._pendingSave = this._recordGameAttempt();
    const s = this._gameSummary();
    const strong = `${s.score >= 50 ? "✓ " : ""}${lastText ? `${lastText} ` : ""}Game over: you scored ${s.score}%` +
      (s.better || s.equal || s.decent ? ` (${s.match}% the game move on the first try).` : ".");
    document.getElementById("btn-game-return").classList.add("hidden");
    this._enterCompleted(
      s.score >= 50 ? "good" : "warn",
      strong,
      this._gameSummaryParts(s),
      g.live,
      note
    );
    this._gameShowMisses();
    this._evalGraphStart();
  }

  // Missed moves as links under the summary; each jumps to that move in the explorer, and a
  // button jumps straight to Drills filtered to this game's missed-move cards
  _gameShowMisses() {
    const g = this.game;
    const d = this.currentDetail;
    const missed = g.results
      .filter((r) => r.result === "missed")
      .map((r) => getNodeAtPly(d.tree, r.ply))
      .filter(Boolean);
    if (!missed.length) return;
    const box = document.getElementById("feedback-box");
    const wrap = document.createElement("span");
    wrap.className = "fb-misses";
    const drillBtn = d.temporary ? "" : `<button type="button" class="btn btn-secondary btn-xs miss-drill-btn" ` +
      `title="Open these missed moves on the Drills page">Drill misses</button>`;
    wrap.innerHTML = `<span class="fb-misses-label">Missed:</span>` + missed
      .map((n) => `<button type="button" class="miss-chip" title="Jump to this missed move on the game board." data-nid="${n.nid}">${escapeHtml(n.move_label)}</button>`)
      .join("") + drillBtn;
    box.appendChild(wrap);
    wrap.querySelectorAll(".miss-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        const node = this.nodeIndex.get(parseInt(btn.dataset.nid, 10));
        if (node) this.selectVariationNode(node, true);
      });
    });
    wrap.querySelector(".miss-drill-btn")?.addEventListener("click", () => {
      this._openMissedMovesForGame(d.id);
    });
  }

  async _openMissedMovesForGame(gameId) {
    await this._pendingSave;
    const card = (this.state?.exercises || []).find((e) => e.game_id === gameId);
    if (!card) {
      this.showToast("No missed-move cards for this game yet.", "info", 3000);
      return;
    }
    this.showPage("drills", true);
    this.clearQueueSearch();
    document.getElementById("filter-db").value = card.db_label;
    this.state.settings.filter_db = card.db_label;
    this.refreshChapterOptions(card.event);
    document.getElementById("queue-search").value = `"${card.players}"`; // the chapter holds every game
    document.getElementById("filter-status").value = "all";
    document.getElementById("filter-hide-retired").checked = true;
    this._persistFilters();
    this.rebuildQueueAndSelect(false);
  }

  async _recordGameAttempt() {
    const g = this.game;
    if (!g || g.recorded || this.currentDetail?.temporary) return null;
    g.recorded = true;
    try {
      const res = await this._reliablePost("/api/game/record", {
        game_id: g.id,
        side: g.side,
        start_ply: g.startPly,
        results: g.results,
      });
      if (!res) return null;
      this._patchGameRow(res.game, res.game_collections);
      // Restart, then "Review last attempt", shows this one
      if (this.currentDetail?.id === g.id && res.attempt) this.currentDetail.last_attempt = res.attempt;
      this._addMissedCards(res.missed_cards, res.summary);
      return res;
    } catch (err) {
      this.showToast(`Could not save the game result: ${err.message}`, "bad");
      return null;
    }
  }

  // New missed-move cards join the exercise list straight away
  _addMissedCards(cards, summary) {
    if (!this.state || !cards?.length) return;
    const list = this.state.exercises || (this.state.exercises = []);
    for (const card of cards) {
      const idx = list.findIndex((e) => e.id === card.id);
      if (idx >= 0) list[idx] = card;
      else list.push(card);
    }
    if (summary) {
      this.state.summary = summary;
      const badge = document.getElementById("badge-due");
      if (badge) {
        badge.textContent = summary.due;
        badge.classList.toggle("hidden", !(summary.due > 0));
      }
    }
    const n = cards.length;
    this.showToast(
      `${n} missed ${n === 1 ? "move" : "moves"} added to the "Game mistakes" book.`,
      "info",
      5000
    );
  }

  _gameFooter() {
    const el = document.getElementById("move-dots");
    const g = this.game;
    let text;
    if (!g) {
      const p = this._gamePrefs;
      const n = p ? this._gameMovesToGuess(p.side, this._gameStartNode(p.side, p.startMove)) : 0;
      text = `${n} ${n === 1 ? "move" : "moves"} to guess`;
    } else {
      const s = this._gameSummary();
      text = `Guessed ${s.guessed} of ${g.total}` + (s.guessed ? ` · score ${s.score}%` : "");
    }
    el.innerHTML = `<span class="move-dot-label">${escapeHtml(text)}</span>`;
  }

  // ------------------------------------------------------------- explorer hooks
  // While guessing, the explorer only shows what has been played: a node is visible once the
  // main-line move it hangs from has been reached.
  // While guessing, moves show up to the game's current move: the main line, and each side line
  // only as far as the game has got (its later moves could give the coming game moves away), so
  // a side line grows as the game goes on.
  _varNodeVisible(node) {
    if (this.drillState !== "guessing" || !this.game) return true;
    return node.ply <= this.game.live.ply;
  }

  // The mark (check, check with a plus, ≈ or cross) for moves guessed in this game's attempt
  _varMark(node) {
    const g = this.game;
    if (!g || g.id !== this.currentDetail?.id) return null;
    return g.marks.get(node.nid) || null;
  }

  // Side-line moves you guessed in this attempt (the annotator had looked at them too)
  _varTried(node) {
    const g = this.game;
    return Boolean(g && g.id === this.currentDetail?.id && g.tried.has(node.nid));
  }

  // The mark's tooltip, for moves the engine gave credit: what you played instead
  _varMarkTitle(node) {
    const info = this.game?.markInfo?.get(node.nid);
    if (!info) return null;
    const KINDS = {
      better: "the engine preferred it to the game move",
      equal: "as good as the game move",
      decent: "a decent alternative",
    };
    return `You played ${info.played}: ${KINDS[this.game.marks.get(node.nid)]}${info.try === 2 ? " (second try)" : ""}`;
  }
});
