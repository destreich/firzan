/**
 * SCID Drills: Variation & Comments Explorer, free play, copying FEN/PGN and opening positions on Lichess.
 */

mixinMethods(ScidDrillsApp, class ExplorerMethods {
  // ------------------------------------------------------------- variation explorer
  renderVariationTree() {
    const container = document.getElementById("var-tree");
    const root = this.currentDetail?.tree;
    if (!root) {
      container.innerHTML = "";
      return;
    }

    // While guessing a game only the moves played so far show (see games.js)
    const visible = (n) => this._varNodeVisible(n);
    const MARK_GLYPHS = { first: "✓", second: "✓", missed: "✗" };
    const MARK_TITLES = { first: "Found on the first try", second: "Found on the second try", missed: "Missed" };

    const renderMoveSpan = (node, forceNum, isMain) => {
      const parent = node._parent;
      let numHtml = "";
      if (parent.turn === "w") numHtml = `<span class="mv-num">${parent.fullmove}.</span>`;
      else if (forceNum) numHtml = `<span class="mv-num">${parent.fullmove}…</span>`;
      const nag = node.nag_text ? ` ${node.nag_text}` : "";
      const badge = window.resolveNagBadge(node.nags);
      const qCls = (badge && badge.isQuality) ? ` ${badge.cls}` : "";
      const mark = this._varMark(node);
      const markCls = mark ? ` mark-${mark}` : "";
      const markHtml = mark ? `<span class="mv-mark" title="${MARK_TITLES[mark]}">${MARK_GLYPHS[mark]}</span>` : "";
      let html = `<span class="mv-btn ${isMain ? "main" : "side"}${qCls}${markCls}" data-nid="${node.nid}">${numHtml}${escapeHtml(node.san + nag)}${markHtml}</span>`;
      if (node.comment) {
        html += `<span class="mv-comment">${escapeHtml(node.comment)}</span>`;
      }
      return html;
    };

    const renderSeq = (startNode, isMain, depth) => {
      let html = "";
      let cur = startNode;
      let first = true;
      while (cur) {
        let primary = isMain ? getMainlineChild(cur) : (cur.children?.[0] || null);
        if (primary && !visible(primary)) primary = null;
        const alts = (isMain ? getSidelines(cur) : (cur.children?.slice(1) || [])).filter(visible);

        if (!primary) {
          if (alts.length) {
            for (const alt of alts) {
              const cls = isMain && depth === 0 ? "sideline-block" : "sideline-inline";
              html += `<span class="${cls}">( ${renderMoveSpan(alt, true, false)}${renderSeq(alt, false, depth + 1)} )</span>`;
            }
          }
          break;
        }

        html += renderMoveSpan(primary, first, isMain);
        first = false;

        if (alts.length) {
          for (const alt of alts) {
            const cls = isMain && depth === 0 ? "sideline-block" : "sideline-inline";
            html += `<span class="${cls}">( ${renderMoveSpan(alt, true, false)}${renderSeq(alt, false, depth + 1)} )</span>`;
          }
          first = true;
        }
        cur = primary;
      }
      return html;
    };

    container.innerHTML = renderSeq(root, true, 0);
    container.querySelectorAll(".mv-btn").forEach((el) => {
      el.addEventListener("click", () => {
        const nid = parseInt(el.dataset.nid, 10);
        const node = this.nodeIndex.get(nid);
        if (node) this.selectVariationNode(node, true);
      });
    });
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
      this.showToast(`Free-play move error: ${err.message}`, "bad");
    }
  }

  exitFreePlay() {
    if (!this.currentNode) return;
    this.freePlayStack = [];
    this.selectVariationNode(this.currentNode, false);
  }

  _highlightVarNode(node, scroll = true) {
    const treeEl = document.getElementById("var-tree");
    treeEl.querySelectorAll(".mv-btn.active").forEach((el) => el.classList.remove("active"));
    const activeEl = node ? treeEl.querySelector(`.mv-btn[data-nid="${node.nid}"]`) : null;
    if (activeEl) {
      activeEl.classList.add("active");
      if (scroll) activeEl.scrollIntoView({ block: "nearest" });
    }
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

  async copyCurrentFen() {
    const pos = this._activePosition();
    if (!pos) return;
    await navigator.clipboard.writeText(pos.fen);
    this.showToast("Copied position FEN to clipboard.", "info", 2200);
  }

  async copyCurrentPgn() {
    if (!this.currentDetail) return;
    await navigator.clipboard.writeText(this.currentDetail.pgn);
    this.showToast("Copied PGN to clipboard.", "info", 2200);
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
      await apiPost("/api/open-url", { url });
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
      await apiPost("/api/open-url", { url });
    } catch (err) {
      this.showToast(`Could not open Lichess: ${err.message}`, "bad");
    }
  }
});
