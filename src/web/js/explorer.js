/**
 * Firzan: Variation & Comments Explorer, free play, copying FEN/PGN and opening positions on Lichess.
 */

// A game's moves as HTML: the main line as a two-column score, with notes and side lines breaking in
// as full-width rows. `visible(node)`: whether a move shows yet; `button(node, isMain)`: extra
// {cls, attrs, tail} for its button; `full`: whole notes, not just their start.
function moveListHtml(root, { visible = () => true, button = () => ({}), row = () => "", full = false } = {}) {
  let hasNotes = Boolean(root.comment);

  const numFor = (node, force) => {
    const p = node._parent;
    if (p.turn === "w") return `${p.fullmove}.`;
    return force ? `${p.fullmove}…` : "";
  };
  // Main-line comment rows: the whole comment on one line, cut by CSS where the row ends
  const oneLine = (text) => text.replace(/\s+/g, " ").trim();
  // Notes inside side lines wrap with the moves, so they stay short
  const firstLine = (text) => {
    const line = text.split("\n")[0].trim();
    if (line.length > 90) return `${line.slice(0, 88).trimEnd()}…`;
    return line.length < text.trim().length ? `${line} …` : line;
  };

  const moveBtn = (node, isMain, num = "") => {
    const nag = node.nag_text ? ` ${node.nag_text}` : "";
    const badge = window.resolveNagBadge(node.nags);
    const { cls = "", attrs = "", tail = "" } = button(node, isMain);
    return `<span class="mv-btn ${isMain ? "main" : "side"}${badge?.isQuality ? ` ${badge.cls}` : ""}${cls}" data-nid="${node.nid}"${attrs}>` +
      `${num ? `<span class="mv-num">${num}</span>` : ""}${escapeHtml(node.san + nag)}${tail}</span>`;
  };

  // A side line: its moves in a row, indented under the move it branches from, with its own
  // side lines indented again underneath the move they branch from
  const sideLine = (start) => {
    const note = (n) => {
      const mark = row(n) && `<span class="mv-start" data-nid="${n.nid}">${row(n)}</span>`;
      if (!n.comment) return mark;
      hasNotes = true;
      return `${mark}<span class="mv-comment" data-nid="${n.nid}" title="${escapeHtml(n.comment)}">${escapeHtml(full ? n.comment : firstLine(n.comment))}</span>`;
    };
    let html = (start.before ? `<span class="mv-comment">${escapeHtml(start.before)}</span>` : "") + moveBtn(start, false, numFor(start, true)) + note(start);
    let force = Boolean(start.comment);
    for (let cur = start; cur.children?.length;) {
      const next = cur.children[0];
      if (!visible(next)) break;
      html += moveBtn(next, false, numFor(next, force)) + note(next);
      force = Boolean(next.comment);
      const alts = cur.children.slice(1).filter(visible);
      if (alts.length) {
        html += alts.map(sideLine).join("");
        force = true;
      }
      cur = next;
    }
    return `<div class="sl-row"><div class="sl-body">${html}</div></div>`;
  };

  // The main line as a score; `rowOpen` means a White move is waiting for Black's. Each row
  // ends with a filler cell, so the move columns keep their width on a wide panel.
  const cells = [];
  let rowOpen = false;
  const FILL = `<span class="mv-fill"></span>`;
  const closeRow = (dots) => {
    if (rowOpen) cells.push(`<span class="mv-empty">${dots ? "…" : ""}</span>`, FILL);
    rowOpen = false;
  };
  for (let cur = root; ;) {
    let next = getMainlineChild(cur);
    if (next && !visible(next)) next = null;
    const alts = getSidelines(cur).filter(visible);
    if (!next) {
      closeRow(alts.length > 0);
      cells.push(...alts.map(sideLine));
      break;
    }
    if (cur.turn === "w") {
      closeRow(true);
      cells.push(`<span class="mv-gnum">${cur.fullmove}</span>`, moveBtn(next, true));
      rowOpen = true;
    } else {
      if (!rowOpen) cells.push(`<span class="mv-gnum">${cur.fullmove}</span>`, `<span class="mv-empty">…</span>`);
      cells.push(moveBtn(next, true), FILL);
      rowOpen = false;
    }
    if (next.comment || alts.length || row(next)) {
      closeRow(true);
      if (row(next)) cells.push(`<div class="mv-crow mv-start" data-nid="${next.nid}">${row(next)}</div>`);
      if (next.comment) {
        hasNotes = true;
        cells.push(`<div class="mv-crow" data-nid="${next.nid}" title="${escapeHtml(next.comment)}">` +
          `${escapeHtml(full ? next.comment : oneLine(next.comment))}</div>`);
      }
      cells.push(...alts.map(sideLine));
    }
    cur = next;
  }
  closeRow(false);

  return { html: cells.length ? `<div class="mv-grid">${cells.join("")}</div>` : "", hasNotes };
}

mixinMethods(FirzanApp, class ExplorerMethods {
  // ------------------------------------------------------------- folding the card
  // The title (or V) folds the card to its header for the current item, so the queue below gets
  // the room; the position label and step buttons stay. Every new solve/reveal resets to expanded
  // so you always see the full solution for the next exercise.
  _varCollapsed() {
    if (this.drillState === "guessing") return !!this._gameVarCollapsed;
    return !!this._varCollapsedState;
  }

  _applyVarCollapsed() {
    const collapsed = this._varCollapsed();
    document.getElementById("variation-card").classList.toggle("is-collapsed", collapsed);
    const btn = document.getElementById("btn-var-toggle");
    btn.setAttribute("aria-expanded", String(!collapsed));
    btn.title = collapsed ? "Show the moves and notes (V)" : "Hide the moves and notes (V)";
  }

  toggleVariationCard() {
    if (!this.state) return;
    if (this.drillState === "guessing") {
      this._gameVarCollapsed = !this._gameVarCollapsed;
      this._applyVarCollapsed();
      if (!this._gameVarCollapsed && !this._varTreeFollow) {
        document.querySelector("#var-tree .mv-btn.active")?.scrollIntoView({ block: "nearest" });
      }
      return;
    }
    this._varCollapsedState = !this._varCollapsedState;
    this._applyVarCollapsed();
    // The list was hidden while folded: bring the selected move back into view
    if (!this._varCollapsedState && !this._varTreeFollow) {
      document.querySelector("#var-tree .mv-btn.active")?.scrollIntoView({ block: "nearest" });
    }
  }

  // ------------------------------------------------------------- variation explorer
  // The main line is a two-column score (White | Black). A comment or a side line breaks in as a
  // full-width row under its move, then the score carries on; every side line is shown, indented
  // under its move. Comments in the list show their first line only: the note panel above the
  // list shows the selected move's note in full.
  renderVariationTree() {
    const container = document.getElementById("var-tree");
    const root = this.currentDetail?.tree;
    this._varTreeFollow = false; // a game following its newest move turns it back on
    this._bindVarTree(container);
    if (!root) {
      container.innerHTML = "";
      this._varHasNotes = false;
      return;
    }

    // While guessing a game only the moves played so far show (see games.js)
    const visible = (n) => this._varNodeVisible(n);
    // The same check and cross as the queue's result column, coloured by the move's mark
    const MARK_GLYPHS = {
      first: ICONS.resGood,
      second: ICONS.resGood,
      better: ICONS.resBetter,
      equal: ICONS.resNear,
      decent: ICONS.resNear,
      missed: ICONS.resBad,
    };
    const MARK_TITLES = {
      first: "Found on the first try",
      second: "Found on the second try",
      better: "Another move, which the engine preferred to the game move",
      equal: "Another move, as good as the game move",
      decent: "Another move, a decent alternative",
      missed: "Missed",
    };
    const { html, hasNotes } = moveListHtml(root, {
      visible,
      button: (node) => {
        const mark = this._varMark(node);
        // Games: a side-line move you guessed
        const tried = this._varTried(node);
        return {
          cls: `${mark ? ` mark-${mark}` : ""}${tried ? " is-tried" : ""}`,
          attrs: tried ? ` title="You played this; the annotator looked at it too"` : "",
          tail: mark ? `<span class="mv-mark" title="${escapeHtml(this._varMarkTitle(node) || MARK_TITLES[mark])}">${MARK_GLYPHS[mark]}</span>` : "",
        };
      },
    });
    this._varHasNotes = hasNotes;
    container.innerHTML = html;
  }

  // One click handler for the whole list (it is redrawn often): moves and comment rows select
  // their move
  _bindVarTree(container) {
    if (container.dataset.bound) return;
    container.dataset.bound = "1";
    container.addEventListener("click", (e) => {
      const mv = e.target.closest("[data-nid]");
      if (!mv || !container.contains(mv)) return;
      const node = this.nodeIndex.get(parseInt(mv.dataset.nid, 10));
      if (node) this.selectVariationNode(node, true);
    });
  }

  // The note panel: the selected move's comment in full (null: a free-play position)
  _renderVarNote(node) {
    const panel = document.getElementById("var-note");
    const label = document.getElementById("var-note-label");
    const text = document.getElementById("var-note-text");
    panel.classList.toggle("hidden", !this._varHasNotes);
    const isRoot = node && node === this.currentDetail?.tree;
    label.textContent = !node ? "Free play" : isRoot ? "Start position" : node.move_label;
    const note = (node?.comment || "").trim();
    panel.classList.toggle("is-empty", !note);
    text.textContent = note || (node ? "No note on this move." : "Your own moves have no notes.");
    const treeEl = document.getElementById("var-tree");
    if (treeEl) {
      treeEl.querySelectorAll(".mv-crow.is-active-note").forEach((el) => el.classList.remove("is-active-note"));
      if (node && this._varHasNotes && note) {
        treeEl.querySelectorAll(`.mv-crow[data-nid="${node.nid}"]:not(.mv-start)`).forEach((el) => el.classList.add("is-active-note"));
      }
    }
  }

  _activePosition() {
    if (this.freePlayStack.length > 0) {
      return this.freePlayStack[this.freePlayStack.length - 1];
    }
    return this.currentNode;
  }

  _updateFreePlayIndicator() {
    const posLbl = document.getElementById("var-pos-label");
    const retBtn = document.getElementById("btn-var-return");
    if (this.freePlayStack.length > 0) {
      const top = this.freePlayStack[this.freePlayStack.length - 1];
      const suffix = top.is_checkmate ? " · Checkmate" : top.is_stalemate ? " · Stalemate" : "";
      posLbl.textContent = `Free play: ${top.move_label}${suffix}`;
      posLbl.classList.add("free-play");
      this._renderVarNote(null);
      retBtn?.classList.remove("hidden");
    } else {
      posLbl.classList.remove("free-play");
      retBtn?.classList.add("hidden");
      if (!this.currentNode || !this.currentDetail || this.currentNode.nid === this.currentDetail.tree.nid) {
        posLbl.textContent = "Start position";
      } else {
        posLbl.textContent = `${this.currentNode.move_label}${this.currentNode.is_mainline ? "" : " (sideline)"}`;
      }
    }
  }

  async _handleFreePlayMove(uci, _san) {
    const active = this._activePosition();
    if (!active || !this.currentDetail) return;

    // If on a book node and the user plays an existing book child (mainline or sideline), jump into the book tree!
    if (this.freePlayStack.length === 0 && this.currentNode) {
      const bookMatch = (this.currentNode.children || []).find((c) => c.uci === uci);
      if (bookMatch) {
        this.selectVariationNode(bookMatch, true);
        return;
      }
    }

    try {
      const step = await apiPost("/api/board/step", { fen: active.fen, uci });
      this.freePlayStack.push(step);
      this._playMoveSound(step.san, step);
      this.board.show({
        fen: step.fen,
        flipped: null,
        interactive: Object.keys(step.legal || {}).length > 0,
        legal: step.legal || {},
        lastMove: step.uci,
        checkSq: step.check_sq,
        hintSq: null,
        arrows: [],
        nagBadge: null,
        animateFrom: { from: uci.slice(0, 2), to: uci.slice(2, 4) },
        clearDrawings: false,
      });
      this._updateFreePlayIndicator();
    } catch (err) {
      this.board._renderPieces();
      this.showToast(`Free-play move error: ${err.message}`, "bad");
    }
  }

  exitFreePlay() {
    if (!this.currentNode) return;
    this.freePlayStack = [];
    this.selectVariationNode(this.currentNode, false);
  }

  // Show `node` as the selection in the explorer: highlight it and put its note in the note panel.
  // scroll: true brings the move into view; "end" follows the newest move of a game (see below);
  // false leaves the list where it is.
  _highlightVarNode(node, scroll = true) {
    this._renderVarNote(node);
    this._evalGraphFollow();
    const treeEl = document.getElementById("var-tree");
    treeEl.querySelectorAll(".mv-btn.active").forEach((el) => el.classList.remove("active"));
    const activeEl = node ? treeEl.querySelector(`.mv-btn[data-nid="${node.nid}"]`) : null;
    if (activeEl) activeEl.classList.add("active");
    if (scroll === "end") {
      this._followVarTreeEnd(true);
    } else if (scroll) {
      this._followVarTreeEnd(false);
      if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
    }
  }

  // While a game follows its newest move, the move list stays scrolled to the end: the move with
  // its notes and side lines. It scrolls again whenever the list changes size, since the feedback
  // above it often grows a moment after the move (the engine's line, a note). If that move's notes
  // are taller than the list, the move itself stays at the top. Scrolling up stops the following
  // until the next move.
  _followVarTreeEnd(on) {
    const tree = document.getElementById("var-tree");
    this._varTreeFollow = on;
    if (!this._varTreeObserver) {
      this._varTreeObserver = new ResizeObserver(() => {
        if (this._varTreeFollow) this._scrollVarTreeToEnd();
      });
      this._varTreeObserver.observe(tree);
      // Only your own scrolling stops it (a scroll event can also come from the list resizing)
      tree.addEventListener("wheel", (e) => {
        if (e.deltaY < 0) this._varTreeFollow = false;
      }, { passive: true });
      tree.addEventListener("pointerdown", () => {
        this._varTreeFollow = false;
      });
    }
    if (on) this._scrollVarTreeToEnd();
  }

  _scrollVarTreeToEnd() {
    const tree = document.getElementById("var-tree");
    let top = tree.scrollHeight - tree.clientHeight;
    const active = tree.querySelector(".mv-btn.active");
    if (active) {
      const activeTop = active.getBoundingClientRect().top - tree.getBoundingClientRect().top + tree.scrollTop;
      top = Math.min(top, activeTop - 4);
    }
    tree.scrollTop = Math.max(0, top);
  }

  selectVariationNode(node, playSound = false) {
    if (!node || !this.currentDetail) return;
    if (this.drillState === "guessing") {
      if (this._varNodeVisible(node)) this._gameShowNode(node, { playSound });
      return;
    }
    const prev = this.freePlayStack.length === 0 ? this.currentNode : null;
    this.freePlayStack = [];
    this.currentNode = node;

    this._highlightVarNode(node);
    this._updateFreePlayIndicator();

    const animateFrom = (prev && node._parent === prev && node.uci)
      ? { from: node.uci.slice(0, 2), to: node.uci.slice(2, 4) }
      : null;

    if (playSound && node.uci) this._playMoveSound(node.san, node);
    this._renderBoardForNode(node, { interactive: true, arrows: [], animateFrom });
  }

  varGoStart() {
    if (this.currentDetail) this.selectVariationNode(this.currentDetail.tree, false);
  }
  varStepBack() {
    if (this.freePlayStack.length > 0) {
      this.freePlayStack.pop();
      if (this.freePlayStack.length === 0) {
        this.selectVariationNode(this.currentNode, false);
      } else {
        const top = this.freePlayStack[this.freePlayStack.length - 1];
        this.board.show({
          fen: top.fen,
          flipped: null,
          interactive: Object.keys(top.legal || {}).length > 0,
          legal: top.legal || {},
          lastMove: top.uci,
          checkSq: top.check_sq,
          hintSq: null,
          arrows: [],
          nagBadge: null,
          clearDrawings: false,
        });
        this._updateFreePlayIndicator();
      }
      return;
    }
    if (this.currentNode?._parent) this.selectVariationNode(this.currentNode._parent, false);
  }
  varStepForward() {
    if (this.freePlayStack.length > 0) return;
    if (!this.currentNode) return;
    const nxt = getMainlineChild(this.currentNode) || (this.currentNode.children?.[0] || null);
    if (nxt && this._varNodeVisible(nxt)) this.selectVariationNode(nxt, true);
  }
  varGoEnd() {
    if (!this.currentNode) return;
    if (this.gameReturnToLive()) return;
    this.freePlayStack = [];
    let cur = this.currentNode;
    while (true) {
      const nxt = getMainlineChild(cur) || (cur.children?.[0] || null);
      if (!nxt || !this._varNodeVisible(nxt)) break;
      cur = nxt;
    }
    this.selectVariationNode(cur, false);
  }
  varCycleBranch(delta) {
    if (this.freePlayStack.length > 0 || !this.currentNode) return;
    const node = this.currentNode;
    const go = (n) => {
      if (!n || !this._varNodeVisible(n)) return false;
      this.selectVariationNode(n, true);
      return true;
    };
    // 1. If current node has siblings under its immediate parent, switch among them
    if (node._parent && (node._parent.children?.length || 0) > 1) {
      const sibs = node._parent.children;
      const idx = sibs.indexOf(node);
      const nxtIdx = idx + delta;
      if (nxtIdx >= 0 && nxtIdx < sibs.length && go(sibs[nxtIdx])) return;
    }
    // 2. If current node itself is a branch point (e.g. root or move before sidelines), enter mainline (up) or first sideline (down)
    if ((node.children?.length || 0) > 1) {
      if (go(delta > 0 ? node.children[1] : node.children[0])) return;
    }
    // 3. Otherwise walk up to the nearest ancestor that has a sibling in `delta` direction
    let cur = node._parent;
    while (cur && cur._parent) {
      const sibs = cur._parent.children || [];
      if (sibs.length > 1) {
        const idx = sibs.indexOf(cur);
        const nxtIdx = idx + delta;
        if (nxtIdx >= 0 && nxtIdx < sibs.length && go(sibs[nxtIdx])) return;
      }
      cur = cur._parent;
    }
  }

  // Put a text on the clipboard, and say `done` or that it didn't work
  async _copy(text, done, kind = "info") {
    let copied;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch { // there is none on another device, where the app is served over plain http
      const from = document.activeElement;
      const box = Object.assign(document.createElement("textarea"), { value: text, readOnly: true });
      box.style.cssText = "position:fixed;top:0;opacity:0";
      document.body.append(box);
      box.select();
      copied = document.execCommand("copy");
      box.remove();
      from?.focus({ preventScroll: true });
    }
    if (copied) this.showToast(done, kind, 2200);
    else this.showToast("This browser doesn't let the app copy.", "bad");
  }

  async copyCurrentFen() {
    const pos = this._activePosition();
    if (!pos) return;
    await this._copy(pos.fen, "Copied FEN.");
  }

  async copyCurrentPgn() {
    if (!this.currentDetail) return;
    await this._copy(this.currentDetail.pgn, "Copied PGN.");
  }

  // The moves of a line from some node on, as the Explorer page takes them
  _mainlineMoves(node) {
    const out = [];
    for (let n = getMainlineChild(node); n; n = getMainlineChild(n)) out.push({ uci: n.uci, san: n.san });
    return out;
  }

  // A finished drill has its own button, next to Restart
  _syncExplorerButton() {
    document.getElementById("btn-open-explorer").classList.toggle("hidden", !this.isGamesMode() && this.drillState === "completed");
  }

  // The position on the board, on the Explorer page. The rest of the line comes along once the drill
  // is over; before that it would give the answer away.
  openCurrentInExplorer() {
    const node = this.currentNode;
    if (!node) return;
    const line = [];
    for (let n = node; n?.uci; n = n._parent) line.unshift({ uci: n.uci, san: n.san });
    line.push(...this.freePlayStack.map((m) => ({ uci: m.uci, san: m.san })));
    const at = line.length;
    if (this.drillState === "completed" && !this.freePlayStack.length) line.push(...this._mainlineMoves(node));
    const side = this.isGamesMode() ? this.game?.side : this.currentDetail.side;
    this.openInExplorer(line, at, side || (this.board.flipped ? "Black" : "White"), this.currentDetail.tree.fen,
      this.isGamesMode() ? null : this.activePage);
  }

  _isStandardStartFen(fen) {
    const parts = String(fen || "").trim().split(/\s+/);
    return (
      parts.slice(0, 4).join(" ") === "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -" &&
      (parts.length < 6 || parts[5] === "1")
    );
  }

  _formatPgnMove(parentTurn, parentFullmove, san, forceNum) {
    if (parentTurn === "w") return `${parentFullmove}. ${san}`;
    if (forceNum) return `${parentFullmove}... ${san}`;
    return san;
  }

  _formatFreePlayPgn(baseNode, stack, forceFirstNum = true) {
    const tokens = [];
    let turn = baseNode.turn;
    let fullmove = baseNode.fullmove;
    for (let i = 0; i < stack.length; i++) {
      const step = stack[i];
      tokens.push(this._formatPgnMove(turn, fullmove, step.san, forceFirstNum && i === 0));
      turn = step.turn;
      fullmove = step.fullmove;
    }
    return tokens.join(" ");
  }

  _serializeTreeToPgn(root, activeNode = null, freePlayStack = [], mainlineOnly = false) {
    if (!root) return "";
    const activeNid = activeNode ? activeNode.nid : null;
    const fp = Array.isArray(freePlayStack) ? freePlayStack : [];

    const serializeSeq = (startNode, isMain) => {
      const tokens = [];
      let cur = startNode;
      let first = true;
      while (cur) {
        const children = cur.children || [];
        let primary = isMain ? getMainlineChild(cur) : (children[0] || null);
        let alts = isMain ? getSidelines(cur) : children.slice(1);
        if (!primary && alts.length > 0) {
          primary = alts[0];
          alts = alts.slice(1);
        }
        if (mainlineOnly) alts = [];

        if (!primary) {
          if (cur.nid === activeNid && fp.length > 0) {
            tokens.push(this._formatFreePlayPgn(cur, fp, first));
          }
          break;
        }

        tokens.push(this._formatPgnMove(cur.turn, cur.fullmove, primary.san, first));
        first = false;

        let emittedVar = false;
        for (const alt of alts) {
          const altHead = this._formatPgnMove(cur.turn, cur.fullmove, alt.san, true);
          const altTail = serializeSeq(alt, false);
          tokens.push(`(${altTail ? `${altHead} ${altTail}` : altHead})`);
          emittedVar = true;
        }

        if (cur.nid === activeNid && fp.length > 0) {
          tokens.push(`(${this._formatFreePlayPgn(cur, fp, true)})`);
          emittedVar = true;
        }

        if (emittedVar) first = true;
        cur = primary;
      }
      return tokens.join(" ");
    };

    const moves = serializeSeq(root, true).trim();
    if (!moves) return "";
    if (this._isStandardStartFen(root.fen)) {
      return moves;
    }
    return `[SetUp "1"]\n[FEN "${root.fen.trim()}"]\n\n${moves}`;
  }

  _serializeActiveLineToPgn(root, activeNode = null, freePlayStack = []) {
    if (!root) return "";
    const fp = Array.isArray(freePlayStack) ? freePlayStack : [];
    const path = [];
    if (activeNode && activeNode.nid !== root.nid) {
      let cur = activeNode;
      while (cur && cur._parent) {
        path.push(cur);
        cur = cur._parent;
      }
      path.reverse();
    }
    let tail = path.length > 0 ? path[path.length - 1] : root;
    if (fp.length === 0) {
      while (true) {
        const nxt = getMainlineChild(tail) || (tail.children?.[0] || null);
        if (!nxt) break;
        path.push(nxt);
        tail = nxt;
      }
    }

    const tokens = [];
    let parent = root;
    for (let i = 0; i < path.length; i++) {
      const node = path[i];
      tokens.push(this._formatPgnMove(parent.turn, parent.fullmove, node.san, i === 0));
      parent = node;
    }
    if (fp.length > 0) {
      tokens.push(this._formatFreePlayPgn(parent, fp, tokens.length === 0));
    }
    const moves = tokens.join(" ").trim();
    if (!moves) return "";
    if (this._isStandardStartFen(root.fen)) return moves;
    return `[SetUp "1"]\n[FEN "${root.fen.trim()}"]\n\n${moves}`;
  }

  _isNodeOnMainline(root, node) {
    if (!root || !node) return false;
    if (node.nid === root.nid) return true;
    let cur = node;
    while (cur && cur.nid !== root.nid) {
      if (!cur.is_mainline) return false;
      cur = cur._parent;
    }
    return cur?.nid === root.nid;
  }

  _buildLichessUrlForDetail(detail, activeNode = null, freePlayStack = []) {
    const root = detail?.tree;
    const side = detail?.side || "White";
    const colorQ = side === "Black" ? "?color=black" : "";
    const fp = Array.isArray(freePlayStack) ? freePlayStack : [];

    if (root && ((root.children && root.children.length > 0) || fp.length > 0)) {
      const buildPgnUrl = (pgnText, hash = "") => {
        const encodedPgn = encodeURIComponent(pgnText).replace(/%20/g, "_");
        return `https://lichess.org/analysis/pgn/${encodedPgn}${colorQ}${hash}`;
      };

      const basePly = ((root.fullmove || 1) - 1) * 2 + (root.turn === "b" ? 1 : 0);
      let hash = "";
      if (activeNode && this._isNodeOnMainline(root, activeNode)) {
        const isLeaf = !activeNode.children || activeNode.children.length === 0;
        if (fp.length === 0 && activeNode.ply > 0) {
          hash = `#${basePly + activeNode.ply}`;
        } else if (fp.length > 0 && isLeaf) {
          hash = `#${basePly + activeNode.ply + fp.length}`;
        }
      }

      const fullPgn = this._serializeTreeToPgn(root, activeNode, fp, false);
      if (fullPgn) {
        const fullUrl = buildPgnUrl(fullPgn, hash);
        // Keep well below Windows ShellExecute ~2048-char URL limit
        if (fullUrl.length <= 1900) return fullUrl;
      }

      const linePgn = this._serializeActiveLineToPgn(root, activeNode, fp);
      if (linePgn) {
        const lineHash = activeNode && (activeNode.ply > 0 || fp.length > 0)
          ? `#${basePly + activeNode.ply + fp.length}`
          : "";
        const lineUrl = buildPgnUrl(linePgn, lineHash);
        if (lineUrl.length <= 1900) return lineUrl;
      }
    }

    // Fallback for zero-move positions or exceptionally long lines
    const fen = (fp.length > 0 ? fp[fp.length - 1].fen : null) || activeNode?.fen || root?.fen || detail?.fen;
    if (!fen) return null;
    const encoded = encodeURIComponent(fen.trim()).replace(/%20/g, "_").replace(/%2F/gi, "/");
    return `https://lichess.org/analysis/${encoded}${colorQ}`;
  }

  async openLichessForDetail(detail, activeNode = null, freePlayStack = []) {
    const url = this._buildLichessUrlForDetail(detail, activeNode, freePlayStack);
    if (!url) return;
    try {
      await openLichessUrl(url);
    } catch (err) {
      this.showToast(`Could not open Lichess: ${err.message}`, "bad");
    }
  }

  async openCurrentOnLichess(fenOverride = null, sideOverride = null) {
    if (!fenOverride && this.currentDetail?.tree) {
      await this.openLichessForDetail(this.currentDetail, this.currentNode, this.freePlayStack);
      return;
    }
    const fen = fenOverride || this._activePosition()?.fen;
    if (!fen) return;
    const side = sideOverride || this.currentDetail?.side || "White";
    const encoded = encodeURIComponent(fen.trim()).replace(/%20/g, "_").replace(/%2F/gi, "/");
    const colorQ = side === "Black" ? "?color=black" : "";
    const url = `https://lichess.org/analysis/${encoded}${colorQ}`;
    try {
      await openLichessUrl(url);
    } catch (err) {
      this.showToast(`Could not open Lichess: ${err.message}`, "bad");
    }
  }
});
