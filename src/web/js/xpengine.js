/**
 * Firzan: the live engine, on the Explorer and Games pages.
 *
 * While its switch is on, Stockfish (on the PC, see engine.LiveEngine) thinks about the position on
 * the board: the evaluation bar, its top lines (1–3), their evaluations in the Explorer's Engine column,
 * and an arrow for the best one. The page asks how far it got a few times a second. Leaving the page or
 * hiding the window stops it, and the server closes it by itself when nobody asks any more.
 */

const XP_ENGINE_FIRST_POLL_MS = 80;
const XP_ENGINE_POLL_MS = 250;
const XP_ENGINE_DEBOUNCE_MS = 90;
const XP_ENGINE_RAPID_MS = 200; // debounce only when stepping faster than this

/* The panel's elements are `${id}-engine`, `-engine-on`, `-engine-info`, `-engine-lines` and `-evalbar`.
 * The page says, in `host`:
 *   fen()         the position on the board while the page is showing, or null
 *   ply()         how many half-moves into its game that is
 *   flipped()     whether the board is seen from Black's side
 *   play(moves)   play a line's moves on the board; `playable()`: whether it can now
 *   changed(evals) the engine said something: {uci: evaluation} of its lines' first moves
 *   saved()       optional: the evaluation kept from before, shown while the engine is off or starting */
class EnginePanel {
  // The Explorer table's Engine column, there while the engine is on
  static column(host, on, evals) {
    host.classList.toggle("shows-engine", on);
    for (const el of host.querySelectorAll("td.xp-ev")) {
      const ev = on && evals.get(el.dataset.ev);
      el.textContent = ev || "·";
      el.classList.toggle("is-muted", !ev);
      el.title = ev || !evals.size ? "" : "Not one of Stockfish's top moves here";
    }
  }

  constructor(app, id, host) {
    Object.assign(this, {
      app, id, host,
      on: false, fen: null, found: null, timer: 0, startTimer: 0, lastSync: 0, asked: 0, // `fen`: what the engine was last asked about
      client: Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join(""),
    });
    this.el("engine-on").addEventListener("change", (e) => this.toggle(e.target.checked));
    this.el("engine").addEventListener("click", (e) => {
      const move = e.target.closest("[data-pv]");
      if (move) {
        const [line, last] = move.dataset.pv.split(" ").map(Number);
        host.play(this.lines()[line].pv.slice(0, last + 1));
      } else if (e.target.closest("[data-engine-settings]")) app.openSettings("engine");
      else if (e.target.closest("[data-engine-take]")) this.ask(true);
    });
    document.addEventListener("visibilitychange", () => this.sync());
    window.addEventListener("pagehide", () => this.stop());
  }

  el(name) {
    return document.getElementById(`${this.id}-${name}`);
  }

  toggle(on) {
    this.on = on;
    this.el("engine-on").checked = on;
    this.el("engine").parentElement.classList.toggle("has-engine", on);
    this.host.toggled?.(on);
    this.sync();
    this.render();
  }

  // Follow the board: called whenever the position, the page or the window's visibility may have changed
  sync() {
    const fen = this.on && !document.hidden ? this.host.fen() : null;
    if (fen === this.fen) return;
    clearTimeout(this.startTimer);
    if (!fen) {
      this.stop();
      return;
    }
    const hadFen = Boolean(this.fen);
    const now = performance.now();
    const rapid = hadFen && now - this.lastSync < XP_ENGINE_RAPID_MS;
    this.lastSync = now;
    this.fen = fen;
    this.found = null;
    if (rapid) {
      // Short debounce only when scrubbing rapidly; render immediately so stale lines never linger
      clearTimeout(this.timer);
      this.asked++;
      this.render();
      this.startTimer = setTimeout(() => this.ask(true), XP_ENGINE_DEBOUNCE_MS);
    } else {
      this.ask(true);
    }
  }

  stop() {
    clearTimeout(this.startTimer);
    if (!this.fen) return;
    this.fen = null;
    this.found = null;
    this.asked++;
    clearTimeout(this.timer);
    apiPost("/api/engine/live/stop", { client: this.client }, true).catch(() => {});
  }

  async ask(start = false) {
    const asked = ++this.asked;
    clearTimeout(this.timer);
    clearTimeout(this.startTimer);
    let found;
    try {
      found = await apiPost("/api/engine/live", { client: this.client, fen: this.fen, start });
    } catch (err) {
      found = { available: false, error: err.message };
    }
    if (asked !== this.asked) return;
    if (found.stopped) { // nobody asked for a while (the computer slept): carry on
      this.ask(true);
      return;
    }
    this.found = found;
    this.render();
    if (found.available && !found.done && !found.elsewhere) {
      const wait = start && !found.lines?.length ? XP_ENGINE_FIRST_POLL_MS : XP_ENGINE_POLL_MS;
      this.timer = setTimeout(() => this.ask(), wait);
    }
  }

  // What was kept from before, until the engine has something for this position
  kept() {
    return this.on && (this.found?.lines?.length || this.found?.over) ? null : this.host.saved?.() || null;
  }

  lines() {
    const kept = this.kept();
    return kept ? (kept.pv?.length ? [kept] : []) : (this.on && this.found?.lines) || [];
  }

  // The best move, over the page's other arrows
  arrow() {
    if (!this.on || !this.fen || this.fen !== this.host.fen()) return [];
    const best = this.lines()[0]?.pv[0];
    return best ? [{ from: best.uci.slice(0, 2), to: best.uci.slice(2, 4), color: "var(--good)", width: 7, opacity: 0.95 }] : [];
  }

  // Only what the engine says changes here, so the rest of the page isn't drawn again with every answer
  render() {
    const { on, found, host } = this;
    const kept = this.kept();
    const lines = this.lines();
    const now = kept || (on && found?.over ? found : lines[0]);
    const ply = host.ply();
    const playable = host.playable();

    const note = !on || !found ? "" : !found.available ? escapeHtml(`${found.error}.`)
      : found.elsewhere ? "In use in another window or on another device."
        : found.over ? "The game is over here"
          : found.lines.length ? `${escapeHtml(found.name)} · depth ${found.depth}${found.done ? " · finished" : found.target ? ` of ${found.target}` : ""}` : `${escapeHtml(found.name)} is starting…`;
    const action = !on || !found ? "" : !found.available && !SCID_REMOTE ? `<button type="button" class="xp-link" data-engine-settings>Engine settings</button>`
      : found.elsewhere ? `<button type="button" class="xp-link" data-engine-take>Use it here</button>` : "";
    const from = kept && !note ? (kept.over ? "The game is over here" : kept.depth ? `Saved · depth ${kept.depth}` : "Saved") : note;
    this.el("engine-info").innerHTML =
      `${now ? `<b class="xp-engine-eval">${evalText(now)}</b>` : ""}<span>${from}</span>${action}`;
    this.el("engine-lines").innerHTML = lines.map((line, i) => `<div class="xp-pv"><b>${evalText(line)}</b>${
      line.pv.map((m, j) => {
        const p = ply + j;
        const no = p % 2 && j ? "" : `<span class="xp-no">${xpMoveNo(p)}</span>`;
        return `<span>${no}${playable ? `<button type="button" data-pv="${i} ${j}">${escapeHtml(m.san)}</button>`
          : `<span class="xp-pv-move">${escapeHtml(m.san)}</span>`}</span>`;
      }).join("")}</div>`).join("");

    const bar = this.el("evalbar");
    bar.classList.toggle("hidden", !on && !kept);
    bar.classList.toggle("is-flipped", host.flipped());
    // Until the first answer about a new position, the bar stays where it was
    if (now) {
      const white = 50 + 50 * evalWinningChances(now);
      bar.firstElementChild.style.height = `${white}%`;
      setHud(bar, { title: "Evaluation", badge: evalText(now), rows: [], note: `White's winning chances from here: ${Math.round(white)}%, by the curve Lichess uses.` });
    }
    host.changed(new Map(lines.map((line) => [line.pv[0]?.uci, evalText(line)])));
  }
}

mixinMethods(FirzanApp, class ExplorerEngineMethods {
  _initExplorerEngine() {
    const xp = this.xp;
    this.xpEngine = new EnginePanel(this, "xp", {
      fen: () => (this.activePage !== "explorer" || !xp.data ? null : xp.game ? xp.game.data.fens[xp.game.at] : xp.data.fen),
      ply: () => (xp.game ? xp.game.at : this._xpBase() + xp.at),
      flipped: () => xp.side === "black",
      playable: () => !xp.game,
      play: (moves) => this._xpPlay(moves),
      changed: (evals) => {
        EnginePanel.column(document.getElementById("xp-right"), this.xpEngine?.on || false, evals);
        this._xpArrows();
      },
    });
  }
});
