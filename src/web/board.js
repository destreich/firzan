/**
 * SCID Drills — Interactive SVG Chess Board & Web Audio Sound Synthesizer
 *
 * Features:
 * - HiDPI cburnett SVG pieces served offline from python-chess
 * - Smooth CSS transform piece-slide animations
 * - Drag-and-drop + click-to-move with legal destination dots/rings
 * - Inline promotion chooser right on the target file
 * - Lichess-style right-click calculation circles & arrows (Shift=red, Alt=blue, Ctrl=amber)
 * - Hint pulse halo, check radial glow, last-move tint, solution/wrong arrows
 */

const FILES = "abcdefgh";
const PROMO_ORDER = ["q", "r", "b", "n"];

class SoundFX {
  constructor() {
    this.enabled = true;
    this._ctx = null;
  }

  _getCtx() {
    if (!this.enabled) return null;
    if (!this._ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      this._ctx = new AC();
    }
    if (this._ctx.state === "suspended") {
      this._ctx.resume().catch(() => {});
    }
    return this._ctx;
  }

  _tone(freq, duration, type = "triangle", gainPeak = 0.08, delay = 0, freqEnd = null) {
    const ctx = this._getCtx();
    if (!ctx) return;
    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (freqEnd) {
      osc.frequency.exponentialRampToValueAtTime(freqEnd, now + duration);
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(gainPeak, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.01);
  }

  move() {
    this._tone(210, 0.055, "triangle", 0.09, 0, 115);
  }

  capture() {
    this._tone(165, 0.085, "sawtooth", 0.065, 0, 72);
    this._tone(310, 0.045, "triangle", 0.05, 0, 140);
  }

  check() {
    this._tone(660, 0.11, "sine", 0.065, 0, 520);
  }

  correct() {
    this._tone(523.25, 0.11, "sine", 0.065, 0);
    this._tone(659.25, 0.16, "sine", 0.07, 0.075);
  }

  complete() {
    this._tone(523.25, 0.10, "sine", 0.06, 0);
    this._tone(659.25, 0.10, "sine", 0.065, 0.07);
    this._tone(783.99, 0.22, "sine", 0.075, 0.14);
  }

  wrong() {
    this._tone(185, 0.11, "sawtooth", 0.045, 0, 145);
    this._tone(155, 0.14, "sawtooth", 0.045, 0.09, 120);
  }
}

window.SoundFX = SoundFX;

function parseFenPieces(fen) {
  const map = {};
  const placement = (fen || "").split(" ")[0] || "";
  const ranks = placement.split("/");
  if (ranks.length !== 8) return map;
  for (let r = 0; r < 8; r++) {
    let f = 0;
    for (const ch of ranks[r]) {
      if (ch >= "1" && ch <= "8") {
        f += parseInt(ch, 10);
      } else {
        const sq = FILES[f] + String(8 - r);
        map[sq] = ch;
        f += 1;
      }
    }
  }
  return map;
}

class ChessBoardWidget {
  constructor(container, { onMove } = {}) {
    this.el = container;
    this.onMove = onMove || (() => {});
    this.piecesSvg = {};

    this.fen = "8/8/8/8/8/8/8/8 w - - 0 1";
    this.pieces = {};
    this.flipped = false;
    this.interactive = false;
    this.legal = {};          // { uci: san }
    this.lastMove = null;     // uci string
    this.checkSq = null;
    this.hintSq = null;
    this.arrows = [];         // [{ from, to, kind }]  kind: 'best' | 'wrong' | 'info'

    this.selectedSq = null;
    this.userCircles = new Map(); // sq -> color
    this.userArrows = new Map();  // "e2e4" -> { from, to, color }

    this._drag = null;
    this._rightDrag = null;
    this._promoEl = null;

    this._buildDom();
    this._bindEvents();
  }

  setPieceSvgs(map) {
    this.piecesSvg = map || {};
    this._renderPieces(true);
  }

  _buildDom() {
    this.el.innerHTML = "";
    this.sqLayer = document.createElement("div");
    this.sqLayer.className = "sq-layer";
    this.el.appendChild(this.sqLayer);

    this.pieceLayer = document.createElement("div");
    this.pieceLayer.className = "piece-layer";
    this.el.appendChild(this.pieceLayer);

    this.svgOverlay = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    this.svgOverlay.setAttribute("class", "svg-overlay");
    this.svgOverlay.setAttribute("viewBox", "0 0 800 800");
    this.el.appendChild(this.svgOverlay);

    this._squareEls = {};
    this._rebuildSquares();
  }

  _rebuildSquares() {
    this.sqLayer.innerHTML = "";
    this._squareEls = {};
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const fileIdx = this.flipped ? 7 - col : col;
        const rankIdx = this.flipped ? row : 7 - row;
        const sqName = FILES[fileIdx] + String(rankIdx + 1);
        const isLight = (fileIdx + rankIdx) % 2 === 1;
        const div = document.createElement("div");
        div.className = `sq ${isLight ? "light" : "dark"}`;
        div.dataset.sq = sqName;
        if (col === 0) {
          const rLbl = document.createElement("span");
          rLbl.className = "coord-rank";
          rLbl.textContent = String(rankIdx + 1);
          div.appendChild(rLbl);
        }
        if (row === 7) {
          const fLbl = document.createElement("span");
          fLbl.className = "coord-file";
          fLbl.textContent = FILES[fileIdx];
          div.appendChild(fLbl);
        }
        this.sqLayer.appendChild(div);
        this._squareEls[sqName] = div;
      }
    }
  }

  _sqToColRow(sq) {
    const fileIdx = FILES.indexOf(sq[0]);
    const rankIdx = parseInt(sq[1], 10) - 1;
    const col = this.flipped ? 7 - fileIdx : fileIdx;
    const row = this.flipped ? rankIdx : 7 - rankIdx;
    return [col, row];
  }

  _clientToSq(clientX, clientY) {
    const rect = this.el.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x >= rect.width || y >= rect.height) return null;
    const col = Math.floor((x / rect.width) * 8);
    const row = Math.floor((y / rect.height) * 8);
    const fileIdx = this.flipped ? 7 - col : col;
    const rankIdx = this.flipped ? row : 7 - row;
    return FILES[fileIdx] + String(rankIdx + 1);
  }

  show({
    fen,
    flipped = null,
    interactive = false,
    legal = {},
    lastMove = null,
    checkSq = null,
    hintSq = null,
    arrows = [],
    animateFrom = null, // optional { from, to } to smoothly slide piece into new position
    clearDrawings = true,
  }) {
    this._cancelPromotion();
    this._cancelDrag();

    const orientationChanged = flipped !== null && flipped !== this.flipped;
    if (flipped !== null) this.flipped = flipped;
    if (orientationChanged) this._rebuildSquares();

    const prevPieces = this.pieces;
    this.fen = fen;
    this.pieces = parseFenPieces(fen);
    this.interactive = interactive;
    this.legal = legal || {};
    this.lastMove = lastMove || null;
    this.checkSq = checkSq || null;
    this.hintSq = hintSq || null;
    this.arrows = arrows || [];
    this.selectedSq = null;

    if (clearDrawings) {
      this.userCircles.clear();
      this.userArrows.clear();
    }

    this._renderSquares();
    this._renderPieces(orientationChanged || !animateFrom, animateFrom, prevPieces);
    this._renderOverlay();
  }

  flip() {
    this.flipped = !this.flipped;
    this._cancelPromotion();
    this._rebuildSquares();
    this._renderSquares();
    this._renderPieces(true);
    this._renderOverlay();
  }

  setHint(sq) {
    this.hintSq = sq;
    this._renderSquares();
  }

  clearUserDrawings() {
    if (this.userCircles.size || this.userArrows.size) {
      this.userCircles.clear();
      this.userArrows.clear();
      this._renderOverlay();
    }
  }

  _legalTargetsFrom(fromSq) {
    const targets = new Set();
    for (const uci of Object.keys(this.legal)) {
      if (uci.startsWith(fromSq)) {
        targets.add(uci.slice(2, 4));
      }
    }
    return targets;
  }

  _renderSquares() {
    const lastFrom = this.lastMove ? this.lastMove.slice(0, 2) : null;
    const lastTo = this.lastMove ? this.lastMove.slice(2, 4) : null;
    const targets = this.selectedSq ? this._legalTargetsFrom(this.selectedSq) : new Set();

    for (const [sq, el] of Object.entries(this._squareEls)) {
      el.classList.toggle("last-move", sq === lastFrom || sq === lastTo);
      el.classList.toggle("selected", sq === this.selectedSq);
      el.classList.toggle("in-check", sq === this.checkSq);
      el.classList.toggle("hint-sq", sq === this.hintSq);
      const isTarget = targets.has(sq);
      const hasPiece = Boolean(this.pieces[sq]);
      el.classList.toggle("legal-quiet", isTarget && !hasPiece);
      el.classList.toggle("legal-capture", isTarget && hasPiece);
    }
  }

  _createPieceNode(sym, sq, noAnim = false) {
    const div = document.createElement("div");
    div.className = "piece-node" + (noAnim ? " no-anim" : "");
    div.dataset.sq = sq;
    div.dataset.sym = sym;
    div.innerHTML = this.piecesSvg[sym] || "";
    const [col, row] = this._sqToColRow(sq);
    div.style.transform = `translate(${col * 100}%, ${row * 100}%)`;
    return div;
  }

  _renderPieces(instant = true, animateFrom = null) {
    this.pieceLayer.innerHTML = "";
    this._pieceEls = {};

    const animTo = !instant && animateFrom ? animateFrom.to : null;
    const animFrom = !instant && animateFrom ? animateFrom.from : null;

    for (const [sq, sym] of Object.entries(this.pieces)) {
      if (sq === animTo && animFrom) {
        const node = this._createPieceNode(sym, animFrom, true);
        node.dataset.sq = sq;
        this.pieceLayer.appendChild(node);
        this._pieceEls[sq] = node;
        // Force layout, then smoothly glide to destination
        void node.offsetWidth;
        node.classList.remove("no-anim");
        const [col, row] = this._sqToColRow(sq);
        node.style.transform = `translate(${col * 100}%, ${row * 100}%)`;
      } else {
        const node = this._createPieceNode(sym, sq, true);
        this.pieceLayer.appendChild(node);
        this._pieceEls[sq] = node;
      }
    }
  }

  _renderOverlay() {
    const ns = "http://www.w3.org/2000/svg";
    this.svgOverlay.innerHTML = "";

    const sqCenter = (sq) => {
      const [col, row] = this._sqToColRow(sq);
      return [col * 100 + 50, row * 100 + 50];
    };

    // User right-click circles
    for (const [sq, color] of this.userCircles.entries()) {
      const [cx, cy] = sqCenter(sq);
      const circle = document.createElementNS(ns, "circle");
      circle.setAttribute("cx", cx);
      circle.setAttribute("cy", cy);
      circle.setAttribute("r", "43");
      circle.setAttribute("fill", "none");
      circle.setAttribute("stroke", color);
      circle.setAttribute("stroke-width", "7");
      this.svgOverlay.appendChild(circle);
    }

    const drawArrow = (from, to, color, opacity = 0.84) => {
      const [x1, y1] = sqCenter(from);
      const [x2, y2] = sqCenter(to);
      const dx = x2 - x1;
      const dy = y2 - y1;
      const dist = Math.hypot(dx, dy);
      if (dist < 1) return;
      const ux = dx / dist;
      const uy = dy / dist;
      const startX = x1 + ux * 18;
      const startY = y1 + uy * 18;
      const tipX = x2 - ux * 12;
      const tipY = y2 - uy * 12;
      const headLen = 28;
      const headW = 19;
      const baseX = tipX - ux * headLen;
      const baseY = tipY - uy * headLen;
      const px = -uy;
      const py = ux;

      const g = document.createElementNS(ns, "g");
      g.setAttribute("opacity", String(opacity));

      const line = document.createElementNS(ns, "line");
      line.setAttribute("x1", startX);
      line.setAttribute("y1", startY);
      line.setAttribute("x2", baseX);
      line.setAttribute("y2", baseY);
      line.setAttribute("stroke", color);
      line.setAttribute("stroke-width", "14");
      line.setAttribute("stroke-linecap", "round");
      g.appendChild(line);

      const poly = document.createElementNS(ns, "polygon");
      const pts = [
        `${tipX},${tipY}`,
        `${baseX + px * headW},${baseY + py * headW}`,
        `${baseX - px * headW},${baseY - py * headW}`,
      ].join(" ");
      poly.setAttribute("points", pts);
      poly.setAttribute("fill", color);
      g.appendChild(poly);

      this.svgOverlay.appendChild(g);
    };

    // User right-click arrows
    for (const arr of this.userArrows.values()) {
      drawArrow(arr.from, arr.to, arr.color, 0.78);
    }

    // System arrows (best / wrong)
    const palette = {
      best: "#22c55e",
      wrong: "#ef4444",
      info: "#3b82f6",
    };
    for (const arr of this.arrows) {
      drawArrow(arr.from, arr.to, palette[arr.kind] || palette.info, 0.86);
    }
  }

  // ------------------------------------------------------------- interactions
  _bindEvents() {
    this.el.addEventListener("contextmenu", (e) => e.preventDefault());
    this.el.addEventListener("pointerdown", (e) => this._onPointerDown(e));
    window.addEventListener("pointermove", (e) => this._onPointerMove(e));
    window.addEventListener("pointerup", (e) => this._onPointerUp(e));
  }

  _drawColorForEvent(e) {
    if (e.shiftKey) return "rgba(239, 68, 68, 0.82)";
    if (e.altKey) return "rgba(59, 130, 246, 0.82)";
    if (e.ctrlKey) return "rgba(245, 158, 11, 0.82)";
    return "rgba(34, 197, 94, 0.82)";
  }

  _onPointerDown(e) {
    if (this._promoEl) return;

    const sq = this._clientToSq(e.clientX, e.clientY);
    if (!sq) return;

    // Right-click calculation arrows & circles
    if (e.button === 2) {
      this._rightDrag = { from: sq, color: this._drawColorForEvent(e) };
      return;
    }
    if (e.button !== 0) return;

    // Left click clears calculation drawings
    this.clearUserDrawings();

    if (!this.interactive) return;

    // If a piece is already selected and user clicked a legal target square, play it!
    if (this.selectedSq && this._legalTargetsFrom(this.selectedSq).has(sq)) {
      this._commitAttempt(this.selectedSq, sq);
      return;
    }

    // Otherwise check if clicked square has legal moves
    const targets = this._legalTargetsFrom(sq);
    if (targets.size > 0) {
      this.selectedSq = sq;
      this._renderSquares();
      const pieceEl = this._pieceEls[sq];
      if (pieceEl) {
        this._drag = {
          from: sq,
          pieceEl,
          startX: e.clientX,
          startY: e.clientY,
          moved: false,
        };
      }
    } else {
      this.selectedSq = null;
      this._renderSquares();
    }
  }

  _onPointerMove(e) {
    if (!this._drag) return;
    const dx = e.clientX - this._drag.startX;
    const dy = e.clientY - this._drag.startY;
    if (!this._drag.moved && Math.hypot(dx, dy) > 4) {
      this._drag.moved = true;
      this._drag.pieceEl.classList.add("dragging");
    }
    if (this._drag.moved) {
      const rect = this.el.getBoundingClientRect();
      const sqW = rect.width / 8;
      const sqH = rect.height / 8;
      const px = e.clientX - rect.left - sqW / 2;
      const py = e.clientY - rect.top - sqH / 2;
      this._drag.pieceEl.style.transform = `translate(${px}px, ${py}px) scale(1.08)`;
    }
  }

  _onPointerUp(e) {
    if (e.button === 2 && this._rightDrag) {
      const to = this._clientToSq(e.clientX, e.clientY);
      const { from, color } = this._rightDrag;
      this._rightDrag = null;
      if (to) {
        if (to === from) {
          if (this.userCircles.get(from) === color) this.userCircles.delete(from);
          else this.userCircles.set(from, color);
        } else {
          const key = from + to;
          if (this.userArrows.has(key) && this.userArrows.get(key).color === color) {
            this.userArrows.delete(key);
          } else {
            this.userArrows.set(key, { from, to, color });
          }
        }
        this._renderOverlay();
      }
      return;
    }

    if (!this._drag) return;
    const drag = this._drag;
    this._drag = null;

    if (!drag.moved) return;

    drag.pieceEl.classList.remove("dragging");
    const dropSq = this._clientToSq(e.clientX, e.clientY);
    if (dropSq && this._legalTargetsFrom(drag.from).has(dropSq)) {
      this._commitAttempt(drag.from, dropSq);
    } else {
      // Snap piece back to origin
      const [col, row] = this._sqToColRow(drag.from);
      drag.pieceEl.style.transform = `translate(${col * 100}%, ${row * 100}%)`;
    }
  }

  _cancelDrag() {
    if (this._drag) {
      this._drag.pieceEl.classList.remove("dragging");
      this._drag = null;
    }
  }

  _commitAttempt(fromSq, toSq) {
    const base = fromSq + toSq;
    // Check if this move is a pawn promotion
    if (this.legal[base + "q"]) {
      this._openPromotionPicker(fromSq, toSq);
      return;
    }
    if (this.legal[base]) {
      this.selectedSq = null;
      this._renderSquares();
      this.onMove(base, this.legal[base]);
    }
  }

  _openPromotionPicker(fromSq, toSq) {
    this._cancelPromotion();
    const isWhite = (this.pieces[fromSq] || "P") === "P";
    const [col, row] = this._sqToColRow(toSq);
    const step = row === 0 ? 1 : -1;

    const backdrop = document.createElement("div");
    backdrop.className = "promo-backdrop";
    backdrop.addEventListener("click", () => this._cancelPromotion());

    PROMO_ORDER.forEach((p, idx) => {
      const sym = isWhite ? p.toUpperCase() : p;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "promo-choice";
      btn.style.left = `${col * 12.5}%`;
      btn.style.top = `${(row + idx * step) * 12.5}%`;
      btn.innerHTML = this.piecesSvg[sym] || p.toUpperCase();
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const uci = fromSq + toSq + p;
        this._cancelPromotion();
        this.selectedSq = null;
        this._renderSquares();
        this.onMove(uci, this.legal[uci]);
      });
      backdrop.appendChild(btn);
    });

    this.el.appendChild(backdrop);
    this._promoEl = backdrop;
  }

  _cancelPromotion() {
    if (this._promoEl) {
      this._promoEl.remove();
      this._promoEl = null;
    }
  }
}

window.ChessBoardWidget = ChessBoardWidget;
