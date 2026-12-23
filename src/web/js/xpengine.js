/**
 * SCID Drills: the live engine on the Explorer page.
 *
 * While its switch is on, Stockfish (on the PC, see engine.LiveEngine) thinks about the position on
 * the board: the evaluation bar, its three best lines, their evaluations next to the moves in the
 * table, and an arrow for the best one. The page asks how far it got a few times a second. Leaving the
 * page or hiding the window stops it, and the server closes it by itself when nobody asks any more.
 */

const XP_ENGINE_POLL_MS = 350;

mixinMethods(ScidDrillsApp, class ExplorerEngineMethods {
  _initExplorerEngine() {
    // `fen`: the position the engine was last asked about; `found`: what it said about it
    this.xpEngine = {
      on: false, fen: null, found: null, timer: 0, request: 0,
      client: Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join(""),
    };
    document.getElementById("xp-engine-on").addEventListener("change", (e) => this._xpEngineSwitch(e.target.checked));
    document.getElementById("xp-engine").addEventListener("click", (e) => {
      const move = e.target.closest("[data-pv]");
      if (move) {
        const [line, last] = move.dataset.pv.split(" ").map(Number);
        this._xpPlay(this.xpEngine.found.lines[line].pv.slice(0, last + 1));
      } else if (e.target.closest("[data-engine-settings]")) this.openSettings("engine");
      else if (e.target.closest("[data-engine-take]")) this._xpEngineAsk(true);
    });
    document.addEventListener("visibilitychange", () => this._xpEngineSync());
    window.addEventListener("pagehide", () => this._xpEngineStop());
  }

  _xpEngineSwitch(on) {
    this.xpEngine.on = on;
    document.getElementById("xp-engine-on").checked = on;
    document.querySelector(".xp-left").classList.toggle("has-engine", on);
    this._xpEngineSync();
    this._xpEngineRender();
  }

  // The position on the board, if the engine should be thinking about it now
  _xpEngineFen() {
    const { data, game } = this.xp;
    if (!this.xpEngine.on || this.activePage !== "explorer" || document.hidden || !data) return null;
    return game ? game.data.fens[game.at] : data.fen;
  }

  // Follow the board: called whenever the position, the page or the window's visibility may have changed
  _xpEngineSync() {
    const engine = this.xpEngine;
    const fen = this._xpEngineFen();
    if (fen === engine.fen) return;
    if (!fen) {
      this._xpEngineStop();
      return;
    }
    engine.fen = fen;
    engine.found = null;
    this._xpEngineAsk(true);
  }

  _xpEngineStop() {
    const engine = this.xpEngine;
    if (!engine.fen) return;
    engine.fen = null;
    engine.request++;
    clearTimeout(engine.timer);
    apiPost("/api/engine/live/stop", { client: engine.client }, true).catch(() => {});
  }

  async _xpEngineAsk(start = false) {
    const engine = this.xpEngine;
    const request = ++engine.request;
    clearTimeout(engine.timer);
    let found;
    try {
      found = await apiPost("/api/engine/live", { client: engine.client, fen: engine.fen, start });
    } catch (err) {
      found = { available: false, error: err.message };
    }
    if (request !== engine.request) return;
    if (found.stopped) { // nobody asked for a while (the computer slept): carry on
      this._xpEngineAsk(true);
      return;
    }
    engine.found = found;
    this._xpEngineRender();
    if (found.available && !found.done && !found.elsewhere) {
      engine.timer = setTimeout(() => this._xpEngineAsk(), XP_ENGINE_POLL_MS);
    }
  }

  // The best move, over the arrows for what's played
  _xpEngineArrow() {
    const best = this.xpEngine.on && this.xpEngine.found?.lines?.[0]?.pv[0];
    return best ? [{ from: best.uci.slice(0, 2), to: best.uci.slice(2, 4), color: "var(--good)", width: 7, opacity: 0.95 }] : [];
  }

  // Only what the engine says changes here, so the rest of the page isn't drawn again with every answer
  _xpEngineRender() {
    const { on, found } = this.xpEngine;
    const { game } = this.xp;
    const lines = (on && found?.lines) || [];
    const now = found?.over ? found : lines[0];
    const ply = game ? game.at : this._xpBase() + this.xp.at;

    const note = !on || !found ? "" : !found.available ? escapeHtml(`${found.error}.`)
      : found.elsewhere ? "In use in another window or on another device."
        : found.over ? "The game is over here"
          : lines.length ? `${escapeHtml(found.name)} · depth ${found.depth}${found.done ? " · finished" : ""}` : `${escapeHtml(found.name)} is starting…`;
    const action = !on || !found ? "" : !found.available && !SCID_REMOTE ? `<button type="button" class="xp-link" data-engine-settings>Engine settings</button>`
      : found.elsewhere ? `<button type="button" class="xp-link" data-engine-take>Use it here</button>` : "";
    document.getElementById("xp-engine-info").innerHTML =
      `${on && now ? `<b class="xp-engine-eval">${evalText(now)}</b>` : ""}<span>${note}</span>${action}`;
    document.getElementById("xp-engine-lines").innerHTML = lines.map((line, i) => `<div class="xp-pv"><b>${evalText(line)}</b>${
      line.pv.map((m, j) => {
        const p = ply + j;
        const no = p % 2 && j ? "" : `<span class="xp-no">${xpMoveNo(p)}</span>`;
        return no + (game ? `<span class="xp-pv-move">${escapeHtml(m.san)}</span>`
          : `<button type="button" data-pv="${i} ${j}">${escapeHtml(m.san)}</button>`);
      }).join("")}</div>`).join("");

    const bar = document.getElementById("xp-evalbar");
    bar.classList.toggle("hidden", !on);
    bar.classList.toggle("is-flipped", this.xp.side === "black");
    // Until the first answer about a new position, the bar stays where it was
    if (on && now) {
      const white = 50 + 50 * evalWinningChances(now);
      bar.firstElementChild.style.height = `${white}%`;
      setHud(bar, { title: "Evaluation", badge: evalText(now), rows: [], note: `White's winning chances from here: ${Math.round(white)}%, by the curve Lichess uses.` });
    }

    const evals = new Map(lines.map((line) => [line.pv[0]?.uci, evalText(line)]));
    for (const el of document.querySelectorAll("#xp-right .xp-ev")) el.textContent = evals.get(el.dataset.ev) || "";
    this._xpArrows();
  }
});
