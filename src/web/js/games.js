/**
 * SCID Drills: guess the move in master games (the Games page).
 *
 * States: game_setup (choose a side and the move to start from) -> guessing -> completed.
 * While guessing, game.live is the position reached in the game. The explorer shows the moves,
 * comments and the annotator's side lines up to there: a side line appears once the move it
 * branches from has been played or revealed. You can click back through them while the game
 * waits at the live position. Finished attempts go to the guess history, never to FSRS.
 */

// Queue columns on the Games page (the exercise and opening queue share the other set)
const GAME_QUEUE_HEAD = `<tr>
  <th class="col-res" title="Played before">Res</th>
  <th class="col-g-game">Game</th>
  <th class="col-g-year">Year</th>
  <th class="col-g-result">Result</th>
  <th class="col-moves">Moves</th>
  <th class="col-g-best" title="Best match: moves found on the first try">Best</th>
  <th class="col-menu"></th>
</tr>`;

const GAME_TRIES = 2; // a miss gets one retry before the game move is shown

mixinMethods(ScidDrillsApp, class GameMethods {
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
    document.getElementById("btn-game-return").addEventListener("click", () => this.gameReturnToLive());
  }

  // ------------------------------------------------------------- queue
  _gameQueueRows() {
    const dbVal = document.getElementById("filter-db").value;
    const terms = this._searchTerms();
    return (this.state?.games || [])
      .filter((g) => (dbVal === "__all__" || g.db_label === dbVal) && (!terms.length || this._matchesSearch(g, terms)))
      .sort((a, b) => a.db_name.localeCompare(b.db_name) || a.game_index - b.game_index);
  }

  _gameQueueRowsHtml(activeId) {
    return this.filtered.map((g) => {
      const played = (g.attempts || 0) > 0;
      const best = played && g.best_pct !== null && g.best_pct !== undefined ? `${Math.round(g.best_pct)}%` : "·";
      const bestTitle = played
        ? `Best ${best} as ${g.best_side || "?"} · ${g.attempts} attempt${g.attempts === 1 ? "" : "s"}`
        : "Not played yet";
      const game = g.players || g.event || `Game ${g.game_index}`;
      const title = [g.players, g.event, g.date, g.eco].filter(Boolean).join(" · ");
      return `<tr data-id="${escapeHtml(g.id)}" class="${g.id === activeId ? "active" : ""}">
        <td class="col-res">${played ? ICONS.resGood : ""}</td>
        <td class="col-g-game" title="${escapeHtml(title)}">${escapeHtml(game)}</td>
        <td class="col-g-year">${escapeHtml(g.year || "—")}</td>
        <td class="col-g-result">${escapeHtml(g.result === "1/2-1/2" ? "½-½" : g.result)}</td>
        <td class="col-moves">${g.moves}</td>
        <td class="col-g-best ${played ? "" : "is-dim"}" title="${escapeHtml(bestTitle)}">${best}</td>
        <td class="col-menu"><button class="row-menu-btn" data-menu-id="${escapeHtml(g.id)}" title="Options">⋯</button></td>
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

  _startGameSetup(d) {
    this.drillState = "game_setup";
    this.awaitingReply = false;
    this.drillRecorded = false;
    this.drillGrade = null;
    this.canUndoSlip = false;
    this.freePlayStack = [];
    this.game = null;
    this._setCoachComplete(false);
    document.getElementById("variation-card").classList.add("hidden");

    // Restarting the same game keeps its choices; a new game defaults to the winner from move 1
    const keep = this._gamePrefs?.id === d.id ? this._gamePrefs : null;
    const winner = d.result === "0-1" ? "Black" : "White";
    this._gamePrefs = { id: d.id, side: keep?.side || winner, startMove: keep?.startMove || 1 };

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

  _gameSetSide(side) {
    if (this.drillState !== "game_setup" || !this._gamePrefs) return;
    this._gamePrefs.side = side === "Black" ? "Black" : "White";
    this._gameRenderSetup(false, true);
  }

  _gameSetStartMove(value, commit) {
    if (this.drillState !== "game_setup" || !this._gamePrefs) return;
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
    const node = this._gameStartNode(p.side, p.startMove);
    const input = document.getElementById("game-start-move");
    input.min = nodes.length ? String(nodes[0].fullmove) : "1";
    input.max = nodes.length ? String(nodes[nodes.length - 1].fullmove) : "1";
    if (node) p.startMove = node.fullmove;
    if (writeInput || document.activeElement !== input) input.value = String(p.startMove);

    document.getElementById("side-pill").classList.remove("hidden");
    document.getElementById("side-swatch").className = `side-swatch ${p.side === "White" ? "white" : "black"}`;
    document.getElementById("side-label").textContent = `Playing ${p.side}`;

    this.currentNode = node || d.tree;
    this._renderBoardForNode(this.currentNode, { interactive: false, clearDrawings });
    if (!node) {
      this.setFeedback("neutral", `${p.side} has no moves to guess in this game.`, "Choose the other side.");
    } else {
      const count = this._gameMovesToGuess(p.side, node);
      this.setFeedback(
        "neutral",
        `Guess ${this._gamePlayerName(p.side)}'s moves as ${p.side}.`,
        `${count} ${count === 1 ? "move" : "moves"} to guess from move ${node.fullmove}. ` +
          "Press Space or Start when you're ready."
      );
    }
    this._updateBoardFooter();
    this._updateActionButtons();
  }

  // ------------------------------------------------------------- guessing
  gameStart() {
    const d = this.currentDetail;
    const p = this._gamePrefs;
    if (this.drillState !== "game_setup" || !d || !p) return;
    const node = this._gameStartNode(p.side, p.startMove);
    if (!node) return;
    this._clearTimers();
    this._drillToken++;
    this.game = {
      id: d.id,
      side: p.side,
      turn: this._gameUserTurn(p.side),
      startPly: node.ply,
      live: node,
      tries: 0,
      results: [],         // [{ ply, result }] in play order
      marks: new Map(),    // nid -> "first" | "second" | "missed"
      total: this._gameMovesToGuess(p.side, node),
      recorded: false,
    };
    this.drillState = "guessing";
    this.awaitingReply = false;
    document.getElementById("game-setup").classList.add("hidden");
    this.renderVariationTree();
    document.getElementById("variation-card").classList.remove("hidden");
    this._gameShowNode(node, { animate: false });
    this._gamePromptMove(null);
  }

  _gameCanGuessAt(node) {
    const g = this.game;
    return this.drillState === "guessing" && Boolean(g) && node === g.live && node.turn === g.turn &&
      !this.awaitingReply && Boolean(getMainlineChild(node));
  }

  // Show a node of the game on the board while guessing: the live position takes your move,
  // any other is just for looking at
  _gameShowNode(node, { arrows = [], playSound = false, animate = true } = {}) {
    const prev = this.freePlayStack.length === 0 ? this.currentNode : null;
    this.freePlayStack = [];
    this.currentNode = node;
    this._highlightVarNode(node, true);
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

  _gamePromptMove(opp) {
    const g = this.game;
    const note = ((opp || g.live.ply > 0) ? (g.live.comment || "") : "").trim();
    const num = Math.min(g.results.length + 1, g.total);
    this.setFeedback(
      "neutral",
      opp ? `${opp.move_label} was played. Your move.` : `Your move as ${g.side}.`,
      `Move ${num} of ${g.total}: what did ${this._gamePlayerName(g.side)} play? ` +
        "A miss gets one more try; S shows the game move.",
      note
    );
    this._updateBoardFooter();
    this._updateActionButtons();
  }

  _handleGameMove(uci, san) {
    const g = this.game;
    if (!g || this.currentNode !== g.live || !this._gameCanGuessAt(g.live)) return;
    const expected = getMainlineChild(g.live);
    if (uci === expected.uci) {
      const result = g.tries === 0 ? "first" : "second";
      this._gameMark(expected, result);
      if (getMainlineChild(expected)) this.sound.correct();
      this._gameAdvanceLive(expected);
      this._gameAfterYourMove(
        result === "first"
          ? `✓ ${expected.move_label}: that's the game move!`
          : `✓ ${expected.move_label}: found on the second try.`,
        result === "first" ? "good" : "warn"
      );
      return;
    }

    g.tries += 1;
    this.sound.wrong();
    if (g.tries >= GAME_TRIES) {
      this.gameReveal(san || uci);
      return;
    }
    this._renderBoardForNode(g.live, {
      interactive: false,
      arrows: [{ from: uci.slice(0, 2), to: uci.slice(2, 4), kind: "wrong" }],
    });
    this.setFeedback("bad", `✗ ${san || uci} isn't the game move.`, "One more try, or press S to see it.");
    this._updateActionButtons();
    const live = g.live;
    this._schedule(650, () => {
      if (this.drillState === "guessing" && this.currentNode === live) {
        this._renderBoardForNode(live, { interactive: this._gameCanGuessAt(live) });
      }
    });
  }

  // S, or a second miss: play the game move with an arrow on it and carry on
  gameReveal(wrongSan = "") {
    const g = this.game;
    if (this.drillState !== "guessing" || !g || this.awaitingReply || g.live.turn !== g.turn) return;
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
      "warn"
    );
  }

  _gameMark(node, result) {
    this.game.results.push({ ply: node.ply, result });
    this.game.marks.set(node.nid, result);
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

  _gameAfterYourMove(strong, kind) {
    const node = this.game.live;
    const note = (node.comment || "").trim();
    if (!getMainlineChild(node)) {
      this._gameFinish(note, strong.replace(/^[✓✗] /, ""));
      return;
    }
    this._queueOpponentReply(strong, "", note, kind);
  }

  // Called by _playOpponentReply while guessing
  _gamePlayOpponent() {
    const g = this.game;
    if (!g) return;
    const opp = getMainlineChild(g.live);
    if (!opp) {
      this._gameFinish("", "");
      return;
    }
    this._gameAdvanceLive(opp, { playSound: true, follow: false });
    if (!getMainlineChild(opp)) {
      this._gameFinish((opp.comment || "").trim(), `${opp.move_label} ended the game.`);
      return;
    }
    this._gamePromptMove(opp);
    if (this.currentNode !== g.live) {
      // Looking at an earlier move: say how to get back
      this.setFeedback(
        "neutral",
        `${opp.move_label} was played. Your move.`,
        "Press Esc or click Back to game to return to the game position.",
        (opp.comment || "").trim()
      );
    }
  }

  _gameSummary() {
    const results = this.game?.results || [];
    const count = (k) => results.filter((r) => r.result === k).length;
    const first = count("first");
    const second = count("second");
    const missed = count("missed");
    const guessed = first + second + missed;
    return { first, second, missed, guessed, pct: guessed ? Math.round((100 * first) / guessed) : 0 };
  }

  // lastText describes the final move (yours or the opponent's)
  _gameFinish(note, lastText) {
    const g = this.game;
    if (!g) return;
    this.sound.complete();
    this._pendingSave = this._recordGameAttempt();
    const s = this._gameSummary();
    const strong = `${s.pct >= 50 ? "✓ " : ""}${lastText ? `${lastText} ` : ""}Game over: ${s.pct}% match.`;
    const parts = [`${s.first} first try`];
    if (s.second) parts.push(`${s.second} on the second try`);
    parts.push(`${s.missed} missed`);
    document.getElementById("btn-game-return").classList.add("hidden");
    this._enterCompleted(
      s.pct >= 50 ? "good" : "warn",
      strong,
      `${parts.join(" · ")}. The whole game and its side lines are below. Press Space for the next game.`,
      g.live,
      note
    );
    this._gameShowMisses();
  }

  // Missed moves as links under the summary; each jumps to that move in the explorer
  _gameShowMisses() {
    const g = this.game;
    const missed = g.results
      .filter((r) => r.result === "missed")
      .map((r) => getNodeAtPly(this.currentDetail.tree, r.ply))
      .filter(Boolean);
    if (!missed.length) return;
    const box = document.getElementById("feedback-box");
    const wrap = document.createElement("span");
    wrap.className = "fb-misses";
    wrap.innerHTML = `<span class="fb-misses-label">Missed:</span>` + missed
      .map((n) => `<button type="button" class="miss-chip" data-nid="${n.nid}">${escapeHtml(n.move_label)}</button>`)
      .join("");
    box.appendChild(wrap);
    wrap.querySelectorAll(".miss-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        const node = this.nodeIndex.get(parseInt(btn.dataset.nid, 10));
        if (node) this.selectVariationNode(node, true);
      });
    });
  }

  async _recordGameAttempt() {
    const g = this.game;
    if (!g || g.recorded) return null;
    g.recorded = true;
    try {
      const res = await apiPost("/api/game/record", {
        game_id: g.id,
        side: g.side,
        start_ply: g.startPly,
        results: g.results,
      });
      this._patchGameRow(res.game, res.game_collections);
      return res;
    } catch (err) {
      this.showToast(`Could not save the game result: ${err.message}`, "bad");
      return null;
    }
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
      text = `Guessed ${s.guessed} of ${g.total}` + (s.guessed ? ` · ${s.first} first try (${s.pct}%)` : "");
    }
    el.innerHTML = `<span class="move-dot-label">${escapeHtml(text)}</span>`;
  }

  // ------------------------------------------------------------- explorer hooks
  // While guessing, the explorer only shows what has been played: a node is visible once the
  // main-line move it hangs from has been reached.
  _varNodeVisible(node) {
    if (this.drillState !== "guessing" || !this.game) return true;
    let anchor = node.ply;
    let cur = node;
    while (cur && !cur.is_mainline) {
      anchor = cur.ply;
      cur = cur._parent;
    }
    return anchor <= this.game.live.ply;
  }

  // ✓ / ✗ for moves guessed in this game's attempt
  _varMark(node) {
    const g = this.game;
    if (!g || g.id !== this.currentDetail?.id) return null;
    return g.marks.get(node.nid) || null;
  }
});
