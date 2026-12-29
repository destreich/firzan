/**
 * Firzan: the evaluation graph under the board after a guess-the-move game.
 *
 * Once a game is finished the server's engine looks at every main-line position (in the
 * background, a position at a time) and the graph fills in from the left as the evaluations
 * arrive. Like Lichess's, it plots White's winning chances (-1 to 1, from the same curve the
 * grading uses) rather than centipawns, so a pawn matters more in a level position than in a won
 * one. Your misses and decent alternatives are marked; clicking the graph goes to that move, and a
 * line follows the move on the board. Leaving the game stops the analysis.
 */

const EVAL_GRAPH_POLL_MS = 700;
const EVAL_GRAPH_HEIGHT = 84;
const EVAL_GRAPH_AXIS = 15; // px for the move numbers
const EVAL_GRAPH_YMAX = 1.05; // Lichess's: room above a mate (about 0.95)
const EVAL_GRAPH_CP_CAP = 1000;

// White's winning chances, -1 to 1 (Lichess's winningChances: 2 / (1 + e^(-k*cp)) - 1)
function evalWinningChances(ev) {
  if (!ev) return null;
  let cp = ev.cp;
  if (ev.mate !== null && ev.mate !== undefined) cp = ev.mate > 0 ? Infinity : -Infinity;
  if (cp === null || cp === undefined) return null;
  cp = Math.max(-EVAL_GRAPH_CP_CAP, Math.min(EVAL_GRAPH_CP_CAP, cp));
  return 2 / (1 + Math.exp(-WIN_PCT_K * cp)) - 1;
}

// "+0.4", "−1.2", "#3", "#−2", or the result once the game is over
function evalText(ev) {
  if (!ev) return "…";
  if (ev.over) return ev.over === "1/2-1/2" ? "½–½" : ev.over.replace("-", "–");
  if (ev.mate !== null && ev.mate !== undefined) return `#${ev.mate < 0 ? "−" : ""}${Math.abs(ev.mate)}`;
  const pawns = Math.round((ev.cp || 0) / 10) / 10;
  return `${pawns > 0 ? "+" : pawns < 0 ? "−" : ""}${Math.abs(pawns).toFixed(1)}`;
}

// Draw the graph into `svg`, as large as it is on the page: White's advantage light above the middle,
// Black's dark below it. `evals` by ply (null: not known); `marks`: ply -> "blunder", "mistake",
// "inaccuracy", or in Guess the Move "missed" (circles) and "decent" (a square); `cur`, `hover`: the
// plies with a line on them, or null. `moveNo(ply)`: the number of White's move there, else 0; with it
// the move numbers go along the bottom.
function evalGraphDraw(svg, { evals, total, marks, cur, hover, moveNo = null }) {
  const box = svg.getBoundingClientRect();
  const W = Math.max(120, Math.round(box.width || 300));
  const all = Math.max(48, Math.round(box.height || EVAL_GRAPH_HEIGHT));
  const H = moveNo ? all - EVAL_GRAPH_AXIS : all;
  svg.setAttribute("viewBox", `0 0 ${W} ${all}`);
  const last = Math.max(1, total - 1);
  const pad = 4;
  const n = (v) => v.toFixed(1);
  const x = (ply) => pad + (ply / last) * (W - 2 * pad);
  const y = (wc) => H / 2 - (wc / EVAL_GRAPH_YMAX) * (H / 2);
  const mid = H / 2;
  const pts = [];
  evals.forEach((ev, ply) => {
    const wc = evalWinningChances(ev);
    if (wc !== null) pts.push([x(ply), y(wc), ply]);
  });
  let s = `<rect class="eg-bg" x="0" y="0" width="${W}" height="${H}"/>`;
  if (moveNo) {
    // Every 5th move, or 10th, 20th... where there's less room
    let step = 5;
    while (((W - 2 * pad) / last) * 2 * step < 34) step *= 2;
    for (let ply = 0; ply <= last; ply++) {
      const no = moveNo(ply);
      if (!no || no % step) continue;
      const at = n(x(ply));
      s += `<line class="eg-tick" x1="${at}" x2="${at}" y1="0" y2="${H + 3}"/>`;
      if (x(ply) > 8 && x(ply) < W - 8) s += `<text class="eg-no" x="${at}" y="${all - 2}">${no}</text>`;
    }
  }
  if (pts.length) {
    const line = pts.map(([px, py]) => `${n(px)},${n(py)}`).join(" ");
    const id = `${svg.id}-half`;
    const area = `${n(pts[0][0])},${mid} ${line} ${n(pts[pts.length - 1][0])},${mid}`;
    s += `<clipPath id="${id}-w"><rect width="${W}" height="${mid}"/></clipPath><clipPath id="${id}-b"><rect y="${mid}" width="${W}" height="${mid}"/></clipPath>
      <polygon class="eg-area is-w" clip-path="url(#${id}-w)" points="${area}"/><polygon class="eg-area is-b" clip-path="url(#${id}-b)" points="${area}"/>
      <line class="eg-zero" x1="0" x2="${W}" y1="${mid}" y2="${mid}"/><polyline class="eg-line" points="${line}"/>`;
  } else s += `<line class="eg-zero" x1="0" x2="${W}" y1="${mid}" y2="${mid}"/>`;
  const upright = (cls, ply) => `<line class="${cls}" x1="${n(x(ply))}" x2="${n(x(ply))}" y1="0" y2="${H}"/>`;
  if (hover !== null && hover !== cur) s += upright("eg-hover", hover);
  if (cur !== null) s += upright("eg-cursor", cur);
  const place = (ply) => {
    const wc = evalWinningChances(evals[ply]);
    return wc === null ? null : [x(ply), Math.max(6, Math.min(H - 6, y(wc)))];
  };
  for (const [ply, kind] of marks) {
    const at = place(ply);
    if (!at) continue;
    s += kind === "decent"
      ? `<rect class="eg-mark decent" x="${n(at[0] - 4)}" y="${n(at[1] - 4)}" width="8" height="8" rx="1.5"/>`
      : `<circle class="eg-mark ${kind}" cx="${n(at[0])}" cy="${n(at[1])}" r="${kind === "inaccuracy" ? 3.5 : 4.5}"/>`;
  }
  svg.innerHTML = s;
}

// The ply under the pointer
function evalGraphPlyAt(svg, total, e) {
  const r = svg.getBoundingClientRect();
  const last = Math.max(1, total - 1);
  const frac = (e.clientX - r.left - 4) / Math.max(1, r.width - 8);
  return Math.max(0, Math.min(last, Math.round(frac * last)));
}

mixinMethods(FirzanApp, class EvalGraphMethods {
  // Called when a game is finished
  _evalGraphStart() {
    const g = this.game;
    const d = this.currentDetail;
    if (!g || !d || d.temporary) return;
    this._evalGraphHide();
    const marks = new Map();
    for (const r of g.results) {
      if (r.result === "missed" || r.result === "decent") marks.set(r.ply, r.result);
    }
    this._evalGraph = {
      gameId: g.id, token: this._drillToken, evals: [], total: (d.mainline_plies || 0) + 1,
      done: false, error: "", marks, hoverPly: null, gen: 0,
    };
    document.getElementById("eval-graph").classList.remove("hidden");
    this._updateBoardSize();
    this._evalGraphRender();
    this._evalGraphPoll();
  }

  async _evalGraphPoll() {
    const eg = this._evalGraph;
    if (!eg || eg.paused) return;
    const gen = eg.gen;
    let res;
    try {
      res = await apiPost("/api/game/analysis", { game_id: eg.gameId });
    } catch (err) {
      res = { available: false, error: err.message };
    }
    if (this._evalGraph !== eg || eg.paused || eg.gen !== gen) return; // left or paused meanwhile
    if (res.available === false) {
      eg.error = res.error || "The engine isn't available";
    } else {
      eg.evals = res.evals || [];
      eg.total = res.total || eg.total;
      eg.done = !!res.done;
    }
    this._evalGraphRender();
    if (!eg.done && !eg.error) {
      eg.timer = setTimeout(() => this._evalGraphPoll(), EVAL_GRAPH_POLL_MS);
    }
  }

  // Stop polling and release the server's engine when leaving the Games page (or closing the tab)
  _evalGraphPause(keepalive = false) {
    const eg = this._evalGraph;
    if (!eg || eg.paused) return;
    eg.paused = true;
    eg.gen++;
    clearTimeout(eg.timer);
    if (!eg.done && !eg.error) {
      apiPost("/api/game/analysis/stop", { game_id: eg.gameId }, keepalive).catch(() => {});
    }
  }

  _evalGraphResume() {
    const eg = this._evalGraph;
    if (!eg || !eg.paused) return;
    eg.paused = false;
    if (!eg.done && !eg.error) this._evalGraphPoll();
  }

  // Leaving the game (another item, a restart, another page): hide it and stop the engine
  _evalGraphHide() {
    const eg = this._evalGraph;
    if (!eg) return;
    this._evalGraph = null;
    clearTimeout(eg.timer);
    if (!eg.done && !eg.error && !eg.paused) {
      apiPost("/api/game/analysis/stop", { game_id: eg.gameId }).catch(() => {});
    }
    document.getElementById("eval-graph").classList.add("hidden");
    document.getElementById("eval-graph-svg").innerHTML = "";
    this._updateBoardSize();
  }

  // The move on the board moved: put the line on it (a side line's place on the main line)
  _evalGraphFollow() {
    if (this._evalGraph) this._evalGraphRender();
  }

  _evalGraphCurrentPly() {
    let n = this.currentNode;
    while (n && !n.is_mainline && n._parent) n = n._parent;
    return n ? (n.ply || 0) : null;
  }

  _evalGraphRender() {
    const eg = this._evalGraph;
    const svg = document.getElementById("eval-graph-svg");
    if (!eg || !svg) return;
    const cur = this._evalGraphCurrentPly();
    const count = eg.evals.filter(Boolean).length;
    evalGraphDraw(svg, { evals: eg.evals, total: eg.total, marks: eg.marks, cur, hover: eg.hoverPly });
    svg.setAttribute("aria-label", `Evaluation graph, ${count} of ${eg.total} positions analyzed`);

    const status = document.getElementById("eval-graph-status");
    if (eg.error) status.textContent = eg.error;
    else if (!eg.done) status.textContent = `Analysing… ${count}/${eg.total}`;
    else status.textContent = "";
    status.classList.toggle("is-error", !!eg.error);
    this._evalGraphReadout(eg.hoverPly ?? cur);
  }

  _evalGraphReadout(ply) {
    const eg = this._evalGraph;
    const out = document.getElementById("eval-graph-readout");
    if (!eg || ply === null || ply === undefined || !this.currentDetail) {
      out.textContent = "";
      return;
    }
    const node = getNodeAtPly(this.currentDetail.tree, ply);
    const name = ply === 0 || !node?.move_label ? "Start" : node.move_label;
    const mark = eg.marks.get(ply);
    out.textContent = `${name}  ${evalText(eg.evals[ply])}${mark ? ` · ${mark}` : ""}`;
  }

  _evalGraphPlyAt(e) {
    return evalGraphPlyAt(document.getElementById("eval-graph-svg"), this._evalGraph.total, e);
  }

  _bindEvalGraph() {
    const svg = document.getElementById("eval-graph-svg");
    svg.addEventListener("mousemove", (e) => {
      const eg = this._evalGraph;
      if (!eg) return;
      const ply = this._evalGraphPlyAt(e);
      if (ply === eg.hoverPly) return;
      eg.hoverPly = ply;
      this._evalGraphRender();
    });
    svg.addEventListener("mouseleave", () => {
      const eg = this._evalGraph;
      if (!eg) return;
      eg.hoverPly = null;
      this._evalGraphRender();
    });
    svg.addEventListener("click", (e) => {
      if (!this._evalGraph || !this.currentDetail) return;
      const node = getNodeAtPly(this.currentDetail.tree, this._evalGraphPlyAt(e));
      if (node) this.selectVariationNode(node, true);
    });
    // Its width follows the board's
    if (window.ResizeObserver) {
      new ResizeObserver(() => this._evalGraphRender()).observe(svg);
    }
    window.addEventListener("pagehide", () => this._evalGraphPause(true));
  }
});
