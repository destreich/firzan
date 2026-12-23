/**
 * SCID Drills: Stats page — Games (guess-the-move) view.
 */

mixinMethods(ScidDrillsApp, class StatsGamesMethods {
  // The Games view: guess-the-move practice (never part of FSRS)
  _renderGameStats(st) {
    const gm = st.games || {};
    const act = st.activity || {};
    const pct = (v) => (v === null || v === undefined ? "—" : `${Math.round(v)}%`);
    const dim = (v) => (v === null || v === undefined ? "is-dim" : "");
    const attempts = gm.attempts || 0;
    document.getElementById("stats-meta-summary").textContent =
      `${gm.games_played || 0} of ${gm.games_total || 0} games played · ${attempts} ${attempts === 1 ? "attempt" : "attempts"}`;

    const recent = gm.recent_avg;
    const earlier = gm.earlier_avg;
    let formSub = "average of the last 10";
    if (recent !== null && recent !== undefined && earlier !== null && earlier !== undefined) {
      const diff = Math.round(recent - earlier);
      formSub = `${diff > 0 ? "+" : diff < 0 ? "−" : "±"}${Math.abs(diff)} on the 10 before`;
    }
    const streak = act.current_streak || 0;
    const week = act.recent_7d_reviews || 0;
    const scoreTip = "Points per move over every attempt: the game move or one as good (or better) is 1, a decent alternative or the second try ½";
    const kpi = (title, rows, tip) => hudAttrs({ title, rows, note: tip }, tip);
    document.getElementById("stats-kpi-grid").innerHTML = `
      <div class="kpi-card" ${kpi("Score", [{ k: "Average", v: pct(gm.score_pct) }, { k: "Game move first try", v: pct(gm.match_pct) }], scoreTip)}>
        <div class="kpi-label">Score</div>
        <div class="kpi-value ${dim(gm.score_pct)}">${pct(gm.score_pct)}</div>
        <div class="kpi-sub">game move first try ${pct(gm.match_pct)}</div>
      </div>
      <div class="kpi-card" ${kpi("Recent form", [{ k: "Last 10", v: pct(recent) }, { k: "10 before", v: pct(earlier) }], "Average score of your last 10 attempts, next to the 10 before them")}>
        <div class="kpi-label">Recent form</div>
        <div class="kpi-value ${dim(recent)}">${pct(recent)}</div>
        <div class="kpi-sub">${escapeHtml(formSub)}</div>
      </div>
      <div class="kpi-card" title="Your best score in a single attempt">
        <div class="kpi-label">Best attempt</div>
        <div class="kpi-value ${dim(gm.best_pct)}">${pct(gm.best_pct)}</div>
        <div class="kpi-sub">${gm.moves_guessed || 0} moves guessed in all</div>
      </div>
      <div class="kpi-card" title="Games you've played at least once, of the games in your library">
        <div class="kpi-label">Games played</div>
        <div class="kpi-value ${gm.games_played ? "" : "is-dim"}">${gm.games_played || 0} <span class="kpi-unit">of ${gm.games_total || 0}</span></div>
        <div class="kpi-sub">${attempts} ${attempts === 1 ? "attempt" : "attempts"}</div>
      </div>
      <div class="kpi-card" title="Days in a row with a finished game">
        <div class="kpi-label">Momentum</div>
        <div class="kpi-value ${streak > 0 ? "" : "is-dim"}">${streak}d</div>
        <div class="kpi-sub">${act.today_count || 0} today · ${week} this week</div>
      </div>
    `;

    this._renderActivity(act, "games");

    // Score per attempt, oldest on the left (up to the last 40)
    const timeline = gm.timeline || [];
    document.getElementById("stats-gm-timeline-meta").textContent = timeline.length
      ? `last ${timeline.length} ${timeline.length === 1 ? "attempt" : "attempts"}`
      : "";
    const bars = timeline.map((a) => {
      const h = Math.max(1.5, a.score_pct || 0);
      const col = gameScoreColor(a.score_pct);
      const hud = encodeHud({
        title: a.game,
        badge: `${Math.round(a.score_pct)}%`,
        bar: [{ pct: a.score_pct, color: col }],
        rows: [
          { k: "Played as", v: a.side },
          { k: "Game move first try", v: `${Math.round(a.match_pct)}%` },
          { k: "Moves guessed", v: `${a.guessed}` },
        ],
        footLeft: formatTimestamp(a.ts),
      });
      const tip = `${formatTimestamp(a.ts)} · ${a.game} as ${a.side}: score ${Math.round(a.score_pct)}%, ` +
        `game move first try ${Math.round(a.match_pct)}% (${a.guessed} ${a.guessed === 1 ? "move" : "moves"})`;
      return `<div class="gm-col" title="${escapeHtml(tip)}" data-hud="${hud}"><div class="gm-bar" style="height:${h}%;background:${col}"></div></div>`;
    }).join("");
    // A fixed 0-100% scale with reference lines at 50% and 100%
    const ticks = [50, 100];
    document.getElementById("stats-gm-timeline").innerHTML = timeline.length
      ? `<div class="gm-axis" aria-hidden="true">${ticks.map((t) => `<span style="bottom:${t}%">${t}%</span>`).join("")}</div>
        <div class="gm-plot${timeline.length < 16 ? " is-sparse" : ""}">${ticks.map((t) => `<span class="gm-grid" style="bottom:${t}%"></span>`).join("")}${bars}</div>`
      : `<span class="gm-timeline-empty">Finish a game in Guess the Move to see your scores here.</span>`;

    // By phase: score per phase, with how many moves it rests on
    const phases = gm.phases || [];
    const phaseMoves = phases.reduce((acc, p) => acc + (p.moves || 0), 0);
    document.getElementById("stats-gm-phase-meta").textContent = phaseMoves ? `${phaseMoves} moves` : "";
    const LABELS = { opening: "Opening", middlegame: "Middle", endgame: "Endgame" };
    document.getElementById("stats-gm-phases").innerHTML = phases.map((p) => {
      const has = p.score_pct !== null && p.score_pct !== undefined;
      const tip = has
        ? `${LABELS[p.phase]}: score ${Math.round(p.score_pct)}%, game move first try ${Math.round(p.match_pct)}% over ${p.moves} ${p.moves === 1 ? "move" : "moves"}`
        : `${LABELS[p.phase]}: no moves guessed yet`;
      const hud = encodeHud({
        title: LABELS[p.phase],
        badge: has ? `${Math.round(p.score_pct)}%` : "No moves yet",
        rows: has ? [
          { k: "Game move first try", v: `${Math.round(p.match_pct)}%` },
          { k: "Moves guessed", v: `${p.moves} of ${phaseMoves}` },
        ] : [],
      });
      return `<div class="diff-row" title="${escapeHtml(tip)}" data-hud="${hud}">
        <span class="diff-lbl">${LABELS[p.phase]}</span>
        <div class="diff-track">${has ? `<div class="diff-bar ${p.phase}" style="width:${Math.max(2, p.score_pct)}%"></div>` : ""}</div>
        <span class="diff-val ${has ? "" : "is-dim"}">${has ? `${Math.round(p.score_pct)}%` : "·"}</span>
      </div>`;
    }).join("");

    // Tables: each game played, and the latest attempts; a row opens the game in Guess the Move
    const gameRow = (cells, r) => `<tr${r.synced ? ` data-game-id="${escapeHtml(r.game_id)}"` : ""}` +
      `${r.synced ? "" : ' title="This game is no longer in your library"'}>${cells}</tr>`;
    const byGame = gm.by_game || [];
    this._setStatsAccPill("games_played", byGame.length ? `${byGame.length}` : "");
    document.getElementById("stats-gm-games-body").innerHTML = byGame.length
      ? byGame.map((r) => gameRow(`
          <td class="col-name" title="${escapeHtml(r.game)}"><span class="src-name">${escapeHtml(r.game)}</span></td>
          <td class="col-side">${escapeHtml(r.side || "")}</td>
          <td class="num">${r.attempts}</td>
          <td class="num">${pct(r.best_pct)}</td>
          <td class="num is-muted">${pct(r.last_pct)}</td>
          <td class="num is-muted" title="${escapeHtml(formatTimestamp(r.last_played))}">${escapeHtml(formatRelativeTime(r.last_played))}</td>`, r)).join("")
      : `<tr><td colspan="6" class="is-muted">No games played yet.</td></tr>`;
    const recentRows = gm.recent || [];
    this._setStatsAccPill("games_recent", recentRows.length ? `${recentRows.length}` : "");
    document.getElementById("stats-gm-recent-meta").textContent = recentRows.length ? "Newest first" : "";
    document.getElementById("stats-gm-recent-body").innerHTML = recentRows.length
      ? recentRows.map((r) => gameRow(`
          <td class="col-name" title="${escapeHtml(r.game)}"><span class="src-name">${escapeHtml(r.game)}</span></td>
          <td class="col-side">${escapeHtml(r.side || "")}</td>
          <td class="num">${r.guessed}</td>
          <td class="num">${pct(r.score_pct)}</td>
          <td class="num is-muted">${pct(r.match_pct)}</td>
          <td class="num is-muted" title="${escapeHtml(formatTimestamp(r.ts))}">${escapeHtml(formatRelativeTime(r.ts))}</td>`, r)).join("")
      : `<tr><td colspan="6" class="is-muted">No attempts yet.</td></tr>`;
    document.querySelectorAll(".stats-table-games tr[data-game-id]").forEach((tr) => {
      tr.addEventListener("click", () => this._openGameFromStats(tr.dataset.gameId));
    });
  }

  _openGameFromStats(gameId) {
    const row = (this.state?.games || []).find((g) => g.id === gameId);
    if (!row) return;
    this._clearPausedGame();
    this.showPage("games", true);
    this.clearQueueSearch();
    this.filtered = this._computeFilteredQueue();
    if (!this.filtered.some((g) => g.id === gameId)) {
      // The filters hide it: show every game, keeping the order
      Object.assign(this.state.settings, { game_filter_db: row.mine ? row.db_label : "__all__", game_filter_era: "__all__", game_filter_status: "all" });
      this.refreshBookOptions();
      this._persistFilters();
      this.filtered = this._computeFilteredQueue();
    }
    this.renderSummary();
    this.renderQueueTable();
    this.loadExercise(row);
  }
});
