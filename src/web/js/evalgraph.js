/**
 * SCID Drills: the evaluation graph under the board after a guess-the-move game.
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
const EVAL_GRAPH_YMAX = 1.05; // Lichess's: room above a mate (about 0.95)
const EVAL_GRAPH_CP_CAP = 1000;

// White's winning chances, -1 to 1 (Lichess's winningChances: 2 / (1 + e^(-0.00368208 cp)) - 1)
function evalWinningChances(ev) {
  if (!ev) return null;
  let cp = ev.cp;
  if (ev.mate !== null && ev.mate !== undefined) cp = ev.mate > 0 ? Infinity : -Infinity;
  if (cp === null || cp === undefined) return null;
  cp = Math.max(-EVAL_GRAPH_CP_CAP, Math.min(EVAL_GRAPH_CP_CAP, cp));
  return 2 / (1 + Math.exp(-0.00368208 * cp)) - 1;
}

// "+0.4", "−1.2", "#3", "#−2", or the result once the game is over
function evalText(ev) {
  if (!ev) return "…";
  if (ev.over) return ev.over === "1/2-1/2" ? "½–½" : ev.over.replace("-", "–");
  if (ev.mate !== null && ev.mate !== undefined) return `#${ev.mate < 0 ? "−" : ""}${Math.abs(ev.mate)}`;
  const cp = ev.cp || 0;
  return `${cp > 0 ? "+" : cp < 0 ? "−" : ""}${(Math.abs(cp) / 100).toFixed(1)}`;
}

mixinMethods(ScidDrillsApp, class EvalGraphMethods {
  // Called when a game is finished
  _evalGraphStart() {
    const g = this.game;
    const d = this.currentDetail;
    if (!g || !d) return;
    this._evalGraphHide();
    const marks = new Map();
    for (const r of g.results) {
      if (r.result === "missed" || r.result === "decent") marks.set(r.ply, r.result);
    }
    this._evalGraph = {
      gameId: g.id, token: this._drillToken, evals: [], total: (d.mainline_plies || 0) + 1,
      done: false, error: "", marks, hoverPly: null,
    };
    document.getElementById("eval-graph").classList.remove("hidden");
    this._updateBoardSize();
    this._evalGraphRender();
    this._evalGraphPoll();
  }

  async _evalGraphPoll() {
    const eg = this._evalGraph;
    if (!eg) return;
    let res;
    try {
      res = await apiPost("/api/game/analysis", { game_id: eg.gameId });
    } catch (err) {
      res = { available: false, error: err.message };
    }
    if (this._evalGraph !== eg) return; // left the game meanwhile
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

  // Leaving the game (another item, a restart, another page): hide it and stop the engine
  _evalGraphHide() {
    const eg = this._evalGraph;
    if (!eg) return;
    this._evalGraph = null;
    clearTimeout(eg.timer);
    if (!eg.done && !eg.error) {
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
    const W = Math.max(120, Math.round(svg.getBoundingClientRect().width || 300));
    const H = EVAL_GRAPH_HEIGHT;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("height", String(H));
    const last = Math.max(1, eg.total - 1);
    const pad = 4;
    const x = (ply) => pad + (ply / last) * (W - 2 * pad);
    const y = (wc) => H / 2 - (wc / EVAL_GRAPH_YMAX) * (H / 2);
    const pts = [];
    eg.evals.forEach((ev, ply) => {
      const wc = evalWinningChances(ev);
      if (wc !== null) pts.push([x(ply), y(wc), ply]);
    });
    let s = `<rect class="eg-bg" x="0" y="0" width="${W}" height="${H}" rx="3"/>`;
    if (pts.length) {
      const line = pts.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(" ");
      const lastX = pts[pts.length - 1][0];
      s += `<polygon class="eg-area" points="${pts[0][0].toFixed(1)},${H} ${line} ${lastX.toFixed(1)},${H}"/>`;
      s += `<polyline class="eg-line" points="${line}"/>`;
    }
    s += `<line class="eg-zero" x1="0" x2="${W}" y1="${H / 2}" y2="${H / 2}"/>`;
    for (const [ply, kind] of eg.marks) {
      const wc = evalWinningChances(eg.evals[ply]);
      if (wc === null) continue;
      const cx = x(ply);
      const cy = Math.max(6, Math.min(H - 6, y(wc)));
      s += kind === "missed"
        ? `<circle class="eg-mark missed" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5"/>`
        : `<rect class="eg-mark decent" x="${(cx - 4).toFixed(1)}" y="${(cy - 4).toFixed(1)}" width="8" height="8" rx="1.5"/>`;
    }
    const cur = this._evalGraphCurrentPly();
    if (cur !== null) {
      s += `<line class="eg-cursor" x1="${x(cur).toFixed(1)}" x2="${x(cur).toFixed(1)}" y1="0" y2="${H}"/>`;
    }
    if (eg.hoverPly !== null && eg.hoverPly !== cur) {
      s += `<line class="eg-hover" x1="${x(eg.hoverPly).toFixed(1)}" x2="${x(eg.hoverPly).toFixed(1)}" y1="0" y2="${H}"/>`;
    }
    svg.innerHTML = s;
    svg.setAttribute("aria-label", `Evaluation graph, ${eg.evals.length} of ${eg.total} positions analysed`);

    const status = document.getElementById("eval-graph-status");
    if (eg.error) status.textContent = eg.error;
    else if (!eg.done) status.textContent = `Analysing… ${eg.evals.length}/${eg.total}`;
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
    const eg = this._evalGraph;
    const svg = document.getElementById("eval-graph-svg");
    const r = svg.getBoundingClientRect();
    const last = Math.max(1, eg.total - 1);
    const frac = (e.clientX - r.left - 4) / Math.max(1, r.width - 8);
    return Math.max(0, Math.min(last, Math.round(frac * last)));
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
  }
});
