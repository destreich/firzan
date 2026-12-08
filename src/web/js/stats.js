/**
 * SCID Drills: Stats page: forecast, activity, maturity, difficulty, per-book/chapter breakdowns.
 */

// Heatmap colour: a fixed, continuous scale. Each stop is a review count and a theme colour
// (--hm-s1 to --hm-s5 in style.css); a day between two stops gets a mix of them, measured on a log
// scale so each doubling moves the colour about the same amount. From 250 a day it is the top colour.
// A busy day of 50-60 reviews sits a little past the middle stop, leaving room above it.
const HEATMAP_STOPS = [[1, "--hm-s1"], [15, "--hm-s2"], [40, "--hm-s3"], [100, "--hm-s4"], [250, "--hm-s5"]];
const HEATMAP_LEGEND_COUNTS = [1, 15, 40, 70, 100, 250];

function heatmapColor(count) {
  if (!(count > 0)) return "";
  const last = HEATMAP_STOPS[HEATMAP_STOPS.length - 1];
  if (count >= last[0]) return `var(${last[1]})`;
  let i = 0;
  while (count >= HEATMAP_STOPS[i + 1][0]) i++;
  const [lo, loVar] = HEATMAP_STOPS[i];
  const [hi, hiVar] = HEATMAP_STOPS[i + 1];
  const f = (Math.log(count) - Math.log(lo)) / (Math.log(hi) - Math.log(lo));
  if (f <= 0) return `var(${loVar})`;
  return `color-mix(in oklab, var(${loVar}) ${Math.round((1 - f) * 1000) / 10}%, var(${hiVar}))`;
}

// Up Next: rows shown, and how close together two cards of one chapter must come due to share a row
const UPNEXT_ROWS = 10;
const UPNEXT_MERGE_SECS = 30 * 60;
const UPNEXT_TICK_MS = 30 * 1000;

// Time until a card comes due: "now", "47 min", "1 h 05", "14 h", "1 d 3 h", "9 d"
function untilText(secs) {
  if (secs <= 0) return "now";
  const mins = Math.ceil(secs / 60);
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 10) {
    const m = mins % 60;
    return m ? `${hours} h ${String(m).padStart(2, "0")}` : `${hours} h`;
  }
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return days < 7 && hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}

// Whole calendar days from today to ts (0 today, 1 tomorrow)
function dayOffset(ts, nowTs) {
  const a = new Date(nowTs * 1000);
  const b = new Date(ts * 1000);
  const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((day(b) - day(a)) / 86400000);
}

// When a card comes due: the time today, the weekday and time this week, else the date
function timeText(ts) {
  return new Date(ts * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function clockText(ts, nowTs) {
  const d = new Date(ts * 1000);
  const time = timeText(ts);
  const off = dayOffset(ts, nowTs);
  if (off === 0) return time;
  if (off < 7) return `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function upNextDayHeading(off, ts) {
  if (off === 0) return "Later today";
  if (off === 1) return "Tomorrow";
  const d = new Date(ts * 1000);
  return off < 7
    ? d.toLocaleDateString([], { weekday: "long" })
    : d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

// Consecutive cards of one chapter coming due close together share a row
function groupUpcoming(upcoming) {
  const groups = [];
  for (const item of upcoming) {
    const g = groups[groups.length - 1];
    if (g && g.kind === item.kind && g.event === item.event && g.side === item.side
        && item.due - g.due <= UPNEXT_MERGE_SECS) {
      g.items.push(item);
    } else {
      groups.push({ kind: item.kind, event: item.event, side: item.side, due: item.due, items: [item] });
    }
  }
  return groups;
}

mixinMethods(ScidDrillsApp, class StatsMethods {
  // ------------------------------------------------------------- stats page
  setStatsScope(scope) {
    if (!["all", "exercises", "openings", "games", "lichess"].includes(scope)) return;
    this.statsScope = scope;
    document.querySelectorAll(".scope-btn[data-stats-scope]").forEach((b) => {
      b.classList.toggle("active", b.dataset.statsScope === scope);
    });
    this.loadStats();
  }

  async loadStats() {
    try {
      const data = await apiGet(`/api/stats?scope=${encodeURIComponent(this.statsScope)}`);
      this.statsData = data;
      this.renderStats();
    } catch (err) {
      this.showToast(`Could not load stats: ${err.message}`, "bad");
    }
  }

  // A forecast column can be too narrow for "Today" / "Tmrw" / "Mon": fall back to shorter labels
  _fitForecastLabels() {
    const short = { Today: "Tdy", Tmrw: "Tm" };
    document.querySelectorAll("#stats-forecast-chart .forecast-lbl").forEach((el) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      const full = el.textContent;
      el.textContent = short[full] || full.slice(0, 2);
      if (el.scrollWidth > el.clientWidth + 1) el.textContent = full.slice(0, 1);
      el.closest(".forecast-col")?.setAttribute("aria-label", full);
    });
  }

  jumpToHardestDrills() {
    const targetPage = this.statsScope === "openings" ? "openings" : "drills";
    this.showPage(targetPage, true);
    document.getElementById("filter-db").value = "__all__";
    this.refreshChapterOptions();
    document.getElementById("filter-chapter").value = "__all__";
    document.getElementById("filter-status").value = "all";
    document.getElementById("filter-order").value = "hardest";
    this._persistFilters();
    this.rebuildQueueAndSelect(false);
  }

  // The activity heatmap, its counts and legend. Each finished guess-the-move game counts 1 (in
  // the All and Games views); exercises and opening lines count one per review.
  _renderActivity(act, scope) {
    const bestStreak = act.longest_streak || 0;
    const todayCnt = act.today_count || 0;
    const activeDays = act.active_days || 0;
    const games = scope === "games";
    const unit = (n) => (games ? `game${n === 1 ? "" : "s"}` : `review${n === 1 ? "" : "s"}`);
    const actMeta = document.getElementById("stats-activity-meta");
    if (actMeta) {
      actMeta.textContent = `${activeDays} active day${activeDays === 1 ? "" : "s"} · best ${bestStreak}d`;
    }
    const actFoot = document.getElementById("stats-activity-foot-meta");
    if (actFoot) {
      const todaySplit = (scope === "all" && (act.today_ex || act.today_op || act.today_gm))
        ? ` (${act.today_ex || 0} ex · ${act.today_op || 0} op · ${act.today_gm || 0} ${act.today_gm === 1 ? "game" : "games"})`
        : "";
      actFoot.textContent = games ? `${todayCnt} ${unit(todayCnt)} today` : `${todayCnt} today${todaySplit}`;
    }
    // Legend: sample squares along the scale; hovering one shows its count
    const legend = document.getElementById("stats-heatmap-legend");
    if (legend) {
      const top = HEATMAP_LEGEND_COUNTS[HEATMAP_LEGEND_COUNTS.length - 1];
      const cells = [`<span class="hm-cell lv-0" title="No ${unit(0)}"></span>`].concat(HEATMAP_LEGEND_COUNTS.map((n) => {
        const label = n >= top ? `${n}+ ${unit(n)}` : `${n} ${unit(n)}`;
        return `<span class="hm-cell" style="background:${heatmapColor(n)}" title="${label}"></span>`;
      }));
      legend.innerHTML = `<span>Less</span>${cells.join("")}<span>More</span>`;
      legend.title = games
        ? "Finished games per day"
        : "Reviews per day, plus finished games in the All view";
    }
    const months = act.months || [];
    const actTitle = document.getElementById("stats-activity-title");
    if (actTitle && months.length) {
      actTitle.textContent = `Activity · ${months.length} Months`;
    }
    const hmEl = document.getElementById("stats-activity-heatmap");
    if (hmEl) {
      const dayLabels = ["", "Mon", "", "Wed", "", "Fri", ""];
      let html = `<div class="hm-anki">`;
      html += `<div class="hm-dow-col"><span class="hm-month-title">&nbsp;</span><div class="hm-dow-rows">${dayLabels.map((l) => `<span class="hm-dow-lbl">${l}</span>`).join("")}</div></div>`;
      for (const m of months) {
        const mWeeks = m.weeks || [];
        html += `<div class="hm-month-group">`;
        html += `<span class="hm-month-title">${escapeHtml(m.label || "")}</span>`;
        html += `<div class="hm-month-grid" style="--m-cols:${mWeeks.length}">`;
        for (let dow = 0; dow < 7; dow++) {
          for (let w = 0; w < mWeeks.length; w++) {
            const day = (mWeeks[w].days || [])[dow];
            if (!day) {
              html += `<span class="hm-spacer"></span>`;
              continue;
            }
            let title = day.date;
            if (!day.future) {
              const gm = day.gm_count || 0;
              const split = (scope === "all" && day.count > 0)
                ? ` (${day.ex_count || 0} ex, ${day.op_count || 0} op, ${gm} ${gm === 1 ? "game" : "games"})`
                : "";
              title = scope === "all"
                ? `${day.date}: ${day.count}${split}`
                : `${day.date}: ${day.count} ${unit(day.count)}`;
            }
            const color = day.future ? "" : heatmapColor(day.count);
            const cls = [
              "hm-cell",
              color ? "" : "lv-0",
              day.today ? "today" : "",
              day.future ? "future" : "",
            ].filter(Boolean).join(" ");
            const style = color ? ` style="background:${color}"` : "";
            html += `<span class="${cls}"${style} title="${escapeHtml(title)}"></span>`;
          }
        }
        html += `</div></div>`;
      }
      html += `</div>`;
      hmEl.innerHTML = html;
    }
  }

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
    document.getElementById("stats-kpi-grid").innerHTML = `
      <div class="kpi-card" title="Points per move over every attempt: the game move or one as good (or better) is 1, a decent alternative or the second try ½">
        <div class="kpi-label">Score</div>
        <div class="kpi-value ${dim(gm.score_pct)}">${pct(gm.score_pct)}</div>
        <div class="kpi-sub">game move first try ${pct(gm.match_pct)}</div>
      </div>
      <div class="kpi-card" title="Average score of your last 10 attempts, next to the 10 before them">
        <div class="kpi-label">Recent Form</div>
        <div class="kpi-value ${dim(recent)}">${pct(recent)}</div>
        <div class="kpi-sub">${escapeHtml(formSub)}</div>
      </div>
      <div class="kpi-card" title="Your best score in a single attempt">
        <div class="kpi-label">Best Attempt</div>
        <div class="kpi-value ${dim(gm.best_pct)}">${pct(gm.best_pct)}</div>
        <div class="kpi-sub">${gm.moves_guessed || 0} moves guessed in all</div>
      </div>
      <div class="kpi-card" title="Games you've played at least once, of the games synced">
        <div class="kpi-label">Games Played</div>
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
      const tip = `${formatTimestamp(a.ts)} · ${a.game} as ${a.side}: score ${Math.round(a.score_pct)}%, ` +
        `game move first try ${Math.round(a.match_pct)}% (${a.guessed} ${a.guessed === 1 ? "move" : "moves"})`;
      return `<div class="gm-col" title="${escapeHtml(tip)}"><div class="gm-bar" style="height:${h}%"></div></div>`;
    }).join("");
    // A fixed 0-100% scale with reference lines at 50% and 100%
    const ticks = [50, 100];
    document.getElementById("stats-gm-timeline").innerHTML = timeline.length
      ? `<div class="gm-axis" aria-hidden="true">${ticks.map((t) => `<span style="bottom:${t}%">${t}%</span>`).join("")}</div>
        <div class="gm-plot">${ticks.map((t) => `<span class="gm-grid" style="bottom:${t}%"></span>`).join("")}${bars}</div>`
      : `<span class="gm-timeline-empty">Finish a game on the Games page to see your scores here.</span>`;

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
      return `<div class="diff-row" title="${escapeHtml(tip)}">
        <span class="diff-lbl">${LABELS[p.phase]}</span>
        <div class="diff-track">${has ? `<div class="diff-bar ${p.phase}" style="width:${Math.max(2, p.score_pct)}%"></div>` : ""}</div>
        <span class="diff-val ${has ? "" : "is-dim"}">${has ? `${Math.round(p.score_pct)}%` : "·"}</span>
      </div>`;
    }).join("");

    // Tables: each game played, and the latest attempts; a row opens the game on the Games page
    const gameRow = (cells, r) => `<tr${r.synced ? ` data-game-id="${escapeHtml(r.game_id)}"` : ""}` +
      `${r.synced ? "" : ' title="This game is no longer synced"'}>${cells}</tr>`;
    const byGame = gm.by_game || [];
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
    document.getElementById("stats-gm-recent-meta").textContent = recentRows.length ? `last ${recentRows.length}` : "";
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
    this.showPage("games", true);
    this.clearQueueSearch();
    this.filtered = this._computeFilteredQueue();
    if (!this.filtered.some((g) => g.id === gameId)) {
      // The filters hide it: show every game, keeping the order
      Object.assign(this.state.settings, { game_filter_db: "__all__", game_filter_era: "__all__", game_filter_status: "all" });
      this.refreshBookOptions();
      this._persistFilters();
      this.filtered = this._computeFilteredQueue();
    }
    this.renderSummary();
    this.renderQueueTable();
    this.loadExercise(row);
  }

  renderStats() {
    const st = this.statsData;
    if (!st) return;
    const scope = st.scope || this.statsScope || "all";
    // The Games and Lichess views swap the FSRS panels for their own
    const games = scope === "games";
    const lichess = scope === "lichess";
    document.querySelectorAll("[data-stats-fsrs]").forEach((el) => el.classList.toggle("hidden", games || lichess));
    document.querySelectorAll("[data-stats-games]").forEach((el) => el.classList.toggle("hidden", !games));
    document.querySelectorAll("[data-stats-lichess]").forEach((el) => el.classList.toggle("hidden", !lichess));
    document.getElementById("stats-ribbon").classList.toggle("hidden", lichess);
    document.getElementById("btn-drill-hardest")?.classList.toggle("hidden", games || lichess);
    document.getElementById("stats-meta-summary").title = "";
    const kpiGrid = document.getElementById("stats-kpi-grid");
    kpiGrid.classList.toggle("kpi-6", !games);
    kpiGrid.classList.remove("hidden");
    if (lichess) {
      this._stopUpNextTick();
      this._renderLichessStats();
      return;
    }
    if (games) {
      this._stopUpNextTick();
      this._renderGameStats(st);
      return;
    }
    const s = st.summary || {};

    const metaEl = document.getElementById("stats-meta-summary");
    if (scope === "all") {
      metaEl.textContent = `${s.ex_total || 0} exercises · ${s.op_total || 0} opening lines · ${s.tried || 0} tried`;
    } else if (scope === "openings") {
      metaEl.textContent = `${s.total || 0} opening lines · ${s.tried || 0} tried`;
    } else {
      metaEl.textContent = `${s.total || 0} exercises · ${s.tried || 0} tried`;
    }

    const act = st.activity || {};
    const curStreak = act.current_streak || 0;
    const bestStreak = act.longest_streak || 0;
    const todayCnt = act.today_count || 0;
    const activeDays = act.active_days || 0;
    const avgDaily7d = act.avg_daily_7d != null ? act.avg_daily_7d : 0;
    const avg7dTxt = avgDaily7d >= 10 ? `${Math.round(avgDaily7d)}/d` : `${avgDaily7d.toFixed(1)}/d`;

    // 1. Retention (FSRS Estimated Recall + 7d pass rate)
    const hasRet = st.avg_retrievability !== null && st.avg_retrievability !== undefined;
    const retVal = hasRet ? st.avg_retrievability : null;
    const targetRet = st.target_retention != null ? Math.round(st.target_retention) : 90;
    const retTxt = hasRet ? `${Math.round(retVal)}%` : "—";
    const retCls = hasRet ? "" : "is-dim";
    const pass7d = act.recent_7d_pass_rate;
    const accLife = st.overall_accuracy;
    const hasPass7d = pass7d !== null && pass7d !== undefined;
    // Measured pass rate well under target: the model is optimistic, or recent reviews went badly
    const passLow = hasPass7d && pass7d < targetRet - 15;
    const retSub = hasPass7d
      ? `target ${targetRet}% · <span class="${passLow ? "sub-warn" : ""}">actual 7d ${Math.round(pass7d)}%</span>`
      : (accLife !== null && accLife !== undefined
        ? `target ${targetRet}% · actual ${Math.round(accLife)}%`
        : `target ${targetRet}% · no reviews yet`);
    const retTip = hasRet
      ? "Predicted recall: the chance FSRS gives, averaged over every studied item, that you'd solve it " +
        "if it were shown right now. Most items aren't due yet, so this is usually near or above target.\n" +
        "Actual 7d: the share of reviews you passed in the last 7 days. Reviews happen when items are due, " +
        "when recall is lowest, so this runs lower than the prediction.\n" +
        `Lifetime pass rate: ${accLife != null ? Math.round(accLife) + "%" : "—"} (${st.total_passed || 0}/${st.total_attempts || 0})`
      : "Complete drills to measure FSRS recall retention";

    // 2. Coverage (Started / Total + Mastered 21d+)
    const totalCnt = s.total || 0;
    const triedCnt = s.tried || 0;
    const masteredCnt = s.mastered || 0;
    const covPct = st.coverage_pct != null ? st.coverage_pct : (totalCnt > 0 ? (100 * triedCnt) / totalCnt : 0);
    const covTxt = totalCnt > 0 ? `${Math.round(covPct)}%` : "—";
    const covSub = `${triedCnt}/${totalCnt} · ${masteredCnt} mastered`;

    // 3. Avg Stability (Mean + Median + Avg Difficulty)
    const hasStab = st.avg_stability_text && st.avg_stability_text !== "—";
    const medStabTxt = st.median_stability_text && st.median_stability_text !== "—" ? st.median_stability_text : "—";
    const diffPart = st.avg_difficulty !== null && st.avg_difficulty !== undefined
      ? `diff ${st.avg_difficulty.toFixed(1)}`
      : "no reviews yet";
    const stabSub = hasStab ? `median ${medStabTxt} · ${diffPart}` : diffPart;

    // 4. Workload (Due Now + Next 7d + Leeches)
    const dueCnt = s.due || 0;
    const next7d = st.next_7d_due != null ? st.next_7d_due : 0;
    const leechCnt = st.leech_count || 0;
    const leechHtml = `<span class="${leechCnt > 0 ? "sub-bad" : ""}">${leechCnt} ${leechCnt === 1 ? "leech" : "leeches"}</span>`;
    const todayForecast = (st.forecast || []).find((d) => d.day_offset === 0);
    const laterToday = todayForecast ? Math.max(0, (todayForecast.count || 0) - dueCnt) : 0;
    const workSub = laterToday > 0
      ? `+${laterToday} later today · ${next7d} next 7d`
      : `${next7d} next 7d · ${leechHtml}`;

    // 5. Next due: the soonest card that isn't due yet
    const upcoming = st.upcoming || [];
    const nowTs = Date.now() / 1000;
    const nextUp = upcoming[0];
    let nextHtml = `<div class="kpi-value is-dim">—</div><div class="kpi-sub">nothing scheduled</div>`;
    let nextTip = "No card is waiting to come due: drill some new ones to schedule them";
    if (nextUp) {
      const within2h = upcoming.filter((u) => u.due - nextUp.due <= 2 * 3600).length;
      const then = within2h > 1
        ? ` · ${within2h} within 2 h`
        : (upcoming[1] ? ` · then ${clockText(upcoming[1].due, nowTs)}` : "");
      nextHtml = `<div class="kpi-value" data-until="${nextUp.due}">${untilText(nextUp.due - nowTs)}</div>
        <div class="kpi-sub">${escapeHtml(clockText(nextUp.due, nowTs) + then)}</div>`;
      nextTip = `The next card comes due ${new Date(nextUp.due * 1000).toLocaleString()}` +
        (within2h > 1 ? ` · ${within2h} cards come due in the 2 hours from then` : "");
    }

    // 6. Momentum (Streak + Today + 7d Avg Pace)
    const momTip = `${act.studied_today ? "Reviewed today — streak active" : "Complete a drill today to extend your streak"} · Best streak: ${bestStreak}d · ${activeDays} active day${activeDays === 1 ? "" : "s"}`;

    document.getElementById("stats-kpi-grid").innerHTML = `
      <div class="kpi-card" title="${escapeHtml(retTip)}">
        <div class="kpi-label">Predicted Recall</div>
        <div class="kpi-value ${retCls}">${retTxt}</div>
        <div class="kpi-sub">${retSub}</div>
      </div>
      <div class="kpi-card" title="${triedCnt} started · ${masteredCnt} mastered (21d+ stability) · ${s.new || 0} new">
        <div class="kpi-label">Coverage</div>
        <div class="kpi-value ${triedCnt > 0 ? "" : "is-dim"}">${covTxt}</div>
        <div class="kpi-sub">${escapeHtml(covSub)}</div>
      </div>
      <div class="kpi-card" title="Average FSRS memory stability across studied items (days until recall drops to 90%)">
        <div class="kpi-label">Avg Stability</div>
        <div class="kpi-value ${hasStab ? "" : "is-dim"}">${escapeHtml(st.avg_stability_text || "—")}</div>
        <div class="kpi-sub">${escapeHtml(stabSub)}</div>
      </div>
      <div class="kpi-card" title="${dueCnt} due now · ${laterToday} more come due later today (the forecast's Today bar counts both) · ${next7d} scheduled in the next 7 days · ${leechCnt} ${leechCnt === 1 ? "leech" : "leeches"} · ${st.total_lapses || 0} total lapses">
        <div class="kpi-label">Workload</div>
        <div class="kpi-value ${dueCnt > 0 ? "" : "is-dim"}">${dueCnt} <span class="kpi-unit">due now</span></div>
        <div class="kpi-sub">${workSub}</div>
      </div>
      <div class="kpi-card" id="kpi-next-due" title="${escapeHtml(nextTip)}">
        <div class="kpi-label">Next Due</div>
        ${nextHtml}
      </div>
      <div class="kpi-card" title="${escapeHtml(momTip)}">
        <div class="kpi-label">Momentum</div>
        <div class="kpi-value ${curStreak > 0 ? "" : "is-dim"}">${curStreak}d</div>
        <div class="kpi-sub">${todayCnt} today · 7d avg ${avg7dTxt}</div>
      </div>
    `;

    this._renderActivity(act, scope);

    // 14-day forecast bar chart (stacked ex/op in 'all' mode)
    const forecast = st.forecast || [];
    const total14 = forecast.reduce((acc, d) => acc + (d.count || 0), 0);
    document.getElementById("stats-forecast-total").textContent = `${total14} scheduled`;
    const legendEl = document.getElementById("stats-forecast-legend");
    if (legendEl) legendEl.classList.toggle("hidden", scope !== "all");

    const maxCnt = Math.max(1, ...forecast.map((d) => d.count || 0));
    const chartEl = document.getElementById("stats-forecast-chart");
    chartEl.innerHTML = forecast.map((d) => {
      const cnt = d.count || 0;
      const pct = cnt > 0 ? Math.max(8, Math.round((cnt / maxCnt) * 100)) : 2;
      let barHtml;
      if (cnt <= 0) {
        barHtml = `<div class="forecast-bar empty"></div>`;
      } else if (scope === "all" && d.ex_count > 0 && d.op_count > 0) {
        const opFrac = Math.round((d.op_count / cnt) * 100);
        const exFrac = 100 - opFrac;
        barHtml = `<div class="forecast-bar-stack" style="height:${pct}%">
          <div class="forecast-seg op" style="height:${opFrac}%"></div>
          <div class="forecast-seg ex" style="height:${exFrac}%"></div>
        </div>`;
      } else {
        const cls = (scope === "openings" || (scope === "all" && d.op_count > 0 && !d.ex_count))
          ? "has-op"
          : "has-due";
        barHtml = `<div class="forecast-bar ${cls}" style="height:${pct}%"></div>`;
      }
      const shortLbl = String(d.label || "").split(" ")[0];
      const tip = scope === "all" && cnt > 0
        ? `${d.date}: ${cnt} (${d.ex_count || 0} exercises, ${d.op_count || 0} openings)`
        : `${d.date}: ${cnt} review${cnt === 1 ? "" : "s"}`;
      return `<div class="forecast-col" title="${escapeHtml(tip)}">
        <span class="forecast-val ${cnt > 0 ? (d.day_offset === 0 ? "today" : "") : "zero"}">${cnt > 0 ? cnt : ""}</span>
        <div class="forecast-bar-wrap">${barHtml}</div>
        <span class="forecast-lbl ${d.day_offset === 0 ? "today" : ""}">${escapeHtml(shortLbl)}</span>
      </div>`;
    }).join("");
    this._fitForecastLabels();

    // Memory & Maturity panel (Maturity Funnel + 4-band FSRS Difficulty Spread)
    const mat = st.maturity || { mastered: 0, young: 0, learning: 0, unseen: 0, total: 0 };
    const dbands = st.difficulty_bands || { easy: 0, medium: 0, hard: 0, leech: 0, total: 0 };
    const memMeta = document.getElementById("stats-memory-meta");
    if (memMeta) {
      const studied = (mat.mastered || 0) + (mat.young || 0) + (mat.learning || 0);
      memMeta.textContent = `${studied} studied · ${mat.unseen || 0} unseen`;
    }
    const memBody = document.getElementById("stats-memory-body");
    if (memBody) {
      const mTot = Math.max(1, mat.total || 0);
      const pctOf = (v) => (v > 0 ? Math.max(1.5, (100 * v) / mTot) : 0);
      const mStages = [
        { key: "mastered", label: "Mastered", val: mat.mastered || 0, tip: "21d+ stability" },
        { key: "young", label: "Young", val: mat.young || 0, tip: "1–21d stability" },
        { key: "learning", label: "Learning", val: mat.learning || 0, tip: "<1d stability or relearning" },
        { key: "unseen", label: "Unseen", val: mat.unseen || 0, tip: "Not yet reviewed" },
      ];
      const barSegs = mStages
        .filter((x) => x.val > 0)
        .map((x) => `<span class="mat-seg ${x.key}" style="width:${pctOf(x.val).toFixed(2)}%" title="${x.label} (${x.tip}): ${x.val}"></span>`)
        .join("");

      const dMax = Math.max(1, dbands.easy || 0, dbands.medium || 0, dbands.hard || 0, dbands.leech || 0);
      const dItems = [
        { key: "easy", label: "Easy", range: "D < 5", val: dbands.easy || 0 },
        { key: "medium", label: "Med", range: "D 5–7", val: dbands.medium || 0 },
        { key: "hard", label: "Hard", range: "D 7+", val: dbands.hard || 0 },
        { key: "leech", label: "Leech", range: "Lapses / D 8.2+", val: dbands.leech || 0, clickable: true },
      ];
      const dBarsHtml = dItems.map((b) => {
        const wPct = b.val > 0 ? Math.max(2, Math.round((b.val / dMax) * 100)) : 0;
        const barEl = b.val > 0 ? `<div class="diff-bar ${b.key}" style="width:${wPct}%"></div>` : "";
        const jump = b.clickable && b.val > 0;
        return `<div class="diff-row ${jump ? "clickable" : ""}" ${jump ? 'data-jump-hardest="1"' : ""} title="${b.label} (${b.range}): ${b.val}${jump ? " · click to drill them" : ""}">
          <span class="diff-lbl">${b.label}</span>
          <div class="diff-track">${barEl}</div>
          <span class="diff-val ${b.val > 0 ? b.key : "is-dim"}">${b.val}</span>
        </div>`;
      }).join("");

      memBody.innerHTML = `
        <div class="mat-block">
          <div class="mat-bar">${barSegs || '<span class="mat-seg unseen" style="width:100%"></span>'}</div>
          <div class="mat-legend">
            ${mStages.map((x) => `<span class="mat-item" title="${x.tip}">
              <span class="mat-dot ${x.key}"></span>
              <span class="mat-name">${x.label}</span>
              <span class="mat-num ${x.val > 0 ? "" : "is-dim"}">${x.val}</span>
            </span>`).join("")}
          </div>
        </div>
        <div class="diff-block">
          <div class="diff-head">
            <span class="diff-title">FSRS Difficulty</span>
            <span class="diff-meta">${dbands.total || 0} active</span>
          </div>
          <div class="diff-chart">${dBarsHtml}</div>
        </div>
      `;
      const leechCol = memBody.querySelector('[data-jump-hardest="1"]');
      if (leechCol) {
        leechCol.addEventListener("click", () => this.jumpToHardestDrills());
      }
    }

    // Breakdown table (Books + Repertoires | Books | Opening Chapters)
    const bdTitle = document.getElementById("stats-breakdown-title");
    const bdMeta = document.getElementById("stats-breakdown-meta");
    const bdCol = document.getElementById("stats-breakdown-col");
    const bdControls = document.getElementById("stats-bd-controls");
    if (bdControls) bdControls.classList.toggle("hidden", scope !== "openings");

    if (scope === "openings") {
      bdTitle.textContent = "Progress by Chapter";
      if (bdMeta) bdMeta.textContent = "";
      bdCol.textContent = "Chapter";
    } else if (scope === "exercises") {
      bdTitle.textContent = "Books";
      if (bdMeta) bdMeta.textContent = `${s.tried || 0} / ${s.total || 0} started`;
      bdCol.textContent = "Book";
    } else {
      bdTitle.textContent = "Books & Repertoires";
      if (bdMeta) bdMeta.textContent = `${s.tried || 0} / ${(s.ex_total || 0) + (s.op_total || 0)} started`;
      bdCol.textContent = "Source";
    }

    const booksBody = document.getElementById("stats-books-body");
    const rows = st.breakdown || st.books || [];
    if (!rows.length) {
      booksBody.innerHTML = `<tr><td colspan="6" class="stats-empty">No synced sources yet.</td></tr>`;
    } else if (scope === "openings") {
      this._renderGroupedOpeningChapters(booksBody, rows);
    } else {
      booksBody.innerHTML = rows.map((b, idx) => {
        const hasAccB = b.accuracy !== null && b.accuracy !== undefined;
        const acc = hasAccB ? `${b.accuracy.toFixed(0)}%` : "·";
        const accCls = !hasAccB ? "is-dim" : (b.accuracy < 50 ? "warn" : "");
        const isRep = b.kind === "repertoire";
        const dot = scope === "all"
          ? `<span class="kind-dot ${isRep ? "op" : "ex"}" title="${isRep ? "Opening Repertoire" : "Exercise Book"}"></span>`
          : "";
        const pct = b.total > 0 ? Math.min(100, Math.round((b.tried / b.total) * 100)) : 0;
        const progHtml = `<span class="prog-track"><span class="prog-fill ${isRep ? "op" : "ex"}" style="width:${pct}%"></span></span>`;
        const hasStabB = b.avg_stability_text && b.avg_stability_text !== "—";
        return `<tr class="clickable-row ${b.tried === 0 ? "is-untouched" : ""}" data-bd-idx="${idx}">
          <td title="${escapeHtml(b.db_label)}">${dot}<span class="src-name">${escapeHtml(b.db_label)}</span></td>
          <td class="num">${progHtml}<span class="${b.tried > 0 ? "val-strong" : "is-dim"}">${b.tried}/${b.total}</span></td>
          <td class="num ${b.mastered > 0 ? "mastered" : "is-dim"}">${b.mastered > 0 ? b.mastered : "·"}</td>
          <td class="num ${b.due > 0 ? "due-now" : "is-dim"}">${b.due > 0 ? b.due : "·"}</td>
          <td class="num ${accCls}">${acc}</td>
          <td class="num ${hasStabB ? "" : "is-dim"}">${hasStabB ? escapeHtml(b.avg_stability_text) : "·"}</td>
        </tr>`;
      }).join("");
      booksBody.querySelectorAll("[data-bd-idx]").forEach((tr) => {
        tr.addEventListener("click", () => {
          const b = rows[parseInt(tr.dataset.bdIdx, 10)];
          if (!b) return;
          if (b.kind === "repertoire") {
            this.showPage("openings", true);
            const sideGuess = /black/i.test(b.db_name) ? "Black" : (/white/i.test(b.db_name) ? "White" : "__all__");
            document.getElementById("filter-db").value = sideGuess;
            this.refreshChapterOptions();
            document.getElementById("filter-chapter").value = "__all__";
            document.getElementById("filter-status").value = "all";
            this._persistFilters();
            this.rebuildQueueAndSelect(false);
          } else {
            this.showPage("drills", true);
            document.getElementById("filter-db").value = b.db_label;
            this.refreshChapterOptions();
            document.getElementById("filter-chapter").value = "__all__";
            document.getElementById("filter-status").value = "all";
            this._persistFilters();
            this.rebuildQueueAndSelect(false);
          }
        });
      });
    }

    // Hardest / Leeches
    const hardMeta = document.getElementById("stats-hardest-meta");
    if (hardMeta) {
      hardMeta.textContent = leechCnt > 0
        ? `${leechCnt} ${leechCnt === 1 ? "leech" : "leeches"} · click row to drill`
        : "click row to drill";
    }
    const hardBody = document.getElementById("stats-hardest-body");
    const hardest = st.hardest || [];
    if (!hardest.length) {
      hardBody.innerHTML = `<tr><td colspan="5" class="stats-empty">Complete some drills to track difficulty and lapses.</td></tr>`;
    } else {
      hardBody.innerHTML = hardest.map((item, idx) => {
        const hasDiff = item.difficulty !== null && item.difficulty !== undefined;
        const dTxt = hasDiff ? item.difficulty.toFixed(1) : "·";
        const diffCls = hasDiff && item.difficulty >= 8.2 ? "val-strong" : (hasDiff ? "" : "is-dim");
        const sub = [item.event, item.ref].filter(Boolean).join(" · ");
        const posHtml = this._statsItemPosHtml(item, scope);
        const laps = item.lapses || 0;
        const lapCls = laps >= 2 ? "bad" : (laps === 1 ? "warn" : "is-dim");
        const dueTxt = item.due_text || "·";
        const dueSoon = /^(now|due)$/i.test(dueTxt) || /min\b/i.test(dueTxt);
        const stabTxt = item.stability_text && item.stability_text !== "—" ? item.stability_text : "·";
        return `<tr class="clickable-row" data-hard-idx="${idx}">
          <td title="${escapeHtml(item.db_label + " / " + sub)}">${posHtml}</td>
          <td class="num ${lapCls}">${laps > 0 ? laps : "·"}</td>
          <td class="num ${diffCls}">${dTxt}</td>
          <td class="num ${stabTxt === "·" ? "is-dim" : ""}">${escapeHtml(stabTxt)}</td>
          <td class="num ${dueSoon ? "due-now" : (dueTxt === "·" ? "is-dim" : "")}">${escapeHtml(dueTxt)}</td>
        </tr>`;
      }).join("");
      hardBody.querySelectorAll("[data-hard-idx]").forEach((tr) => {
        tr.addEventListener("click", () => this._openStatsItem(hardest[parseInt(tr.dataset.hardIdx, 10)]));
      });
    }

    this._renderUpNext(st, scope);
  }

  // The Lichess view: headline figures, the chapters you reach, and where you or your opponents
  // leave the repertoire. The analysis comes with the stats; the fetch status is live (this.state.lichess).
  _renderLichessStats() {
    const chBody = document.getElementById("stats-lc-chapters");
    if (!chBody || this.statsData?.scope !== "lichess") return;
    const lc = this.state?.lichess || {};
    const an = this.statsData?.lichess?.analysis;
    const meta = document.getElementById("stats-meta-summary");
    const fetching = lc.state === "fetching" ? `fetching… ${lc.fetched || 0} new` : "";
    let msg = "";
    if (!lc.enabled) {
      msg = `Add your Lichess username in <button type="button" class="stats-inline-btn" data-lc-settings>Settings</button> ` +
        "to see which of your lines you reach in your games.";
    } else if (!an?.games && lc.state === "fetching") {
      msg = `Fetching your games from Lichess… ${lc.fetched || 0} so far`;
    } else if (!an?.games && lc.state === "error") {
      msg = escapeHtml(lc.error || "Could not fetch your Lichess games.");
    } else if (!an?.games) {
      msg = `No games in this period. You can change the period and the game speeds in ` +
        `<button type="button" class="stats-inline-btn" data-lc-settings>Settings</button>.`;
    }
    document.getElementById("stats-lc-side").classList.toggle("hidden", Boolean(msg));
    document.getElementById("stats-kpi-grid").classList.toggle("hidden", Boolean(msg));
    document.getElementById("stats-lc-sides").classList.toggle("hidden", Boolean(msg));
    if (msg) {
      meta.textContent = lc.enabled ? `Lichess: ${lc.username || this.state?.settings?.lichess_username || ""}` : "";
      chBody.innerHTML = `<tr><td colspan="5" class="stats-empty lc-empty">${msg}</td></tr>`;
      chBody.querySelectorAll("[data-lc-settings]").forEach((b) => {
        b.addEventListener("click", () => this.openSettings("scid"));
      });
      return;
    }
    const cfg = this.state?.settings || {};
    const months = cfg.lichess_months ?? 12;
    const period = months ? `the last ${months} months` : "all time";
    const speeds = (cfg.lichess_speeds || []).join(", ");
    const who = lc.username || cfg.lichess_username;
    meta.textContent = [`${who} · ${an.games} games`, months ? `last ${months} months` : "all time", fetching]
      .filter(Boolean).join(" · ");
    meta.title = `${cfg.lichess_rated_only === false ? "Rated and casual" : "Rated"} ${speeds} games on Lichess as ` +
      `${who}, from ${period}` +
      (lc.last_fetch ? `\nLast fetched ${new Date(lc.last_fetch * 1000).toLocaleString()}` : "");
    this._renderLichessKpis(an);

    const shortDate = (ms) => {
      const d = new Date(ms);
      const sameYear = d.getFullYear() === new Date().getFullYear();
      return d.toLocaleDateString([], sameYear ? { month: "short", day: "numeric" } : { month: "short", year: "2-digit" });
    };
    this._renderLichessOpenings(chBody, an, shortDate);
    const side = this.lcSide || "all";
    const onSide = (r) => side === "all" || r.side === side;

    const extIcon = `<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M15 3h6v6"/><path d="M10 14 21 3"/>` +
      `<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>`;
    const LC_ROWS = 8; // rows shown before "Show all"
    const leftBook = (bodyId, allRows, mine) => {
      const body = document.getElementById(bodyId);
      const expanded = this._lcExpanded?.has(bodyId);
      const rows = expanded ? allRows : allRows.slice(0, LC_ROWS);
      if (!rows.length) {
        body.innerHTML = `<tr><td colspan="4" class="stats-empty">${mine
          ? "You stayed in book in every game."
          : "Your opponents stayed in book in every game."}</td></tr>`;
        return;
      }
      body.innerHTML = rows.map((r, idx) => {
        const after = r.path ? `after ${r.path}` : "the first move";
        const book = r.book_moves.join(", ");
        const what = mine
          ? `<span class="lc-move">${escapeHtml(r.move)}</span><span class="stats-row-sub">not ${escapeHtml(book)}</span>`
          : `<span class="lc-move">${escapeHtml(r.move)}</span>`;
        const tip = [
          `${mine ? "You played" : "Your opponent played"} ${r.move} ${r.path ? `after ${r.path}` : "on move 1"}`,
          `Your repertoire: ${book}`,
          r.chapter ? `Chapter: ${r.chapter}` : "",
          r.line_id ? "Click to drill the line" : "",
        ].filter(Boolean).join("\n");
        const last = r.games[0];
        return `<tr class="${r.line_id ? "clickable-row" : ""}" data-lc-row="${idx}" title="${escapeHtml(tip)}">
          <td><span class="hard-side">${r.side[0]}</span>${what}<span class="stats-row-sub">${escapeHtml(after)}</span></td>
          <td class="num val-strong">${r.count}</td>
          <td class="num is-muted">${escapeHtml(shortDate(r.last))}</td>
          <td class="col-link">${last ? `<button type="button" class="lc-open" data-url="${escapeHtml(last.url)}" ` +
            `title="Open your last such game on Lichess" aria-label="Open your last such game on Lichess">${extIcon}</button>` : ""}</td>
        </tr>`;
      }).join("") + (allRows.length > LC_ROWS
        ? `<tr class="lc-more"><td colspan="4"><button type="button" class="stats-inline-btn" data-lc-more>${expanded
          ? "Show fewer" : `Show all ${allRows.length}`}</button></td></tr>`
        : "");
      body.querySelector("[data-lc-more]")?.addEventListener("click", () => {
        this._lcExpanded = this._lcExpanded || new Set();
        if (expanded) this._lcExpanded.delete(bodyId);
        else this._lcExpanded.add(bodyId);
        leftBook(bodyId, allRows, mine);
      });
      body.querySelectorAll("[data-lc-row]").forEach((tr) => {
        const r = rows[parseInt(tr.dataset.lcRow, 10)];
        tr.addEventListener("click", async (e) => {
          const open = e.target.closest(".lc-open");
          if (open) {
            try {
              await apiPost("/api/open-url", { url: open.dataset.url });
            } catch (err) {
              this.showToast(`Could not open Lichess: ${err.message}`, "bad");
            }
            return;
          }
          if (r.line_id) this._openStatsItem({ kind: "opening", id: r.line_id });
        });
      });
    };
    leftBook("stats-lc-you", (an.you || []).filter(onSide), true);
    leftBook("stats-lc-opp", (an.opp || []).filter(onSide), false);
  }

  // A card's name in the Stats tables: side and chapter for an opening, book and chapter for an
  // exercise; count > 1 for a row standing for several cards of one chapter (no single ref then)
  _statsItemPosHtml(item, scope, count = 1) {
    const isOp = item.kind === "opening";
    const dot = scope === "all"
      ? `<span class="kind-dot ${isOp ? "op" : "ex"}" title="${isOp ? "Opening" : "Exercise"}"></span>`
      : "";
    const many = count > 1 ? `<span class="upnext-count">${count} cards</span>` : "";
    const ref = count > 1 ? "" : item.ref;
    if (isOp) {
      const sideChar = (item.side || (/black/i.test(item.db_label) ? "Black" : "White"))[0];
      return `${dot}<span class="hard-side">${sideChar}</span>${many}<span class="src-name">${escapeHtml(item.event || item.db_label)}</span>${ref ? ` <span class="stats-row-sub">· ${escapeHtml(ref)}</span>` : ""}`;
    }
    const sub = [item.event, ref].filter(Boolean).join(" · ");
    return `${dot}${many}<span class="src-name">${escapeHtml(item.db_label)}</span> <span class="stats-row-sub">${escapeHtml(sub)}</span>`;
  }

  // Open a card from a Stats table on its trainer page, with the filters cleared so it is in the list
  _openStatsItem(item) {
    if (!item) return;
    const isOp = item.kind === "opening";
    const sourceArr = isOp ? (this.state?.openings || []) : (this.state?.exercises || []);
    const row = sourceArr.find((e) => e.id === item.id);
    if (!row) return;
    this.showPage(isOp ? "openings" : "drills", true);
    document.getElementById("filter-db").value = "__all__";
    this.refreshChapterOptions();
    document.getElementById("filter-chapter").value = "__all__";
    document.getElementById("filter-status").value = "all";
    this._persistFilters();
    this.filtered = this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();
    this.loadExercise(row);
  }

  // Up Next: what's due now, then the cards that come due next, by day
  _renderUpNext(st, scope) {
    const body = document.getElementById("stats-upnext-body");
    const laterEl = document.getElementById("stats-upnext-later");
    const metaEl = document.getElementById("stats-upnext-meta");
    const s = st.summary || {};
    const nowTs = Date.now() / 1000;
    const upcoming = st.upcoming || [];
    const forecast = st.forecast || [];
    const dueNow = s.due || 0;
    const laterToday = Math.max(0, ((forecast[0] || {}).count || 0) - dueNow);
    metaEl.textContent = upcoming.length || dueNow
      ? `${laterToday} later today · click to drill early`
      : "";

    const groups = groupUpcoming(upcoming);
    const shown = groups.slice(0, UPNEXT_ROWS);
    const rows = [];
    if (dueNow > 0) {
      rows.push(`<tr class="clickable-row" data-upnext-now="1" title="Review the cards due now">
        <td class="num due-now">now</td><td class="num is-dim">·</td>
        <td><span class="src-name">${dueNow} due now</span> <span class="stats-row-sub">· review them</span></td>
      </tr>`);
    }
    let lastOff = -1;
    shown.forEach((g, idx) => {
      const off = dayOffset(g.due, nowTs);
      if (off !== lastOff) {
        rows.push(`<tr class="upnext-day"><td colspan="3">${escapeHtml(upNextDayHeading(off, g.due))}</td></tr>`);
        lastOff = off;
      }
      rows.push(`<tr class="clickable-row" data-upnext-idx="${idx}">
        <td class="num" data-until="${g.due}">${untilText(g.due - nowTs)}</td>
        <td class="num upnext-at">${escapeHtml(off < 7 ? timeText(g.due) : clockText(g.due, nowTs))}</td>
        <td>${this._statsItemPosHtml(g.items[0], scope, g.items.length)}</td>
      </tr>`);
    });
    // The rest of the last day shown, then the days after it from the forecast
    if (shown.length) {
      const rest = groups.slice(UPNEXT_ROWS).filter((g) => dayOffset(g.due, nowTs) === lastOff)
        .reduce((n, g) => n + g.items.length, 0);
      if (rest > 0) {
        rows.push(`<tr class="upnext-more"><td></td><td></td><td>+${rest} more ${lastOff === 0 ? "later today" : lastOff === 1 ? "tomorrow" : "that day"}</td></tr>`);
      }
    }
    if (!rows.length) {
      rows.push(`<tr><td colspan="3" class="stats-empty">Nothing scheduled: cards get a due time once you've drilled them.</td></tr>`);
    }
    body.innerHTML = rows.join("");

    const later = forecast.filter((d) => d.day_offset > lastOff && d.count > 0 && lastOff >= 0);
    laterEl.innerHTML = later.length
      ? `<span class="upnext-later-lbl">Then</span>${later.map((d) => `<span class="upnext-later-day"><span>${escapeHtml(d.label)}</span> ${d.count}</span>`).join("")}`
      : "";

    body.querySelector("[data-upnext-now]")?.addEventListener("click", () => {
      const toOpenings = scope === "openings" || (scope === "all" && !(s.ex_due > 0));
      this.showPage(toOpenings ? "openings" : "drills");
      this.reviewDue();
    });
    body.querySelectorAll("[data-upnext-idx]").forEach((tr) => {
      tr.addEventListener("click", () => this._openStatsItem(shown[parseInt(tr.dataset.upnextIdx, 10)]?.items[0]));
    });
    this._startUpNextTick(upcoming[0]?.due);
  }

  // Keep the countdowns current while the Stats page is open; reload once a card comes due
  _startUpNextTick(firstDue) {
    this._stopUpNextTick();
    if (firstDue == null) return;
    this._upNextTimer = setInterval(() => {
      if (this.activePage !== "stats") {
        this._stopUpNextTick();
        return;
      }
      const nowTs = Date.now() / 1000;
      if (nowTs >= firstDue) {
        this._stopUpNextTick();
        this.loadStats();
        return;
      }
      document.querySelectorAll("#page-stats [data-until]").forEach((el) => {
        el.textContent = untilText(Number(el.dataset.until) - nowTs);
      });
    }, UPNEXT_TICK_MS);
  }

  _stopUpNextTick() {
    if (this._upNextTimer) clearInterval(this._upNextTimer);
    this._upNextTimer = null;
  }

  _classifyOpeningGroup(row) {
    const ch = String(row.chapter || "").trim();
    const side = row.side === "White" ? "White" : "Black";
    const m = ch.match(/^([A-Za-z])\d+\b/);
    const letter = m ? m[1].toUpperCase() : "";
    if (side === "White") {
      if (letter === "E" || letter === "W") return { key: "W:E", order: 1, side, label: "1.e4 e5" };
      if (letter === "S") return { key: "W:S", order: 2, side, label: "Sicilian (1...c5)" };
      if (letter === "F") return { key: "W:F", order: 3, side, label: "French (1...e6)" };
      if (letter === "C") return { key: "W:C", order: 4, side, label: "Caro-Kann (1...c6)" };
      if (letter === "O") return { key: "W:O", order: 5, side, label: "Other 1.e4" };
      return { key: "W:Z", order: 6, side, label: "Other White" };
    }
    if (letter === "E" || letter === "B") return { key: "B:E", order: 11, side, label: "vs 1.e4" };
    if (letter === "D") return { key: "B:D", order: 12, side, label: "vs 1.d4" };
    return { key: "B:Z", order: 13, side, label: "Other Black" };
  }

  _buildOpeningChapterGroups(rows) {
    const filtered = rows.filter((r) => {
      if (this.statsChSide !== "all" && r.side !== this.statsChSide) return false;
      if (this.statsChStartedOnly && !(r.tried > 0 || r.due > 0)) return false;
      return true;
    });
    const map = new Map();
    for (const r of filtered) {
      const meta = this._classifyOpeningGroup(r);
      if (!map.has(meta.key)) {
        map.set(meta.key, {
          ...meta,
          items: [],
          total: 0,
          tried: 0,
          mastered: 0,
          due: 0,
          attempts: 0,
          passed: 0,
          stabSum: 0,
          stabCnt: 0,
        });
      }
      const g = map.get(meta.key);
      g.items.push(r);
      g.total += r.total || 0;
      g.tried += r.tried || 0;
      g.mastered += r.mastered || 0;
      g.due += r.due || 0;
      g.attempts += r.attempts || 0;
      g.passed += r.passed || 0;
      if (r.avg_stability !== null && r.avg_stability !== undefined && r.tried > 0) {
        g.stabSum += r.avg_stability * r.tried;
        g.stabCnt += r.tried;
      }
    }
    return [...map.values()].sort((a, b) => a.order - b.order);
  }

  _toggleAllStatsGroups() {
    const rows = this.statsData?.breakdown || [];
    const groups = this._buildOpeningChapterGroups(rows);
    if (!this.statsExpandedGroups) this.statsExpandedGroups = new Set();
    const allOpen = groups.length > 0 && groups.every((g) => this.statsExpandedGroups.has(g.key));
    if (allOpen) {
      this.statsExpandedGroups.clear();
    } else {
      for (const g of groups) this.statsExpandedGroups.add(g.key);
    }
    this.renderStats();
  }

  _renderGroupedOpeningChapters(booksBody, rows) {
    const groups = this._buildOpeningChapterGroups(rows);
    if (!this.statsExpandedGroups) {
      this.statsExpandedGroups = new Set();
      for (const g of groups) {
        if (g.tried > 0 || g.due > 0) this.statsExpandedGroups.add(g.key);
      }
    }
    const expBtn = document.getElementById("btn-ch-expand");
    if (expBtn) {
      const allOpen = groups.length > 0 && groups.every((g) => this.statsExpandedGroups.has(g.key));
      expBtn.textContent = allOpen ? "Collapse" : "Expand";
    }
    if (!groups.length) {
      const msg = this.statsChStartedOnly
        ? "No started chapters match this filter yet."
        : "No opening chapters match this filter.";
      booksBody.innerHTML = `<tr><td colspan="6" class="stats-empty">${msg}</td></tr>`;
      return;
    }

    const chevSvg = `<svg class="icon icon-xs" viewBox="0 0 24 24"><polyline points="9 6 15 12 9 18" stroke-width="2.4"/></svg>`;
    const chapterLookup = [];
    const familyLookup = [];
    const htmlParts = [];

    for (const g of groups) {
      const open = this.statsChStartedOnly || this.statsExpandedGroups.has(g.key);
      const hasAccG = g.attempts > 0;
      const accNum = hasAccG ? Math.round((100 * g.passed) / g.attempts) : null;
      const acc = hasAccG ? `${accNum}%` : "·";
      const accCls = !hasAccG ? "is-dim" : (accNum < 50 ? "warn" : "");
      const hasStabG = g.stabCnt > 0;
      const avgS = hasStabG ? `${(g.stabSum / g.stabCnt).toFixed(1)}d` : "·";
      const pct = g.total > 0 ? Math.min(100, Math.round((g.tried / g.total) * 100)) : 0;
      const progHtml = `<span class="prog-track"><span class="prog-fill op" style="width:${pct}%"></span></span>`;
      const sidePrefix = `<span class="grp-side">${g.side[0]} ·</span>`;
      htmlParts.push(`
        <tr class="stats-group-row ${open ? "expanded" : ""}" data-grp-key="${escapeHtml(g.key)}">
          <td>
            <span class="grp-chev">${chevSvg}</span>${sidePrefix}${escapeHtml(g.label)}<span class="grp-count">${g.items.length} ch</span>
          </td>
          <td class="num">${progHtml}<span class="${g.tried > 0 ? "val-strong" : "is-dim"}">${g.tried}/${g.total}</span></td>
          <td class="num ${g.mastered > 0 ? "mastered" : "is-dim"}">${g.mastered > 0 ? g.mastered : "·"}</td>
          <td class="num ${g.due > 0 ? "due-now" : "is-dim"}">${g.due > 0 ? g.due : "·"}</td>
          <td class="num ${accCls}">${acc}</td>
          <td class="num ${hasStabG ? "" : "is-dim"}">${avgS}</td>
        </tr>
      `);
      if (open) {
        // Chapters of one opening family sit under a row that filters the queue to all of them
        for (const [key, chapters] of this._statsFamilies(g.items)) {
          const inFam = chapters.length > 1;
          if (inFam) {
            const idx = familyLookup.length;
            familyLookup.push({ side: g.side, key });
            htmlParts.push(this._statsFamilyRow(idx, key, chapters));
          }
          for (const b of chapters) {
            const idx = chapterLookup.length;
            chapterLookup.push(b);
            const hasAccB = b.accuracy !== null && b.accuracy !== undefined;
            const bAcc = hasAccB ? `${b.accuracy.toFixed(0)}%` : "·";
            const bAccCls = !hasAccB ? "is-dim" : (b.accuracy < 50 ? "warn" : "");
            const hasStabB = b.avg_stability_text && b.avg_stability_text !== "—";
            const untouched = !(b.tried > 0 || b.due > 0);
            htmlParts.push(`
              <tr class="clickable-row stats-ch-row ${inFam ? "in-fam" : ""} ${untouched ? "is-untouched" : ""}" data-ch-idx="${idx}">
                <td title="${escapeHtml(b.db_label + " / " + b.chapter)}">${escapeHtml(b.chapter)}</td>
                <td class="num ${b.tried > 0 ? "" : "is-dim"}">${b.tried}/${b.total}</td>
                <td class="num ${b.mastered > 0 ? "mastered" : "is-dim"}">${b.mastered > 0 ? b.mastered : "·"}</td>
                <td class="num ${b.due > 0 ? "due-now" : "is-dim"}">${b.due > 0 ? b.due : "·"}</td>
                <td class="num ${bAccCls}">${bAcc}</td>
                <td class="num ${hasStabB ? "" : "is-dim"}">${hasStabB ? escapeHtml(b.avg_stability_text) : "·"}</td>
              </tr>
            `);
          }
        }
      }
    }

    booksBody.innerHTML = htmlParts.join("");
    booksBody.querySelectorAll("[data-grp-key]").forEach((tr) => {
      tr.addEventListener("click", () => {
        const key = tr.dataset.grpKey;
        if (this.statsExpandedGroups.has(key)) this.statsExpandedGroups.delete(key);
        else this.statsExpandedGroups.add(key);
        this.renderStats();
      });
    });
    booksBody.querySelectorAll("[data-ch-idx]").forEach((tr) => {
      tr.addEventListener("click", () => {
        const b = chapterLookup[parseInt(tr.dataset.chIdx, 10)];
        if (b) this._openOpeningsFiltered(b.side, b.chapter);
      });
    });
    booksBody.querySelectorAll("[data-fam-idx]").forEach((tr) => {
      tr.addEventListener("click", () => {
        const f = familyLookup[parseInt(tr.dataset.famIdx, 10)];
        if (f) this._openOpeningsFiltered(f.side, familyFilterValue(f.side, f.key));
      });
    });
  }

  // Both sides, or only your games as White or as Black, in the Lichess view
  setLichessSide(side) {
    if (!["all", "White", "Black"].includes(side)) return;
    this.lcSide = side;
    document.querySelectorAll(".scope-btn[data-lc-side]").forEach((b) => {
      b.classList.toggle("active", b.dataset.lcSide === side);
    });
    this._renderLichessStats();
  }

  // Games by Opening: your chapters grouped by opening family (a click opens the family's chapters),
  // under "As White" and "As Black" headings when both sides are shown. A family also counts the
  // games that reached it but left book before any one of its chapters ("Before a chapter"); the
  // last row of each side counts the games that left book before reaching any opening.
  _renderLichessOpenings(body, an, shortDate) {
    const side = this.lcSide || "all";
    const sides = side === "all" ? ["White", "Black"] : [side];
    if (!this._lcFamOpen) this._lcFamOpen = new Set();
    const chevSvg = `<svg class="icon icon-xs" viewBox="0 0 24 24"><polyline points="9 6 15 12 9 18" stroke-width="2.4"/></svg>`;
    const scoreCls = (score) => (score == null ? "is-dim" : score >= 60 ? "good" : score < 40 ? "warn" : "");
    const figures = (r) => `
        <td class="num val-strong">${r.games}</td>
        <td class="num ${r.avg_your_moves == null ? "is-dim" : ""}">${r.avg_your_moves == null ? "·" : r.avg_your_moves.toFixed(1)}</td>
        <td class="num ${scoreCls(r.score)}" title="${r.w} won · ${r.d} drawn · ${r.l} lost">${r.score == null ? "·" : `${r.score}%`}</td>
        <td class="num is-muted">${r.last ? escapeHtml(shortDate(r.last)) : "·"}</td>`;
    const chapters = [];
    const families = [];
    let html = "";
    for (const s of sides) {
      const tot = an.totals?.[s] || {};
      if (!tot.games && sides.length > 1) continue;
      if (sides.length > 1) {
        html += `<tr class="lc-side-head"><td colspan="5">As ${s}<span class="grp-count">${tot.games} game${tot.games === 1 ? "" : "s"}` +
          `${tot.score == null ? "" : ` · ${tot.score}%`}</span></td></tr>`;
      }
      // Families, most played first; each adds up its chapters
      const fams = new Map();
      for (const c of (an.chapters || []).filter((x) => x.side === s)) {
        const key = familyKey(c.chapter);
        if (!fams.has(key)) fams.set(key, { key, list: [], games: 0, w: 0, d: 0, l: 0, moves: 0, last: 0 });
        const f = fams.get(key);
        f.list.push(c);
        f.games += c.games;
        f.w += c.w;
        f.d += c.d;
        f.l += c.l;
        f.moves += c.avg_your_moves * c.games;
        f.last = Math.max(f.last, c.last);
      }
      for (const p of (an.families || []).filter((x) => x.side === s)) {
        if (!fams.has(p.family)) fams.set(p.family, { key: p.family, list: [], games: 0, w: 0, d: 0, l: 0, moves: 0, last: 0 });
        const f = fams.get(p.family);
        f.pre = p;
        f.games += p.games;
        f.w += p.w;
        f.d += p.d;
        f.l += p.l;
        f.moves += p.avg_your_moves * p.games;
        f.last = Math.max(f.last, p.last);
      }
      const chapterRow = (c, cls) => {
        chapters.push(c);
        return `<tr class="clickable-row ${cls}" data-lc-ch="${chapters.length - 1}" ` +
          `title="${escapeHtml(`${c.chapter}\nClick to show its lines`)}">
          <td><span class="src-name">${escapeHtml(c.chapter)}</span></td>${figures(c)}</tr>`;
      };
      for (const f of [...fams.values()].sort((a, b) => b.games - a.games || b.last - a.last)) {
        if (f.list.length === 1 && !f.pre) {
          html += chapterRow(f.list[0], "lc-solo");
          continue;
        }
        const key = `${s}::${f.key}`;
        const open = this._lcFamOpen.has(key);
        const row = {
          ...f, avg_your_moves: f.games ? f.moves / f.games : null,
          score: f.games ? Math.round((100 * (f.w + 0.5 * f.d)) / f.games) : null,
        };
        const reached = `${f.list.length} chapter${f.list.length === 1 ? "" : "s"} reached` +
          `${f.pre ? `, and ${f.pre.games} game${f.pre.games === 1 ? "" : "s"} left book before any one of them` : ""}`;
        html += `<tr class="stats-group-row lc-fam-row ${open ? "expanded" : ""}" data-lc-fam="${escapeHtml(key)}" ` +
          `title="${escapeHtml(`${f.key}: ${reached} · click to ${open ? "fold" : "show"} them`)}">
          <td><span class="grp-chev">${chevSvg}</span>${escapeHtml(f.key)}<span class="grp-count">${f.list.length} ch</span></td>
          ${figures(row)}</tr>`;
        if (open) {
          for (const c of [...f.list].sort((a, b) => b.games - a.games || b.last - a.last)) {
            html += chapterRow(c, "stats-ch-row in-fam");
          }
          if (f.pre) {
            families.push({ side: s, key: f.key });
            html += `<tr class="clickable-row stats-ch-row in-fam lc-pre-row" data-lc-pre="${families.length - 1}" ` +
              `title="${escapeHtml(`Games that reached the ${f.key} but left book before any one of its chapters\nClick to show its lines`)}">
              <td>Before a chapter</td>${figures(f.pre)}</tr>`;
          }
        }
      }
      const none = tot.no_chapter;
      if (none?.games) {
        html += `<tr class="lc-none-row" title="Games that left your repertoire before reaching any opening: ` +
          `see Where you left book and Where opponents left book">
          <td>Left book before any opening</td>${figures(none)}</tr>`;
      }
    }
    body.innerHTML = html || `<tr><td colspan="5" class="stats-empty">No games ${side === "all"
      ? "" : `as ${side} `}in this period.</td></tr>`;
    body.querySelectorAll("[data-lc-fam]").forEach((tr) => {
      tr.addEventListener("click", () => {
        const key = tr.dataset.lcFam;
        if (this._lcFamOpen.has(key)) this._lcFamOpen.delete(key);
        else this._lcFamOpen.add(key);
        this._renderLichessOpenings(body, an, shortDate);
      });
    });
    body.querySelectorAll("[data-lc-pre]").forEach((tr) => {
      const f = families[parseInt(tr.dataset.lcPre, 10)];
      tr.addEventListener("click", () => this._openOpeningsFiltered(f.side, familyFilterValue(f.side, f.key)));
    });
    body.querySelectorAll("[data-lc-ch]").forEach((tr) => {
      const c = chapters[parseInt(tr.dataset.lcCh, 10)];
      tr.addEventListener("click", () => this._openOpeningsFiltered(c.side, c.chapter));
    });
  }

  // The Lichess view's headline figures, for both sides or the one picked
  _renderLichessKpis(an) {
    const side = this.lcSide || "all";
    const t = an.totals?.[side] || {};
    const covered = t.covered || 0;
    const pct = (n) => (covered ? `${Math.round((100 * n) / covered)}%` : "");
    const share = (n) => (covered ? `${pct(n)} of games` : "");
    const card = (label, value, sub, tip, dim = false) => `<div class="kpi-card" title="${escapeHtml(tip)}">
        <div class="kpi-label">${label}</div>
        <div class="kpi-value ${dim ? "is-dim" : ""}">${value}</div>
        <div class="kpi-sub">${escapeHtml(sub)}</div>
      </div>`;
    const onSide = (r) => side === "all" || r.side === side;
    const topYou = (an.you || []).find(onSide);
    const topOpp = (an.opp || []).find(onSide);
    const all = an.totals?.all || {};
    const gamesSub = side === "all"
      ? `${an.totals?.White?.games || 0} as White · ${an.totals?.Black?.games || 0} as Black`
      : `${all.games ? Math.round((100 * (t.games || 0)) / all.games) : 0}% of your games`;
    document.getElementById("stats-kpi-grid").innerHTML = [
      card("Games", `${t.games || 0}`, gamesSub,
        `${t.games || 0} games in the period; ${covered} of them started in your repertoire`),
      card("Score", t.score == null ? "—" : `${t.score}%`, `${t.w || 0} won · ${t.d || 0} drawn · ${t.l || 0} lost`,
        "Your score in these games (a draw counts half)", t.score == null),
      card("Moves in Book", t.avg_your_moves == null ? "—" : t.avg_your_moves.toFixed(1), "your moves per game",
        "How many of your moves came from the repertoire before the game left it", t.avg_your_moves == null),
      card("You Left Book", `${t.you || 0}`, topYou ? `${pct(t.you || 0)} · most often ${topYou.move}` : share(0),
        "Games where you played a move that isn't in your repertoire", !t.you),
      card("Opponents Left Book", `${t.opp || 0}`, topOpp ? `${pct(t.opp || 0)} · most often ${topOpp.move}` : share(0),
        "Games where your opponent played a move your repertoire doesn't cover", !t.opp),
      card("Lines Played Out", `${t.end || 0}`, share(t.end || 0),
        "Games that stayed in book to the end of one of your lines", !t.end),
    ].join("");
  }

  // Go to Openings with the queue narrowed to one side and a chapter or family
  _openOpeningsFiltered(side, chapterFilter) {
    this.showPage("openings", true);
    document.getElementById("filter-db").value = side;
    this.refreshChapterOptions(chapterFilter);
    document.getElementById("filter-status").value = "all";
    this._persistFilters();
    this.rebuildQueueAndSelect(false);
  }

  // Chapter rows by opening family, in order of first appearance
  _statsFamilies(rows) {
    const families = new Map();
    for (const r of rows) {
      const key = familyKey(r.chapter);
      if (!families.has(key)) families.set(key, []);
      families.get(key).push(r);
    }
    return families;
  }

  _statsFamilyRow(idx, key, chapters) {
    const sum = (f) => chapters.reduce((n, r) => n + (r[f] || 0), 0);
    const total = sum("total"), tried = sum("tried"), mastered = sum("mastered"), due = sum("due");
    const attempts = sum("attempts"), passed = sum("passed");
    const acc = attempts > 0 ? Math.round((100 * passed) / attempts) : null;
    let stabSum = 0, stabCnt = 0;
    for (const r of chapters) {
      if (r.avg_stability !== null && r.avg_stability !== undefined && r.tried > 0) {
        stabSum += r.avg_stability * r.tried;
        stabCnt += r.tried;
      }
    }
    return `
      <tr class="clickable-row stats-fam-row" data-fam-idx="${idx}" title="Show the ${escapeHtml(key)} chapters in the queue">
        <td>${escapeHtml(key)}<span class="grp-count">${chapters.length} ch</span></td>
        <td class="num ${tried > 0 ? "" : "is-dim"}">${tried}/${total}</td>
        <td class="num ${mastered > 0 ? "mastered" : "is-dim"}">${mastered > 0 ? mastered : "·"}</td>
        <td class="num ${due > 0 ? "due-now" : "is-dim"}">${due > 0 ? due : "·"}</td>
        <td class="num ${acc === null ? "is-dim" : (acc < 50 ? "warn" : "")}">${acc === null ? "·" : `${acc}%`}</td>
        <td class="num ${stabCnt > 0 ? "" : "is-dim"}">${stabCnt > 0 ? `${(stabSum / stabCnt).toFixed(1)}d` : "·"}</td>
      </tr>
    `;
  }
});
