/**
 * Firzan: the active drill (exercises and opening lines) and the drill actions.
 *
 *
 * State machine:
 * - awaiting_first: Waiting for move 1. Misses and reveals are recorded immediately.
 * - playing_line:   Move 1 succeeded! Opponent auto-replies along the mainline; user plays moves 2+
 *                   under the selected book policy.
 * - completed:      Mainline finished or revealed. Interactive Variation & Comments Explorer unlocks!
 * Master games (game_setup, guessing) are in games.js.
 */

mixinMethods(FirzanApp, class DrillMethods {
  // ------------------------------------------------------------- active drill
  _clearTimers() {
    for (const t of this._timers) clearTimeout(t);
    this._timers = [];
  }

  _schedule(ms, fn) {
    const tok = this._drillToken;
    const tid = setTimeout(() => {
      if (tok !== this._drillToken) return;
      fn();
    }, ms);
    this._timers.push(tid);
  }

  showEmptyState() {
    this._evalGraphHide();
    this._clearTimers();
    this._drillToken++;
    this._queuePanel = null;
    document.getElementById("btn-keep-going").classList.add("hidden");
    document.getElementById("btn-review-now").classList.add("hidden");
    document.getElementById("btn-review-other").classList.add("hidden");
    document.getElementById("btn-show-all-statuses").classList.add("hidden");
    this.currentRow = null;
    this.currentDetail = null;
    this.currentNode = null;
    this.drillState = "idle";
    this.awaitingReply = false;
    this.canUndoSlip = false;
    this.canMarkEasy = false;
    this.drillMarkedEasy = false;
    this._easySaving = false;
    this.freePlayStack = [];
    this.game = null;
    document.getElementById("game-setup").classList.add("hidden");
    document.getElementById("btn-game-return").classList.add("hidden");

    // Browsing keeps the same board footprint without starting a review.
    this.board.show({
      fen: this._browsing
        ? "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
        : "8/8/8/8/8/8/8/8 w - - 0 1",
      flipped: this._browsing ? false : null,
      interactive: false,
    });
    document.getElementById("coach-breadcrumb").textContent = "Firzan";
    document.getElementById("side-pill").classList.add("hidden");
    document.getElementById("pre-prompt").classList.add("hidden");
    this._setCoachComplete(false);
    document.getElementById("variation-card").classList.add("hidden");
    document.getElementById("move-dots").innerHTML = "";
    document.getElementById("srs-pill").innerHTML = "";

    if (this.isGamesMode()) {
      const any = (this.state?.games || []).length > 0;
      document.getElementById("coach-title").textContent = any ? "No games match" : "No games yet";
      this.setFeedback(
        "neutral",
        any
          ? "Clear the search or change the filters."
          : "Add master games on the Library page.",
      );
      this._updateActionButtons();
      return;
    }

    const isOp = this.isOpeningMode();
    let title = isOp ? "No opening lines available" : "No exercises available";
    let body = isOp
      ? "Add a repertoire on the Library page, or switch one on there."
      : "Add an exercise book on the Library page, or switch one on there.";
    const totalLoaded = isOp ? (this.state?.openings || []).length : (this.state?.exercises || []).length;
    if (totalLoaded > 0) {
      title = isOp ? "No opening lines match these filters" : "No exercises match these filters";
      body = "";
    }
    document.getElementById("coach-title").textContent = title;
    this.setFeedback("neutral", body);
    this._updateActionButtons();
  }

  async loadExercise(row, manual = false) {
    this._setBrowsing(false);
    this._calc = null;
    this._evalGraphHide();
    this._clearTimers();
    const tok = ++this._drillToken;
    this._queuePanel = null;
    this._drillTouched = false;
    this._varCollapsedState = false;
    this._applyVarCollapsed();
    document.getElementById("btn-keep-going").classList.add("hidden");
    document.getElementById("btn-review-now").classList.add("hidden");
    document.getElementById("btn-review-other").classList.add("hidden");
    document.getElementById("btn-show-all-statuses").classList.add("hidden");
    this.currentRow = row;
    this._updateReviewDueButton();
    // The previous item stayed listed only while it was on the board (see _computeFilteredQueue)
    if (this._queueKeptId && this._queueKeptId !== row.id) {
      this.filtered = this._computeFilteredQueue();
      this.renderSummary();
      this.renderQueueTable();
    }
    // Until the new item arrives, the board still shows the previous one: lock it so a move
    // can't be graded against the old position and saved under the new item's id.
    this.drillState = "loading";
    this.canUndoSlip = false;
    this.board.lock();
    this._highlightQueueRow(row.id);
    const isOp = row.kind === "opening" || this.isOpeningMode();
    let endpoint = isOp
      ? `/api/opening/${encodeURIComponent(row.id)}`
      : `/api/exercise/${encodeURIComponent(row.id)}`;
    if (row.kind === "game") endpoint = `/api/game/${encodeURIComponent(row.id)}`;

    try {
      const detail = await apiGet(endpoint);
      if (tok !== this._drillToken) return;
      this.currentDetail = detail;
      this._newAttempt(detail, manual);
      this.nodeIndex = indexTree(detail.tree);
      this.startFreshDrill();
    } catch (err) {
      if (tok !== this._drillToken) return;
      // Nothing is loaded: forget the row, so clicking it again retries
      this.currentRow = null;
      this.currentDetail = null;
      this._highlightQueueRow(null);
      this.showToast(`Could not load item: ${err.message}. Click it again to retry.`, "bad");
    }
  }

  startFreshDrill() {
    this._evalGraphHide();
    this._clearTimers();
    this._drillToken++;
    const d = this.currentDetail;
    if (!d) return;
    document.getElementById("game-setup").classList.add("hidden");
    document.getElementById("btn-game-return").classList.add("hidden");

    if (d.kind === "game") {
      this._startGameSetup(d);
      return;
    }
    this.game = null;
    if (d.kind === "opening" || this.isOpeningMode()) {
      this._startFreshOpeningDrill(d);
      return;
    }

    this.currentNode = getNodeAtPly(d.tree,this.study?.practicePly||0) || d.tree;
    this._setCoachComplete(false);
    this.drillState = "awaiting_first";
    this.awaitingReply = false;
    this.drillRecorded = false;
    this.drillGrade = null;
    this.drillHinted = false;
    this.openingMissed = false;
    this.openingStartPly = 0;
    this.canUndoSlip = false;
    this.canMarkEasy = false;
    this.drillMarkedEasy = false;
    this._easySaving = false;
    this.freePlayStack = [];

    // Hide variations & comments until solved/revealed
    document.getElementById("variation-card").classList.add("hidden");

    // Breadcrumb + Side pill
    const crumb = document.getElementById("coach-breadcrumb");
    crumb.innerHTML = (d.is_new ? `<span class="new-chip">NEW</span>` : "") +
      `<span>${escapeHtml(d.db_label)}</span>` +
      (d.event ? `<span>/</span><span>${escapeHtml(d.event)}</span>` : "") +
      (d.blunder_subphase ? `<span>/</span><span>${escapeHtml(d.blunder_subphase)}</span>` : "") +
      `<span>/</span><span>${escapeHtml(d.ref)}</span>`;

    const sidePill = document.getElementById("side-pill");
    sidePill.classList.remove("hidden");
    const sw = document.getElementById("side-swatch");
    sw.className = `side-swatch ${d.side === "White" ? "white" : "black"}`;
    document.getElementById("side-label").textContent = `${d.side} to move`;

    document.getElementById("coach-title").textContent = d.players
      ? `${d.players}${d.date ? ` (${d.date})` : ""}`
      : `${d.event || d.db_label} — ${d.ref}`;

    // Pre-move prompt comment (only if present; move comments stay hidden)
    const preEl = document.getElementById("pre-prompt");
    if (d.prompt) {
      preEl.textContent = d.prompt;
      preEl.classList.remove("hidden");
    } else {
      preEl.classList.add("hidden");
    }

    const targetMoves = this._exerciseTargetMoves(d);
    const mvWord = targetMoves === 1 ? "move" : "moves";
    if (d.blunder_kind) {
      this.setFeedback(
        "neutral",
        d.blunder_kind === "punish" ? `Punish ${d.blunder_san}: find the winning move for ${d.side}.`
          : `Find the winning move for ${d.side}.`,
        this._engineReady() ? "Any move Stockfish rates as good also passes." : ""
      );
    } else if (d.game_id) {
      this.setFeedback(
        "neutral",
        `Find the game move for ${d.side}.`,
        this._engineReady() ? "A move Stockfish rates as good also passes." : ""
      );
    } else {
      this.setFeedback(
        "neutral",
        `Find the best move for ${d.side}.`,
        `${targetMoves} ${mvWord}`
      );
    }

    this._renderBoardForNode(this.currentNode, { interactive: true, clearDrawings: true });
    this._updateBoardFooter();
    this._updateActionButtons();
  }

  _exerciseStopPly(ex) {
    if (!ex || ex.personal || !ex.decisive_ply) return 0;
    return this._training().stop_decisive === false ? 0 : ex.decisive_ply;
  }

  _exerciseTargetMoves(ex) {
    if (!ex) return 0;
    const stopPly = this._exerciseStopPly(ex);
    return stopPly > 0 ? Math.floor((stopPly + 1) / 2) : ex.solver_moves;
  }

  _isLineCompleteAfter(node) {
    if (!node || !getMainlineChild(node)) return true;
    const stopPly = this._exerciseStopPly(this.currentDetail);
    return stopPly > 0 && node.ply >= stopPly;
  }

  _decisiveTailNote(node) {
    const full = this.currentDetail?.solver_moves || 0;
    const done = Math.floor(((node?.ply || 0) + 1) / 2);
    const rem = full - done;
    return rem > 0 ? `${rem} more illustrative move${rem === 1 ? "" : "s"} unlocked below.` : "";
  }

  // Your moves in a review of this line: from its start (past the first moves you know), or all of
  // them in a full review and with From move 1
  _openingMoves(d, full = this.study?.full) {
    if (full || this._openingStartMode() === "start") return d.player_moves_full;
    return d.player_moves_branch - (d.known_moves || 0);
  }

  _startFreshOpeningDrill(d) {
    this._setCoachComplete(false);
    this.drillState = "playing_opening";
    this.awaitingReply = false;
    this.drillRecorded = false;
    this.drillGrade = null;
    this.drillHinted = false;
    this.openingMissed = false;
    this.canUndoSlip = false;
    this.canMarkEasy = false;
    this.drillMarkedEasy = false;
    this._easySaving = false;
    this.freePlayStack = [];
    this._lastMoveComment = "";

    document.getElementById("variation-card").classList.add("hidden");

    const fromStart = this.study?.full || this._openingStartMode() === "start";
    let startPly = fromStart ? (d.side === "Black" ? 1 : 0) : (d.start_ply ?? d.branch_ply ?? 0);
    if (this.study?.practicePly != null) startPly=this.study.practicePly;
    const startNode = getNodeAtPly(d.tree, startPly);
    if (!startNode || !getMainlineChild(startNode)) {
      startPly = 0;
    }
    this.openingStartPly = startPly;
    this.currentNode = getNodeAtPly(d.tree, startPly) || d.tree;

    const crumb = document.getElementById("coach-breadcrumb");
    crumb.innerHTML = (d.is_new ? `<span class="new-chip">NEW</span>` : "") +
      `<span>${escapeHtml(d.db_label)}</span>` +
      `<span>/</span><span>${escapeHtml(d.ref)}</span>`;

    const sidePill = document.getElementById("side-pill");
    sidePill.classList.remove("hidden");
    const sw = document.getElementById("side-swatch");
    sw.className = `side-swatch ${d.side === "White" ? "white" : "black"}`;
    document.getElementById("side-label").textContent = `${d.side} to move`;

    document.getElementById("coach-title").textContent = d.chapter || d.db_label;

    // The chapter's intro note can name the very moves being tested, so a graded run keeps it
    // hidden until the line is finished (_enterCompleted shows it); walkthroughs and ungraded
    // practice show it straight away.
    const learning = this._wantsLearnStep(d) && !this.study?.replay;
    const graded = !learning && !this.study?.replay && !this.study?.repair;
    const preEl = document.getElementById("pre-prompt");
    if (d.intro_comment && !graded) {
      preEl.textContent = d.intro_comment;
      preEl.classList.remove("hidden");
    } else {
      preEl.classList.add("hidden");
    }

    if (learning) {
      this._beginLearnStep(startPly);
      return;
    }

    const totalMoves = this._openingMoves(d);
    const mvWord = totalMoves === 1 ? "move" : "moves";
    const skipped = !fromStart && startPly === d.start_ply ? d.known_moves : 0;
    if (startPly > 0 && this.currentNode.uci) {
      const animateFrom = { from: this.currentNode.uci.slice(0, 2), to: this.currentNode.uci.slice(2, 4) };
      this._renderBoardForNode(this.currentNode, { interactive: true, animateFrom, clearDrawings: true });
      const oppNote = (this.currentNode.comment || "").trim();
      this.setFeedback(
        "neutral",
        `Opponent played ${this.currentNode.move_label}.`,
        (skipped ? `You know the first ${skipped === 1 ? "move" : `${skipped} moves`}, so this starts at move ${skipped + 1}. ` : "") +
          `${totalMoves} ${mvWord} to play.`,
        oppNote
      );
    } else {
      this._renderBoardForNode(this.currentNode, { interactive: true, clearDrawings: true });
      this.setFeedback(
        "neutral",
        `Play your opening line for ${d.side}.`,
        `${totalMoves} ${mvWord}`
      );
    }

    this._updateBoardFooter();
    this._updateActionButtons();
  }

  // ------------------------------------------------------------- learn step (new opening lines)
  // A line you have never drilled is walked through once before it is tested: each of your moves
  // is shown with an arrow (play it, press Space to advance with the opponent's reply, or step
  // backward/forward ply-by-ply with ← / → / Home / End / mouse wheel). Nothing is graded until
  // "Drill it" (or Space at the end).
  _wantsLearnStep(d) {
    return this.state?.settings?.opening_learn_new !== false &&
      d.state === "new" && this._learnedLineId !== d.id;
  }

  _beginLearnStep(startPly) {
    this.drillState = "learning_opening";
    this._learnBusy = false;
    const node = this.currentNode;
    const atBranch = startPly > 0 && Boolean(node.uci);
    this._learnPrompt(
      atBranch ? { from: node.uci.slice(0, 2), to: node.uci.slice(2, 4) } : null,
      atBranch ? node : null,
      atBranch ? (node.comment || "").trim() : ""
    );
  }

  _isMyTurnAt(node) {
    const myTurn = this.currentDetail?.side === "White" ? "w" : "b";
    return Boolean(node) && node.turn === myTurn;
  }

  // Show the arrow for your next move; opp is the opponent move just played, if any
  _learnPrompt(animateFrom, opp, note) {
    const mine = getMainlineChild(this.currentNode);
    if (!mine) {
      this._finishLearnStep(animateFrom, note, true);
      return;
    }
    this._renderBoardForNode(this.currentNode, {
      interactive: true,
      arrows: [{ from: mine.uci.slice(0, 2), to: mine.uci.slice(2, 4), kind: "best" }],
      animateFrom,
      clearDrawings: true,
    });
    this._updateBoardFooter();
    this.setFeedback(
      "neutral",
      `${opp ? `Opponent played ${opp.move_label}. ` : ""}Your move: ${mine.move_label}.`,
      "New line: play the arrowed move, or step with ← / → / Space. Not graded.",
      note
    );
    this._updateActionButtons();
  }

  // Display any mainline position during the learn walkthrough (used by ← / → / Home / End / wheel)
  _learnShowNode(node, { animateFrom = null, playSound = false } = {}) {
    this._clearTimers();
    this._learnBusy = false;
    this.currentNode = node;
    const nxt = getMainlineChild(node);
    if (playSound && node.uci) this._playMoveSound(node.san, node);
    const note = (node.comment || "").trim();
    if (!nxt) {
      this._finishLearnStep(animateFrom, note, true);
      return;
    }
    this.drillState = "learning_opening";
    if (this._isMyTurnAt(node)) {
      this._learnPrompt(animateFrom, node.uci ? node : null, note);
      return;
    }
    this._renderBoardForNode(node, {
      interactive: false,
      animateFrom,
      clearDrawings: true,
    });
    this._updateBoardFooter();
    const strong = node.uci
      ? `${node.move_label} — Opponent replies ${nxt.move_label}.`
      : `Starting position — Opponent opens with ${nxt.move_label}.`;
    this.setFeedback(
      "neutral",
      strong,
      "New line: step with ← / → or press Space. Not graded.",
      note
    );
    this._updateActionButtons();
  }

  learnStep(delta) {
    if (!this._isLearning() || !this.currentNode) return;
    if (delta < 0) {
      const prev = this.currentNode._parent;
      if (!prev) return;
      this._learnShowNode(prev, { animateFrom: null, playSound: false });
      return;
    }
    if (delta > 0) {
      const nxt = getMainlineChild(this.currentNode);
      if (!nxt) return;
      const animateFrom = nxt.uci ? { from: nxt.uci.slice(0, 2), to: nxt.uci.slice(2, 4) } : null;
      this._learnShowNode(nxt, { animateFrom, playSound: true });
    }
  }

  learnGoStart() {
    if (!this._isLearning() || !this.currentDetail) return;
    const startNode = getNodeAtPly(this.currentDetail.tree, this.openingStartPly) || this.currentDetail.tree;
    const target = (this.currentNode && this.currentNode.ply <= this.openingStartPly)
      ? this.currentDetail.tree
      : startNode;
    if (target === this.currentNode) return;
    this._learnShowNode(target, { animateFrom: null, playSound: false });
  }

  learnGoEnd() {
    if (!this._isLearning() || !this.currentNode) return;
    let cur = this.currentNode;
    while (true) {
      const nxt = getMainlineChild(cur);
      if (!nxt) break;
      cur = nxt;
    }
    if (cur === this.currentNode && this.drillState === "learned_opening") return;
    this._learnShowNode(cur, { animateFrom: null, playSound: false });
  }

  _handleLearnMove(uci, san) {
    if (this._learnBusy) return;
    const mine = getMainlineChild(this.currentNode);
    if (!mine) return;
    if (uci === mine.uci) {
      this._learnPlay(mine);
      return;
    }
    this._renderBoardForNode(this.currentNode, {
      interactive: true,
      arrows: [{ from: mine.uci.slice(0, 2), to: mine.uci.slice(2, 4), kind: "best" }],
    });
    this.setFeedback(
      "neutral",
      `${san || uci} isn't the repertoire move. Play ${mine.move_label}.`,
      "Not graded."
    );
  }

  // Space / Enter during the learn step: play your next move (with opponent reply),
  // or step past an opponent move if you arrow-stepped onto their turn.
  learnPlayNext() {
    if (this.drillState !== "learning_opening" || this._learnBusy) return;
    const nxt = getMainlineChild(this.currentNode);
    if (!nxt) return;
    if (!this._isMyTurnAt(this.currentNode)) {
      const animateFrom = nxt.uci ? { from: nxt.uci.slice(0, 2), to: nxt.uci.slice(2, 4) } : null;
      this._learnShowNode(nxt, { animateFrom, playSound: true });
      return;
    }
    this._learnPlay(nxt);
  }

  _learnPlay(mine) {
    this._learnBusy = true;
    this.currentNode = mine;
    this._playMoveSound(mine.san, mine);
    this._renderBoardForNode(mine, {
      interactive: false,
      animateFrom: { from: mine.uci.slice(0, 2), to: mine.uci.slice(2, 4) },
    });
    this._updateBoardFooter();
    const myNote = (mine.comment || "").trim();
    const opp = getMainlineChild(mine);
    if (!opp) {
      this._finishLearnStep(null, myNote, false);
      return;
    }
    this.setFeedback("good", `✓ ${mine.move_label}`, "", myNote);
    const delay = Math.max(350, Math.min(this.state?.settings?.opponent_delay_ms ?? 800, 1200));
    this._schedule(delay, () => {
      if (this.drillState !== "learning_opening") return;
      this._learnBusy = false;
      this.currentNode = opp;
      this._playMoveSound(opp.san, opp);
      const oppNote = (opp.comment || "").trim();
      const note = [myNote && `${mine.move_label}: ${myNote}`, oppNote && `${opp.move_label}: ${oppNote}`]
        .filter(Boolean)
        .join(" · ");
      this._learnPrompt({ from: opp.uci.slice(0, 2), to: opp.uci.slice(2, 4) }, opp, note);
    });
  }

  _finishLearnStep(animateFrom, note, render = Boolean(animateFrom)) {
    this._learnBusy = false;
    this.drillState = "learned_opening";
    if (render) {
      this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom, clearDrawings: true });
    }
    this._updateBoardFooter();
    // The plan comment is the last move's comment, which the note may already show
    const plan = (this.currentDetail.leaf_comment || "").trim();
    const fullNote = plan && !note.includes(plan) ? [note, plan].filter(Boolean).join(" · ") : note;
    this.setFeedback(
      "good",
      "That's the whole line.",
      "Now play it from memory. This run is graded (or ← / Restart to review again).",
      fullNote
    );
    this._updateActionButtons();
  }

  _isLearning() {
    return this.drillState === "learning_opening" || this.drillState === "learned_opening";
  }

  // Leave the learn step (finished or not) and start the graded drill
  actionDrillNow() {
    if (!this.currentDetail || !this._isLearning()) return;
    this._learnedLineId = this.currentDetail.id;
    this.study.started = Date.now();
    this.startFreshDrill();
  }

  _badgeForNode(node) {
    const d = this.currentDetail;
    if (!d || !node || node.nid === d.tree.nid || !node.uci) return null;
    const resolved = window.resolveNagBadge(node.nags);
    if (!resolved) return null;
    return { sq: node.uci.slice(2, 4), sym: resolved.sym, color: resolved.color };
  }

  _renderBoardForNode(node, { interactive = false, arrows = [], animateFrom = null, clearDrawings = false, showBadge = true } = {}) {
    const d = this.currentDetail;
    if (!d || !node) return;
    const isRoot = node.nid === d.tree.nid;
    this.board.show({
      fen: node.fen,
      flipped: d.side === "Black",
      interactive,
      legal: interactive ? (node.legal || {}) : {},
      lastMove: isRoot ? d.last_move : node.uci,
      checkSq: node.check_sq,
      hintSq: null,
      arrows,
      nagBadge: showBadge ? this._badgeForNode(node) : null,
      animateFrom,
      clearDrawings,
    });
  }

  _updateBoardFooter() {
    const d = this.currentDetail;
    const row = this.currentRow;
    if (!d || !row) return;
    if (d.kind === "game") {
      this._gameFooter();
      return;
    }

    const isOp = d.kind === "opening" || this.isOpeningMode();
    let total;
    let done;
    if (isOp) {
      total = this._openingMoves(d);
      const relPly = Math.max(0, (this.currentNode ? this.currentNode.ply : 0) - this.openingStartPly);
      done = Math.min(total, Math.floor((relPly + 1) / 2));
    } else {
      total = this._exerciseTargetMoves(d);
      const ply = this.currentNode ? this.currentNode.ply : 0;
      done = Math.min(total, Math.floor((ply + 1) / 2));
    }

    const dotsEl = document.getElementById("move-dots");
    const maxDots = Math.min(total, 14);
    let html = "";
    for (let i = 0; i < maxDots; i++) {
      const cls = i < done ? "done" : (i === done && this.drillState !== "completed" ? "current" : "");
      html += `<span class="move-dot ${cls}"></span>`;
    }
    html += `<span class="move-dot-label">Move ${done}/${total}</span>`;
    dotsEl.innerHTML = html;

    const srsEl = document.getElementById("srs-pill");
    const duePart = /^(due|now)$/i.test(String(row.due_text || "")) ? "Due now" : `Next in ${row.due_text}`;
    const pipHtml = (n, cls = "") => {
      let out = `<span class="srs-pips" aria-hidden="true">`;
      for (let i = 0; i < 4; i++) out += `<span class="srs-pip${i < n ? ` on ${cls}` : ""}"></span>`;
      return `${out}</span>`;
    };
    const missed = row.lapses ? ` · Missed ${row.lapses}×` : "";
    if (row.stability === null || row.stability === undefined) {
      srsEl.innerHTML = `${pipHtml(0)}<span>New</span>`;
      setHud(srsEl, "@card", "New: finish it once to start its review schedule");
    } else if (row.status === "failed") {
      srsEl.innerHTML = `${pipHtml(1, "bad")}<span>Relearning${missed} · ${escapeHtml(duePart)}</span>`;
      setHud(srsEl, "@card", `Missed last time, so it comes back soon. Memory: ${row.stability_text} · Difficulty: ${row.difficulty}/10 · Lapses: ${row.lapses}`);
    } else {
      const stab = Number(row.stability) || 0;
      const lvl = stab >= 21 ? 4 : stab >= 7 ? 3 : stab >= 1 ? 2 : 1;
      const cls = stab >= 21 ? "mastered" : "good";
      const rPct = row.retrievability !== null && row.retrievability !== undefined
        ? `${Math.round(row.retrievability * 100)}%`
        : "—";
      const tail = this.drillState === "completed" ? "" : ` · ${escapeHtml(duePart)}`;
      srsEl.innerHTML = `${pipHtml(lvl, cls)}<span>Memory ${escapeHtml(row.stability_text)}${missed}${tail}</span>`;
      setHud(srsEl, "@card", `Memory ${row.stability_text}: how long until your chance of recalling it falls to 90%.\nDifficulty ${row.difficulty ?? "—"} of 10 · Recall now: ${rPct} · Lapses: ${row.lapses}`);
    }
  }

  setFeedback(kind, strongText, subText = "", noteText = "") {
    const box = document.getElementById("feedback-box");
    box.className = `feedback-box ${kind}`;
    let text = String(strongText || "");
    let iconHtml = "";
    if (text.startsWith("✓ ")) {
      text = text.slice(2);
      iconHtml = ICONS.resGood;
    } else if (text.startsWith("✗ ")) {
      text = text.slice(2);
      iconHtml = ICONS.resBad;
    }
    box.innerHTML = `<span class="fb-strong">${iconHtml}<span>${escapeHtml(text)}</span></span>` +
      (noteText ? `<span class="fb-note">${escapeHtml(noteText)}</span>` : "") +
      (subText ? `<span class="fb-sub">${escapeHtml(subText)}</span>` : "");
  }

  // Under a graded result: the card's memory on the tiles' colour scale, with a tick where it was before
  _renderMemoryChange() {
    const box = document.getElementById("feedback-box");
    box.querySelector(".fb-memory")?.remove();
    const row = this.currentRow;
    const before = this._memoryBefore;
    if (this.isGamesMode() || this.study?.replay || !row?.stability || before?.id !== row.id) return;
    // Half a day to 60 days, on a log scale
    const at = (days) => Math.round(1000 * Math.min(1, Math.max(0.02, Math.log(days / 0.5) / Math.log(120)))) / 10;
    const was = before.stability;
    const tick = was ? `<span class="fb-memory-was" style="left: ${at(was)}%"></span>` : "";
    const times = was ? row.stability / was : 0;
    const hud = {
      title: "Memory after this review",
      badge: was ? `${times.toFixed(1)}×` : "First review",
      badgeCls: !was ? "" : times >= 1 ? "good" : "bad",
      rows: [
        ...(was ? [{ k: "Before", v: formatStability(was) }] : []),
        { k: "Now", v: formatStability(row.stability), cls: dcStabClass(row.stability, row.mastered) },
        { k: "Next review", v: row.state === "due" ? "now" : `in ${row.due_text}` },
      ],
      note: `How long until your chance of recalling it falls to 90%.${was ? " The tick is where it was before." : ""}`,
    };
    box.insertAdjacentHTML("beforeend",
      `<span class="fb-memory" ${hudAttrs(hud, `Memory: how long until your chance of recalling it falls to 90%.${was ? " The tick is where it was before this review." : ""}`)}>` +
      `<span>Memory</span><span class="fb-memory-track"><span class="fb-memory-fill" style="width: ${at(row.stability)}%; background: ${memoryColor(row)}"></span>${tick}</span>` +
      `<span>${was ? `${escapeHtml(formatStability(was))} → ` : ""}<b>${escapeHtml(formatStability(row.stability))}</b></span></span>`);
  }

  _updateActionButtons() {
    this._recallControls();
    const have = Boolean(this.currentDetail);
    const active = (
      this.drillState === "awaiting_first" ||
      this.drillState === "playing_line" ||
      this.drillState === "playing_opening"
    ) && !this.awaitingReply;
    const order = document.getElementById("filter-order").value;
    const games = this.isGamesMode();
    let more;
    if (this._searchTerms().length) more = this._searchNextRow() !== null;
    else if (games) more = this._neighbour(1) !== null;
    else if (order !== "review") more = this._neighbour(1) !== null;
    else if (this._usesDailyQueue()) more = Boolean(this.currentRow); // leads to next item or end-of-queue panel
    else more = this.filtered.length > 1;

    const learning = this._isLearning();
    const setup = this.drillState === "game_setup";
    // Next only shows between items: never while one is loading or under way (the queue still
    // lets you switch)
    const underWay = ["loading", "awaiting_first", "playing_line", "playing_opening", "guessing"]
      .includes(this.drillState);
    document.getElementById("btn-hint").disabled = !active;
    const restart = document.getElementById("btn-restart");
    restart.disabled = !have || setup;
    restart.title = games ? "Restart the game (R)"
      : this.drillRecorded || this.study?.replay ? "Go through it again, ungraded: your grade stays as it is (R)"
        : "Return to the start. A hint you already used still counts (R)";
    document.getElementById("btn-answer").disabled = games
      ? !(this.game && this._gameCanGuessAt(this.game.live))
      : !have || this.drillState === "completed" || learning;
    document.getElementById("btn-next").disabled = !more;
    // During the learn step "Drill it" (and before a game, "Start") takes Next's place as the
    // one primary action
    document.getElementById("btn-next").classList.toggle("hidden", learning || setup || underWay);
    document.getElementById("btn-explore").classList.toggle("hidden", games || this.drillState !== "completed");
    document.getElementById("btn-drill-now").classList.toggle("hidden", !learning);
    document.getElementById("btn-game-start").classList.toggle("hidden", !setup);
    document.getElementById("btn-game-review").classList.toggle("hidden", !(setup && this.currentDetail?.last_attempt));
    document.getElementById("btn-flip").disabled = !have;

    const replyBtn = document.getElementById("btn-reply");
    const showManualReply = this.awaitingReply && !this._isAutoReply();
    replyBtn.classList.toggle("hidden", !showManualReply);
    replyBtn.disabled = !this.awaitingReply;

    const undoBtn = document.getElementById("btn-undo-slip");
    if (undoBtn) {
      const undoPhase = this.drillState === "awaiting_first" || this.drillState === "playing_opening";
      const showUndo = !this.study?.replay && this.canUndoSlip && undoPhase && !this.awaitingReply;
      undoBtn.classList.toggle("hidden", !showUndo);
      undoBtn.disabled = !showUndo;
    }

    document.getElementById("page-drills").classList.toggle("review-complete", this.drillState==="completed" && !games);
  }

  _patchExerciseFromServer(item, summary, isOpening = false) {
    if (!this.state || !item) return;
    const listKey = isOpening ? "openings" : "exercises";
    if (summary) {
      if (isOpening) this.state.opening_summary = summary;
      else this.state.summary = summary;
    }
    const arr = this.state[listKey] || [];
    const idx = arr.findIndex((e) => e.id === item.id);
    if (idx >= 0) arr[idx] = item;
    const fidx = this.filtered.findIndex((e) => e.id === item.id);
    if (fidx >= 0) this.filtered[fidx] = item;
    if (this.currentRow && this.currentRow.id === item.id) {
      this.currentRow = item;
    }
    this.renderSummary();
    this.renderQueueTable();
    this._updateBoardFooter();

    if (summary) {
      const badgeId = isOpening ? "badge-openings-due" : "badge-due";
      const dueBadge = document.getElementById(badgeId);
      if (dueBadge) {
        if (summary.due > 0) {
          dueBadge.textContent = summary.due;
          dueBadge.classList.remove("hidden");
        } else {
          dueBadge.classList.add("hidden");
        }
      }
    }
  }

  // Results are saved in the background. Next waits for the save in flight (see actionNext), so
  // the daily new-item count it picks from is current.
  _recordOpening(solved) {
    if (this.drillRecorded || !this.currentRow) return Promise.resolve(null);
    this._pendingSave = this._saveOpeningResult(solved);
    return this._pendingSave;
  }

  _saveOpeningResult(solved) { return this._saveReview(solved,true); }

  async actionUndoSlip() {
    if (!this.canUndoSlip || !this.currentRow || this.study.replay) return;
    const token = this._drillToken;
    const edit = {edit_attempt:this.study.id,version:this.currentRow.version};
    const isOp = this.currentRow.kind === "opening" || this.isOpeningMode();
    try {
      const res = isOp
        ? await this._reliablePost("/api/opening/record/undo", { ...edit, line_id: this.currentRow.id })
        : await this._reliablePost("/api/record/undo", { ...edit, exercise_id: this.currentRow.id });
      if (!res || token !== this._drillToken) return;
      if (res.training) this.state.training=res.training;
      this.study.errors = this.study.errors.filter(e=>e.type==="hint");
      this.study.version = (res.opening || res.exercise).version;
      this.study.id = this._uid();
      this._clearTimers();
      this.drillRecorded = false;
      this.drillGrade = null;
      this.openingMissed = false;
      this.canUndoSlip = false;
      this._patchExerciseFromServer(isOp ? res.opening : res.exercise, res.summary, isOp);
      this._renderBoardForNode(this.currentNode, { interactive: true });
      this.setFeedback(
        "neutral",
        "Slip undone.",
        ""
      );
      this._updateActionButtons();
    } catch (err) {
      this.showToast(`Could not undo slip: ${err.message}`, "bad");
    }
  }

  async actionMarkEasy(rating = null) {
    if (rating && (this.study?.rating === rating || rating > this._regradeCeiling())) return;
    if ((!rating && !this.canMarkEasy) || !this.drillRecorded || this.study.replay || this._easySaving || !this.currentRow || this.drillState !== "completed") return;
    const isOp = this.currentRow.kind === "opening" || this.isOpeningMode();
    const rowId = this.currentRow.id;
    const tok = this._drillToken;
    const prevEasy = Boolean(this.drillMarkedEasy);
    const nextEasy = rating ? rating===4 : !prevEasy;
    const edit = {rating, edit_attempt:this.study.id, version:this.currentRow.version};
    const prevSave = this._pendingSave;
    this.drillMarkedEasy = nextEasy;
    this._easySaving = true;
    this._updateActionButtons();
    const run = async () => {
      if (prevSave) await prevSave;
      if (tok !== this._drillToken || this.currentRow?.id !== rowId) return null;
      const res = isOp
        ? await this._reliablePost("/api/opening/record/easy", { ...edit,line_id: rowId, easy: nextEasy })
        : await this._reliablePost("/api/record/easy", { ...edit,exercise_id: rowId, easy: nextEasy });
      if (!res || tok !== this._drillToken || this.currentRow?.id !== rowId) return res;
      if (res.training) this.state.training=res.training;
      this.study.rating = res.rating;
      this.drillGrade = res.rating===1?"miss":"pass";
      this.canMarkEasy = res.rating>=3;
      this._patchExerciseFromServer(isOp ? res.opening : res.exercise, res.summary, isOp);
      const subEl = document.querySelector("#feedback-box .fb-sub");
      const statusTxt = rating ? ["","Again","Hard","Good","Easy"][rating]+" · Next in "+res.due_text : nextEasy
        ? `Marked Easy — next review in ${res.due_text}.`
        : `Reverted to Good — next review in ${res.due_text}.`;
      if (subEl) {
        subEl.textContent = statusTxt;
      } else {
        const box = document.getElementById("feedback-box");
        if (box) {
          const span = document.createElement("span");
          span.className = "fb-sub";
          span.textContent = statusTxt;
          box.appendChild(span);
        }
      }
      this._renderMemoryChange();
      return res;
    };
    this._pendingSave = run()
      .catch((err) => {
        if (tok === this._drillToken) {
          this.drillMarkedEasy = prevEasy;
        }
        this.showToast(`Could not update rating: ${err.message}`, "bad");
        return null;
      })
      .finally(() => {
        if (tok === this._drillToken) {
          this._easySaving = false;
          this._updateActionButtons();
        }
      });
    return this._pendingSave;
  }

  _recordMove1(solved) {
    if (this.drillRecorded || !this.currentRow) return Promise.resolve(null);
    this._pendingSave = this._saveMove1Result(solved);
    return this._pendingSave;
  }

  _saveMove1Result(solved) { return this._saveReview(solved,false); }

  _playMoveSound(san, node, board = this.board) {
    const isCapture = Boolean(san && san.includes("x"));
    const pan = this.sound.filePan(node?.uci, board?.flipped);
    if (node?.check_sq || (san && (san.includes("+") || san.includes("#")))) {
      this.sound.check(isCapture, pan);
    } else if (isCapture) {
      this.sound.capture(pan);
    } else {
      this.sound.move(pan);
    }
  }

  _queueOpponentReply(strongText, srsPrefix = "", noteText = "", kind = "good") {
    this.awaitingReply = true;
    const auto = this._isAutoReply();
    if (auto) {
      const sub = srsPrefix.trim();
      this.setFeedback(kind, strongText, sub, noteText);
      this._updateActionButtons();
      const delay = this.state?.settings?.opponent_delay_ms ?? 800;
      this._schedule(delay, () => this._playOpponentReply());
    } else {
      const sub = srsPrefix.trim();
      this.setFeedback(kind, strongText, sub, noteText);
      this._updateActionButtons();
    }
  }

  advanceOpponentReply() {
    if (!this.awaitingReply) return;
    this._clearTimers();
    this._playOpponentReply();
  }

  async onUserMove(uci, san) {
    if (!this.currentDetail || !this.currentNode || this.awaitingReply) return;
    if (this._savingToken === this._drillToken) return;
    this._drillTouched = true;
    if (this._calc) return this._calcMove(uci);
    if (this.study?.repair && this.drillState!=="completed") {
      const target = getMainlineChild(this.currentNode);
      if (target?.uci === uci) this._enterCompleted("good","Decision repaired.","Ungraded practice",target);
      else {
        this._renderBoardForNode(this.currentNode,{interactive:true});
        this.setFeedback("warn","Try that decision again.");
      }
      return;
    }
    if (this._checkingMove === this._drillToken) return;  // Stockfish is checking the last move

    if (this.drillState === "completed") {
      await this._handleFreePlayMove(uci, san);
      return;
    }
    if (this.drillState === "playing_opening") {
      await this._handleOpeningMove(uci, san);
      return;
    }
    if (this.drillState === "learning_opening") {
      this._handleLearnMove(uci, san);
      return;
    }
    if (this.drillState === "guessing") {
      this._handleGameMove(uci, san);
      return;
    }
    if (this.drillState !== "awaiting_first" && this.drillState !== "playing_line") return;

    const expected = getMainlineChild(this.currentNode);
    if (!expected) {
      this.board._renderPieces();
      return;
    }

    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const sideline = (this.currentNode.children || []).find((c) => c.uci === uci && !c.is_mainline);

    if (this.drillState === "awaiting_first") {
      if (uci === expected.uci) {
        this.canUndoSlip = false;
        const lineDone = this._isLineCompleteAfter(expected) || this.currentDetail.single_move;
        const defer = !lineDone &&
          !this.currentDetail.personal && this._bookRules().grade !== "first";
        const token = this._drillToken;
        const rec = defer ? null : await this._recordMove1(true);
        if (token !== this._drillToken) return;
        if (!defer && !rec && !this.drillRecorded) return;
        this.currentNode = expected;
        const dueTxt = rec ? rec.due_text : this.currentRow.due_text;

        const missed = this._gradedMiss();
        if (lineDone) {
          this.sound.complete();
          this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
          const stoppedEarly = !this.currentDetail.single_move && Boolean(getMainlineChild(this.currentNode));
          const endLabel = this.currentDetail.blunder_kind
            ? (this.currentDetail.blunder_kind === "punish" ? `That's what ${this.currentDetail.blunder_san} allowed.` : "Best move found.")
            : stoppedEarly ? "Clear advantage reached." : "Variation complete.";
          const tailNote = stoppedEarly ? this._decisiveTailNote(this.currentNode) : "";
          const baseSub = missed ? this._missNote() : `Next review in ${dueTxt}.`;
          this._enterCompleted(
            missed ? "warn" : "good",
            missed ? `${expected.move_label} — ${endLabel}` : `✓ ${expected.move_label} — ${endLabel}`,
            [tailNote, baseSub].filter(Boolean).join(" "),
            this.currentNode
          );
        } else {
          this.sound.correct();
          this.drillState = "playing_line";
          this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
          this._updateBoardFooter();
          this._queueOpponentReply(
            missed ? expected.move_label : `✓ ${expected.move_label}`,
            missed ? this._missNote() : defer ? "Continue the line." : `Next review in ${dueTxt}.`,
            "",
            missed ? "warn" : "good"
          );
        }
      } else {
        // A book sideline retries without penalty or counts as a miss (see _sidelineRetries)
        const slKind = sideline ? classifySideline(sideline) : null;
        const freeRetry = this._sidelineRetries(sideline);

        if (freeRetry) {
          this.sound.move();
          const slLabel = `${sideline.san}${sideline.nag_text || ""}`;
          this._renderBoardForNode(this.currentNode, {
            interactive: false,
            arrows: [{ from, to, kind: slKind === "good" ? "info" : "warn" }],
          });
          if (this.currentDetail.game_id) {
            this.setFeedback(
              "warn",
              `The annotator considered ${slLabel}, but it isn't the game move.`,
              "No penalty."
            );
          } else if (slKind === "good") {
            this.setFeedback(
              "warn",
              `Good book alternative (${slLabel}) — try the mainline.`,
              "No penalty."
            );
          } else {
            this.setFeedback(
              "warn",
              `Book sideline (${slLabel}) — not the mainline.`,
              "No penalty."
            );
          }
          this._updateActionButtons();
          this._schedule(650, () => {
            if (this.drillState === "awaiting_first") {
              this._renderBoardForNode(this.currentNode, { interactive: true });
            }
          });
          return;
        }

        // Lichess blunder card: if you repeat the exact blunder you played in the game, call it out
        const isRepeatedBlunder = this.currentDetail.blunder_kind === "find" && uci === this.currentDetail.blunder_uci;
        // Missed-move or Lichess blunder card: a move Stockfish rates as good as the best/game
        // move passes too (skip Stockfish when you repeated the known game blunder)
        const book = !this.currentDetail.personal;
        const policy = this._bookRules().alternative || "retry";
        const engineGraded = book ? policy !== "author" : Boolean(this.currentDetail.game_id || this.currentDetail.blunder_kind);
        let engineText = "";
        if (!isRepeatedBlunder && engineGraded && this._engineReady()) {
          const res = await this._checkCardMove(uci, san, expected);
          if (!res) return;
          if (res.available && (res.verdict === "equal" || res.verdict === "better")) {
            if (book && (policy === "retry" || policy === "retry_first")) {
              this._renderBoardForNode(this.currentNode,{interactive:true});
              this.setFeedback("neutral","Equivalent alternative · find the book move.","No penalty.");
              return;
            }
            this.study.alternate = true;
            await this._passCardMove(uci, san, expected, res);
            return;
          }
          if (res.available) engineText = this._gameEngineText(res, { yoursOnly: true });
        }

        this.sound.wrong();
        const wasUnrecorded = !this.drillRecorded;
        this._missAt("miss",uci);
        if (wasUnrecorded && !await this._recordMove1(false)) return;
        if (wasUnrecorded) this.canUndoSlip = true;

        this._renderBoardForNode(this.currentNode, {
          interactive: false,
          arrows: [{ from, to, kind: "wrong" }],
        });
        let headline = this.currentDetail.game_id
          ? `✗ ${san || uci} isn't the game move.`
          : this.currentDetail.blunder_kind
            ? (engineText ? `✗ ${san || uci} isn't strong enough here.` : `✗ ${san || uci} isn't the top move.`)
            : `✗ ${san || uci} isn't the book move.`;
        if (isRepeatedBlunder) {
          const ev = this.currentDetail.blunder_eval ? ` (${this.currentDetail.blunder_eval})` : "";
          headline = `✗ ${this.currentDetail.blunder_san || san || uci}?? — That's the blunder you played in the game${ev}.`;
          engineText = "";
        } else if (sideline) {
          const slLabel = `${sideline.san}${sideline.nag_text || ""}`;
          headline = slKind === "bad"
            ? `✗ ${slLabel} is an inferior book sideline.`
            : `✗ ${slLabel} is a book sideline — not the mainline.`;
        }
        this.setFeedback("bad", headline, [engineText, this._tryAgainNote()].filter(Boolean).join(" "));
        this._updateActionButtons();
        this._schedule(650, () => {
          if (this.drillState === "awaiting_first") {
            this._renderBoardForNode(this.currentNode, { interactive: true });
          }
        });
      }
      return;
    }

    // Continuation mistakes are scored under the current book policy.
    if (uci === expected.uci) {
      this.currentNode = expected;
      if (this._isLineCompleteAfter(this.currentNode)) {
        this.sound.complete();
        this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
        const missed = this._gradedMiss();
        const stoppedEarly = Boolean(getMainlineChild(this.currentNode));
        const endLabel = stoppedEarly ? "Clear advantage reached." : "Variation complete.";
        const tailNote = stoppedEarly ? this._decisiveTailNote(this.currentNode) : "";
        const sub = [tailNote, missed ? this._missNote() : ""].filter(Boolean).join(" ");
        this._enterCompleted(
          missed ? "warn" : "good",
          missed ? `${expected.move_label} — ${endLabel}` : `✓ ${expected.move_label} — ${endLabel}`,
          sub,
          this.currentNode
        );
      } else {
        this._playMoveSound(expected.san, expected);
        this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
        this._updateBoardFooter();
        this._queueOpponentReply(`✓ ${expected.move_label}`);
      }
    } else {
      const slKind = sideline ? classifySideline(sideline) : null;
      const policy = this._bookRules().alternative || "retry";
      const free = this._sidelineRetries(sideline);
      if (!free) {
        if (policy!=="author" && !this.currentDetail.personal && this._engineReady()) {
          const check=await this._checkCardMove(uci,san,expected);
          if (!check) return;
          if (check.available && ["equal","better"].includes(check.verdict)) {
            if (policy === "accept" || policy === "retry_first") {
              this.study.alternate=true;
              this.sound.complete();
              this.currentNode = expected;
              const missed = this._gradedMiss();
              this._enterCompleted(
                missed ? "warn" : "good",
                missed ? "Equivalent continuation." : "✓ Equivalent continuation.",
                missed ? this._missNote() : "Book move " + expected.move_label,
                expected
              );
            } else {
              this._renderBoardForNode(this.currentNode,{interactive:true});
              this.setFeedback("neutral","Equivalent alternative · find the book continuation.","No penalty.");
            }
            return;
          }
        }
        this._missAt("continuation",uci);
        if (this._bookRules().grade !== "first") this.drillHinted = true;
        if (this._bookRules().grade === "strict" && !this.drillRecorded && !await this._recordMove1(false)) return;
      }
      this.sound.wrong();
      this._renderBoardForNode(this.currentNode, {
        interactive: false,
        arrows: [{ from, to, kind: slKind === "good" ? "info" : "wrong" }],
      });
      let headline = `✗ ${san || uci} isn't the mainline continuation.`;
      if (sideline) {
        const slLabel = `${sideline.san}${sideline.nag_text || ""}`;
        headline = slKind === "good"
          ? `Good alternative (${slLabel}) — try the book's mainline continuation.`
          : `Book sideline (${slLabel}) — try the book's mainline continuation.`;
      }
      this.setFeedback(
        "warn",
        headline,
        free ? "No penalty." : this.drillHinted && !this._gradedMiss() && !this.study?.replay
          ? "Try again. This line is now Hard at best." : this._tryAgainNote()
      );
      this._schedule(650, () => {
        if (this.drillState === "playing_line") {
          this._renderBoardForNode(this.currentNode, { interactive: true });
        }
      });
    }
  }

  async _handleOpeningMove(uci, san) {
    const expected = getMainlineChild(this.currentNode);
    if (!expected) {
      this.board._renderPieces();
      return;
    }

    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);

    if (uci === expected.uci) {
      this.canUndoSlip = false;
      this.currentNode = expected;
      const moveNote = (expected.comment || "").trim();
      this._lastMoveComment = moveNote ? `${expected.move_label}: ${moveNote}` : "";
      if (!getMainlineChild(this.currentNode)) {
        await this._finishOpeningLine(from, to);
      } else {
        this._playMoveSound(expected.san, expected);
        this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
        this._updateBoardFooter();
        this._queueOpponentReply(`✓ ${expected.move_label}`, "", moveNote);
      }
      return;
    }

    if (this.currentDetail.alternatives?.[this.currentNode.fen]?.includes(uci)) {
      this._renderBoardForNode(this.currentNode,{interactive:true});
      this.setFeedback("neutral","Also in your repertoire. Try this line’s move.","No penalty.");
      return;
    }
    this._missAt("miss",uci);
    // Wrong move in opening line -> check if it's a trap the book explains
    const trap = (this.currentNode.children || []).find((c) => c.uci === uci && !c.is_mainline);
    this.sound.wrong();
    // Graded by where the slip was: the first slip away from the line's branch move gets another
    // try and makes the line Hard if the rest is clean; a slip at the branch move, or a second
    // slip, makes it Again.
    if (this._openingSlipForgiven()) {
      this.study.slips = 1;
      this.drillHinted = true;
      this._renderBoardForNode(this.currentNode, { interactive: false, arrows: [{ from, to, kind: "wrong" }] });
      this.setFeedback(
        "warn",
        trap ? `✗ Trap: ${trap.san}${trap.nag_text || ""} — not your repertoire move.` : `✗ ${san || uci} isn't your repertoire move.`,
        "One slip: try again. Hard if the rest is clean; another slip makes it Again.",
        trap ? extractTrapNote(trap) : ""
      );
      this._updateActionButtons();
      this._schedule(650, () => {
        if (this.drillState === "playing_opening") this._renderBoardForNode(this.currentNode, { interactive: true });
      });
      return;
    }
    this.openingMissed = true;
    const wasUnrecorded = !this.drillRecorded;
    if (!this.drillRecorded) {
      if (!await this._recordOpening(false)) return;
    }
    if (wasUnrecorded) this.canUndoSlip = true;

    this._renderBoardForNode(this.currentNode, {
      interactive: false,
      arrows: [{ from, to, kind: "wrong" }],
    });

    if (trap) {
      const trapLabel = `${trap.san}${trap.nag_text || ""}`;
      const trapNote = extractTrapNote(trap);
      this.setFeedback(
        "bad",
        `✗ Trap: ${trapLabel} — not your repertoire move.`,
        this._tryAgainNote(),
        trapNote
      );
    } else {
      this.setFeedback(
        "bad",
        `✗ ${san || uci} isn't your repertoire move.`,
        this._tryAgainNote()
      );
    }
    this._updateActionButtons();
    this._schedule(650, () => {
      if (this.drillState === "playing_opening") {
        this._renderBoardForNode(this.currentNode, { interactive: true });
      }
    });
  }

  async _finishOpeningLine(from = null, to = null, oppMoveLabel = null) {
    let rec = null;
    if (!this.drillRecorded) {
      rec = await this._recordOpening(!this.openingMissed);
      if (!rec) return;
    }
    this.sound.complete();
    const anim = from && to ? { from, to } : null;
    this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: anim });
    const dueTxt = rec ? rec.due_text : (this.currentRow?.due_text || "—");
    const plan = this.currentDetail?.leaf_comment || "";
    const missed = this.openingMissed || this._gradedMiss();
    const tick = missed ? "" : "✓ ";
    const head = oppMoveLabel
      ? `${tick}Opponent played ${oppMoveLabel} — Line complete.`
      : `${tick}${this.currentNode?.move_label || "Line"} — Line complete.`;
    const sub = missed ? this._missNote() : `Next review in ${dueTxt}.`;
    this._enterCompleted(missed ? "warn" : "good", head, sub, this.currentNode, plan);
  }

  async _playOpponentReply() {
    this.awaitingReply = false;
    if (this.drillState === "guessing") {
      this._gamePlayOpponent();
      return;
    }
    const isOp = this.drillState === "playing_opening";
    if ((this.drillState !== "playing_line" && !isOp) || !this.currentNode) return;
    const opp = getMainlineChild(this.currentNode);
    if (!opp) {
      if (isOp) {
        await this._finishOpeningLine();
      } else {
        const missed = this._gradedMiss();
        this._enterCompleted(
          missed ? "warn" : "good",
          missed ? "Variation complete." : "✓ Variation complete.",
          missed ? this._missNote() : "",
          this.currentNode
        );
      }
      return;
    }
    const from = opp.uci.slice(0, 2);
    const to = opp.uci.slice(2, 4);
    this.currentNode = opp;
    this._playMoveSound(opp.san, opp);

    if (!getMainlineChild(this.currentNode)) {
      if (isOp) {
        await this._finishOpeningLine(from, to, opp.move_label);
      } else {
        this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
        const missed = this._gradedMiss();
        this._enterCompleted(
          missed ? "warn" : "good",
          `Opponent played ${opp.move_label} — Variation complete.`,
          missed ? this._missNote() : "",
          this.currentNode
        );
      }
      return;
    }

    this._renderBoardForNode(this.currentNode, { interactive: true, animateFrom: { from, to } });
    this._updateBoardFooter();
    if (isOp) {
      const total = this._openingMoves(this.currentDetail);
      const relPly = Math.max(0, this.currentNode.ply - this.openingStartPly);
      const nextNum = Math.floor(relPly / 2) + 1;
      const oppNote = (opp.comment || "").trim();
      const contextNote = oppNote || this._lastMoveComment || "";
      this._lastMoveComment = "";
      this.setFeedback(
        "neutral",
        `Opponent played ${opp.move_label}.`,
        `Move ${nextNum} of ${total}.`,
        contextNote
      );
    } else {
      const nextNum = Math.floor(this.currentNode.ply / 2) + 1;
      this.setFeedback(
        "neutral",
        `Opponent played ${opp.move_label}.`,
        `Move ${nextNum} of ${this._exerciseTargetMoves(this.currentDetail)}.`
      );
    }
    this._updateActionButtons();
  }

  // A drill already graded as a miss can still be played to the end. Its messages then say it
  // counted as a miss, in amber, instead of showing a green success tick.
  // Ask Stockfish how a move on a missed-move or Lichess blunder card compares with the
  // expected move. Returns its verdict, or null if the drill moved on while it was thinking.
  async _checkCardMove(uci, san, expected) {
    const node = this.currentNode;
    const detail = this.currentDetail;
    const isBlunder = Boolean(detail?.blunder_kind);
    const token = this._drillToken;
    this._checkingMove = token;
    this._renderBoardForNode(node, {
      interactive: false,
      arrows: [{ from: uci.slice(0, 2), to: uci.slice(2, 4), kind: "info" }],
    });
    this.setFeedback(
      "neutral",
      (isBlunder || !detail.game_id)
        ? `Checking ${san || uci} with Stockfish…`
        : `${san || uci} isn't the game move. Checking with Stockfish…`,
      ""
    );
    let res;
    try {
      res = await apiPost("/api/game/grade", {
        fen: node.fen, move: uci, game_move: expected.uci,
        need_best: Boolean(isBlunder || detail.game_id),
      });
    } catch (err) {
      res = { available: false, error: err.message };
    }
    if (this._checkingMove === token) this._checkingMove = null;
    if (token !== this._drillToken || this.currentDetail !== detail ||
        this.currentNode?.nid !== node?.nid || !["awaiting_first","playing_line"].includes(this.drillState)) return null;
    if (!res.available && !this._engineWarned) {
      this._engineWarned = true;
      const fallback = "Only the reference move counts for now.";
      this.showToast(`${res.error || "The engine isn't available"}. ${fallback}`, "bad", 6000);
    }
    return res;
  }

  // A move as good as the expected move (or better) solves the card; the mainline move is shown
  async _passCardMove(uci, san, expected, res) {
    this.canUndoSlip = false;
    const token = this._drillToken;
    const rec = await this._recordMove1(true);
    if (token !== this._drillToken) return;
    const dueTxt = rec ? rec.due_text : this.currentRow.due_text;
    const missed = this._gradedMiss();
    this.sound.complete();
    this.currentNode = expected;
    const isBlunder = Boolean(this.currentDetail?.blunder_kind);
    if (!isBlunder && !this.currentDetail.game_id) {
      this._enterCompleted(
        missed ? "warn" : "good",
        `${missed ? "" : "✓ "}Equivalent alternative · ${san || uci}`,
        missed ? this._missNote() : `Book move ${expected.move_label} · Next review in ${dueTxt}.`,
        expected
      );
      return;
    }
    const better = res.verdict === "better";
    const refLabel = isBlunder ? (better ? "the main line" : "the top move") : "the game move";
    const tick = missed ? "" : "✓ ";
    const endDot = /[!?]$/.test(expected.move_label) ? "" : ".";
    const strong = better
      ? (isBlunder
          ? `${tick}${san || uci}: Stockfish prefers it to ${expected.move_label}${endDot}`
          : `${tick}${san || uci}: Stockfish prefers it to the game move, ${expected.move_label}${endDot}`)
      : `${tick}${san || uci} is as good as ${refLabel}, ${expected.move_label}${endDot}`;
    this._enterCompleted(
      missed ? "warn" : "good",
      strong,
      `${this._gameEngineText(res, { refLabel })} ${missed ? this._missNote() : `Next review in ${dueTxt}.`}`,
      this.currentNode
    );
  }

  // A first slip that isn't at the line's branch move (the decision this line is about) and
  // comes before anything was recorded; never in ungraded practice, which records nothing anyway
  _openingSlipForgiven() {
    const d = this.currentDetail;
    if (!d || !this.study || this.study.replay || this.drillRecorded || this.openingMissed || this.study.slips) return false;
    const branch = d.branch_ply || 0;
    const ply = this.currentNode?.ply ?? 0;
    const atBranch = ply >= branch && ply - branch < 2;
    return !atBranch;
  }

  _gradedMiss() {
    return this.drillGrade === "miss";
  }

  _missNote() {
    return `Counted as Again: back in ${this.currentRow?.due_text || "a few minutes"}.`;
  }

  // After a wrong move with the position still open: what it did to the card, and what to do now
  _tryAgainNote() {
    return `${this._gradedMiss() ? `${this._missNote()} ` : ""}Try again, or show the answer.`;
  }

  // Once a drill is finished the explorer opens below, so a long chapter note collapses to two
  // lines (click it to expand) to leave the explorer and queue room.
  _setCoachComplete(done) {
    document.querySelector(".coach-card")?.classList.toggle("is-complete", done);
    const pre = document.getElementById("pre-prompt");
    pre.classList.remove("expanded");
    pre.title = done ? "Click to show the whole note" : "";
  }

  _enterCompleted(kind, strongText, subText, selectNode, noteText = "") {
    if (this.currentDetail?.kind === "exercise" && !this.drillRecorded) {
      const token = this._drillToken;
      this._recordMove1(true).then(res=>{
        if (res && token===this._drillToken) {
          const dueInfo = (this.drillHinted ? "Hard · " : "") + "Next review in " + res.due_text;
          this._enterCompleted(kind, strongText, subText ? `${subText} · ${dueInfo}` : dueInfo, selectNode, noteText);
        }
      });
      return;
    }
    if (this.study?.replay && !this.isGamesMode()) subText = "Ungraded practice · schedule unchanged.";
    // The note panel shows the selected move's comment; don't repeat it in the feedback
    if (noteText && selectNode && noteText.trim() === (selectNode.comment || "").trim()) noteText = "";
    this._setCoachComplete(true);
    const intro = this.currentDetail?.kind === "opening" ? this.currentDetail.intro_comment : "";
    if (intro) {
      const pre = document.getElementById("pre-prompt");
      pre.textContent = intro;
      pre.classList.remove("hidden");
    }
    this._clearTimers();
    this.awaitingReply = false;
    this.canUndoSlip = false;
    this.canMarkEasy = !this.isGamesMode() && this.drillGrade === "pass" && !this.drillHinted && !this.openingMissed;
    this.freePlayStack = [];
    this.drillState = "completed";
    this.setFeedback(kind, strongText, subText, noteText);
    this._renderMemoryChange();
    this.renderVariationTree();
    document.getElementById("btn-open-game")?.classList.toggle(
      "hidden",
      !(this.currentDetail?.game_id && !this.isGamesMode())
    );
    const showLichessGame = Boolean(this.currentDetail?.lichess_url && !this.isGamesMode());
    document.getElementById("btn-open-lichess-game")?.classList.toggle("hidden", !showLichessGame);
    document.getElementById("btn-open-lichess")?.classList.toggle("hidden", showLichessGame);
    this._syncExplorerButton();
    document.getElementById("variation-card").classList.remove("hidden");
    this._varCollapsedState = false;
    this._applyVarCollapsed();
    this.selectVariationNode(selectNode || this.currentDetail.tree, false);
    this._updateBoardFooter();
    this._updateActionButtons();
  }

  // ------------------------------------------------------------- actions
  actionHint() {
    if (this._calc || this._savingToken === this._drillToken || this.awaitingReply) return;
    if (this.drillState !== "awaiting_first" && this.drillState !== "playing_line" && this.drillState !== "playing_opening") return;
    this._drillTouched = true;
    const expected = getMainlineChild(this.currentNode);
    if (!expected) return;
    this.study.hints++;
    this._missAt("hint");
    if (this.drillState !== "playing_line" || this._bookRules().grade !== "first") this.drillHinted = true;
    const fromSq = expected.uci.slice(0, 2);
    this._clearTimers();
    this._renderBoardForNode(this.currentNode, { interactive: true });
    this.board.setHint(fromSq);
    let sub;
    if (this.drillState === "playing_opening") {
      sub = (this.drillRecorded || this.openingMissed)
        ? "Already graded Again."
        : "Graded Hard with a hint.";
    } else if (this.drillState === "awaiting_first") {
      sub = this.drillRecorded
        ? "Already graded Again."
        : "Graded Hard with a hint.";
    } else {
      sub = this.drillHinted ? "Assisted line · Hard." : "First move already graded.";
    }
    if (this.isOpeningMode() && this.study.hints>=2) sub = "Two hints · Again.";
    this.setFeedback("neutral", `Hint: move the piece on ${fromSq}.`, sub);
  }

  actionRestart() {
    this._drillTouched = true;
    if (!this.currentDetail || this.drillState === "loading" || this._savingToken === this._drillToken) return;
    this._calc = null;
    if (this.study) {
      this.study.repair = false;
      if (this.drillRecorded) this.study.replay = true;
    }
    const assisted = this.drillHinted;
    this.startFreshDrill();
    if (assisted && !this.isGamesMode()) this.drillHinted = true;
    this._updateActionButtons();
  }

  async actionShowAnswer() {
    const token = this._drillToken;
    // Right after a move its result may still be saving: show the answer once that's done
    if (this._savingToken === token) await this._pendingSave;
    if (token !== this._drillToken || this._savingToken === token || this._checkingMove === token) return;
    this._calc = null;
    if (!this.currentDetail || this.drillState === "completed" || this.drillState === "loading" || this._isLearning()) return;
    this._drillTouched = true;
    if (this.currentDetail.kind === "game") {
      if (this.drillState === "guessing") this.gameReveal();
      return;
    }
    this.canUndoSlip = false;
    const isOp = this.currentDetail.kind === "opening" || this.isOpeningMode();
    let note = "";
    if (!this.drillRecorded) {
      this._missAt("reveal");
      const hybrid = !isOp && this.drillState==="playing_line" && this._bookRules().grade!=="strict";
      if (hybrid) this.drillHinted = true;
      if (!(isOp ? await this._recordOpening(false) : await this._recordMove1(hybrid))) return;
      const mins = this.state?.settings?.fsrs_relearn_minutes ?? 10;
      note = hybrid ? "Assisted continuation · Hard." : `Back in ${mins} min.`;
    }
    const anchor = this.currentNode || this.currentDetail.tree;
    const answer = getMainlineChild(anchor) || anchor;
    const plan = isOp ? this.currentDetail.leaf_comment || "" : "";
    if (this._varCollapsed()) {
      this._varPeek = true;
      this._applyVarCollapsed();
    }
    const isBlunder = Boolean(this.currentDetail.blunder_kind);
    const isMissedGame = Boolean(this.currentDetail.game_id);
    const moveKind = isOp ? "Repertoire move"
      : isBlunder ? "Best move"
        : isMissedGame ? "Game move"
          : "Book move";
    const lineKind = isOp ? "Repertoire line revealed."
      : isBlunder ? "Best line revealed."
        : isMissedGame ? "Game move revealed."
          : "Book solution revealed.";
    this._enterCompleted(
      "neutral",
      answer !== anchor ? `${moveKind}: ${answer.move_label}` : lineKind,
      [note, plan].filter(Boolean).join(" "),
      answer
    );
  }

  _neighbour(step) {
    if (!this.currentRow) return null;
    const list = this._visualQueueList();
    const idx = list.findIndex((e) => e.id === this.currentRow.id);
    if (idx < 0) return null;
    const nxt = idx + step;
    return nxt >= 0 && nxt < list.length ? list[nxt] : null;
  }

  async actionNext() {
    if (!this.currentRow) return;
    const token = this._drillToken;
    await this._pendingSave;
    if (token !== this._drillToken) return;
    const order = document.getElementById("filter-order").value;
    let nxt;
    if (this._searchTerms().length) {
      nxt = this._searchNextRow();
    } else if (this.isGamesMode()) {
      nxt = this._neighbour(1);
    } else if (order === "review") {
      const curRow = this.currentRow;
      const curId = curRow.id;
      this.filtered = this._computeFilteredQueue();
      this.renderQueueTable();
      if (this._usesDailyQueue()) {
        this._endDueRun();
        this._loadPickOrPanel(this._pickReviewItem(curRow));
        return;
      }
      nxt = this.filtered.some(e => e.id === curId) ? this._neighbour(1) : this.filtered[0];
    } else {
      nxt = this._neighbour(1);
    }
    if (nxt) this.loadExercise(nxt);
  }
});
