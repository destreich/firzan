/**
 * Firzan: Stats page: forecast, activity, maturity, difficulty, per-book/chapter breakdowns.
 */

// Heatmap colour: a fixed, continuous scale. Each stop is a review count and a theme colour
// (--hm-s1 to --hm-s5 in css/base.css); a day between two stops gets a mix of them, measured on a log
// scale so each doubling moves the colour about the same amount. From 250 a day it is the top colour.
// A busy day of 50-60 reviews sits a little past the middle stop, leaving room above it.
const HEATMAP_STOPS = [[1, "--hm-s1"], [15, "--hm-s2"], [40, "--hm-s3"], [100, "--hm-s4"], [250, "--hm-s5"]];
const HEATMAP_LEGEND_COUNTS = [1, 15, 40, 70, 100, 250];

const heatmapColor = (count) => scaleColor(HEATMAP_STOPS, count);

const UPNEXT_ROWS = 10;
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

// Use the host's study date even before the day boundary or on a remote device.
function upNextDayHeading(item) {
  if (item.day_offset === 0) return "Later today";
  if (item.day_offset === 1) return "Tomorrow";
  return new Date(item.date + "T12:00:00").toLocaleDateString([], {
    weekday: "short", month: "short", day: "numeric",
  });
}

function forecastDate(d) {
  const pretty = new Date(`${d.date}T12:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  return d.day_offset === 0 ? `Today · ${pretty}` : d.day_offset === 1 ? `Tomorrow · ${pretty}` : pretty;
}

function upcomingCount(item) {
  return item.day_count + (item.day_count === 1 ? " card" : " cards");
}

// A book's or chapter's cards by memory, strongest first; the empty part is not started yet
function startedCellHtml(name, items, noun, { tried, mastered, total }, numCls, hud = memoryHud(name, items, noun)) {
  const pct = (n) => Math.round((n / total) * 100);
  const tip = total > 0 ? `${tried}/${total} started (${pct(tried)}%) · ${mastered} mastered (${pct(mastered)}%)` : "";
  return `<td class="num" ${hudAttrs(hud, tip)}><span class="done-cell">${progBarHtml(memoryColors(items))}` +
    `<span class="done-nums ${tried > 0 ? numCls : "is-dim"}">${tried}/${total}</span></span></td>`;
}

// Each retry has its own deadline. Only combine regular reviews of the same chapter.
function groupUpcoming(upcoming) {
  const groups = [];
  for (const item of upcoming) {
    const group = groups.at(-1);
    const first = group?.[0];
    if (first && !first.retry && !item.retry && first.date === item.date &&
        first.kind === item.kind && first.db_label === item.db_label &&
        first.event === item.event && first.side === item.side) {
      group.push(item);
    } else {
      groups.push([item]);
    }
  }
  return groups;
}

mixinMethods(FirzanApp, class StatsMethods {
  // ------------------------------------------------------------- stats page
  setStatsScope(scope) {
    if (!["all", "exercises", "openings", "games", "lichess"].includes(scope)) return;
    document.querySelector(".stats-sheet").scrollTop = 0;
    document.getElementById("btn-drill-trouble").disabled = true;
    this.statsScope = scope;
    document.querySelectorAll(".scope-btn[data-stats-scope]").forEach((b) => {
      b.classList.toggle("active", b.dataset.statsScope === scope);
    });
    this.loadStats();
  }

  async loadStats() {
    const tok = (this._statsToken = (this._statsToken || 0) + 1);
    const scope = this.statsScope;
    try {
      const data = await apiGet(`/api/stats?scope=${encodeURIComponent(scope)}`);
      if (tok !== this._statsToken) return;
      this.statsData = data;
      this.renderStats();
    } catch (err) {
      if (tok !== this._statsToken) return;
      this.showToast(`Could not load stats: ${err.message}`, "bad");
    }
  }

  // A forecast column can be too narrow for "Today" / "Mon": fall back to shorter labels
  _fitForecastLabels() {
    const short = { Today: "Tdy" };
    document.querySelectorAll("#stats-forecast-chart .forecast-lbl").forEach((el) => {
      const full = el.dataset.fullLbl || el.textContent;
      el.dataset.fullLbl = full;
      el.textContent = full;
      if (el.scrollWidth <= el.clientWidth + 1) return;
      el.textContent = short[full] || full.slice(0, 2);
      if (el.scrollWidth > el.clientWidth + 1) el.textContent = full.slice(0, 1);
      el.closest(".forecast-col")?.setAttribute("aria-label", full);
    });
  }

  _drillRanked(ranking) {
    const top = this.statsData?.[ranking]?.[0];
    if (top) this._openStatsItem(top, ranking);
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
    // Every month the server sends is rendered; _fitActivityHeatmap shows as many of the latest
    // as fill the width, and sets the title
    const months = act.months || [];
    const hmEl = document.getElementById("stats-activity-heatmap");
    if (hmEl) {
      const bestDayCnt = Math.max(0, ...months.flatMap((m) =>
        (m.weeks || []).flatMap((w) => (w.days || []).filter((d) => d && !d.future).map((d) => d.count || 0))
      ));
      const fmtDay = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString([], {
        weekday: "short", month: "short", day: "numeric",
      });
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
            let hudAttr = "";
            if (!day.future) {
              const gm = day.gm_count || 0;
              const exC = day.ex_count || 0;
              const opC = day.op_count || 0;
              const split = (scope === "all" && day.count > 0)
                ? ` (${exC} ex, ${opC} op, ${gm} ${gm === 1 ? "game" : "games"})`
                : "";
              title = scope === "all"
                ? `${day.date}: ${day.count}${split}`
                : `${day.date}: ${day.count} ${unit(day.count)}`;
              const rows = [];
              const bar = [];
              if (scope === "all" && day.count > 0) {
                const exPct = Math.round((exC * 100) / day.count);
                const opPct = Math.round((opC * 100) / day.count);
                const gmPct = Math.max(0, 100 - exPct - opPct);
                if (exC > 0) {
                  bar.push({ pct: exPct, color: "var(--series-ex)" });
                  rows.push({ k: "Exercises", v: `${exC} (${exPct}%)`, cls: "series-ex" });
                }
                if (opC > 0) {
                  bar.push({ pct: opPct, color: "var(--series-op)" });
                  rows.push({ k: "Openings", v: `${opC} (${opPct}%)`, cls: "series-op" });
                }
                if (gm > 0) {
                  bar.push({ pct: gmPct, color: "var(--due-now)" });
                  rows.push({ k: "Games", v: `${gm}`, cls: "due" });
                }
              }
              const isPeak = day.count > 0 && day.count === bestDayCnt;
              hudAttr = ` data-hud="${encodeHud({
                title: fmtDay(day.date),
                badge: `${day.count} ${unit(day.count)}`,
                badgeCls: day.count > 0 ? "due" : "",
                bar,
                rows,
                footLeft: day.today ? "Today" : "",
                footRight: isPeak ? "Peak day" : "",
                footRightCls: isPeak ? "mastered" : "",
              })}"`;
            }
            const color = day.future ? "" : heatmapColor(day.count);
            const cls = [
              "hm-cell",
              color ? "" : "lv-0",
              day.today ? "today" : "",
              day.future ? "future" : "",
            ].filter(Boolean).join(" ");
            const style = color ? ` style="background:${color}"` : "";
            html += `<span class="${cls}"${style} title="${escapeHtml(title)}"${hudAttr}></span>`;
          }
        }
        html += `</div></div>`;
      }
      html += `</div>`;
      hmEl.innerHTML = html;
      this._fitActivityHeatmap();
      requestAnimationFrame(() => this._fitActivityHeatmap());
    }
  }

  // Fit the activity heatmap to its panel: as many of the latest months as fill the width, with
  // squares as big as the height allows. In the two-column layout the left column should show
  // every panel without scrolling, so when it overflows the squares shrink (and more months fit).
  _fitActivityHeatmap() {
    const wrap = document.getElementById("stats-activity-heatmap");
    const anki = wrap?.querySelector(".hm-anki");
    if (!wrap || !anki || !wrap.offsetParent) return;
    const availW = wrap.clientWidth - 6;
    if (availW <= 0) return;
    const groups = [...anki.querySelectorAll(".hm-month-group")];
    if (!groups.length) return;
    const colsOf = groups.map((g) => parseInt(g.querySelector(".hm-month-grid").style.getPropertyValue("--m-cols"), 10) || 5);
    const dowEl = anki.querySelector(".hm-dow-col");
    const dowW = dowEl ? Math.ceil(dowEl.getBoundingClientRect().width) : 28;
    // In rem, like everything around it: a fixed size would fill the room that zooming out frees
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const MAX_CELL = Math.round(rem * 0.85);
    const MIN_CELL = 6;

    const gapsFor = (cell) => ({
      cellGap: cell >= 16 ? 4 : cell >= 10 ? 3 : cell >= 7 ? 2 : 1,
      monthGap: Math.max(4, Math.min(14, Math.round(cell * 0.6))),
    });
    // Width of the latest n months at a given square size
    const widthOf = (n, cell) => {
      const { cellGap, monthGap } = gapsFor(cell);
      let w = dowW + 2;
      for (let i = groups.length - n; i < groups.length; i++) {
        w += monthGap + colsOf[i] * cell + (colsOf[i] - 1) * cellGap;
      }
      return w;
    };
    // The most months that fit at this square size, then the squares that fill the width exactly
    const layout = (cap) => {
      let n = 1;
      while (n < groups.length && widthOf(n + 1, cap) <= availW) n++;
      if (n < groups.length) n++; // one more month, squares a touch smaller, so the row is full
      let cell = cap;
      while (cell > MIN_CELL && widthOf(n, cell) > availW) cell--;
      while (cell < cap && widthOf(n, cell + 1) <= availW) cell++;
      return { n, cell };
    };
    const apply = ({ n, cell }) => {
      const { cellGap, monthGap } = gapsFor(cell);
      groups.forEach((g, i) => g.classList.toggle("hidden", i < groups.length - n));
      anki.style.setProperty("--hm-cell", `${cell}px`);
      anki.style.setProperty("--hm-gap", `${cellGap}px`);
      anki.style.setProperty("--hm-month-gap", `${monthGap}px`);
      anki.classList.toggle("is-compact", cell <= 10);
      const title = document.getElementById("stats-activity-title");
      if (title) title.textContent = `Activity · ${n} ${n === 1 ? "month" : "months"}`;
    };

    // Shrink the squares until the left column needs no scrolling (it only scrolls in the
    // two-column layout; stacked, the page scrolls and nothing needs to fit)
    const pane = wrap.closest(".stats-graphs-pane");
    const overflow = () => (pane ? Math.max(0, pane.scrollHeight - pane.clientHeight) : 0);
    const fitAll = (maxCell) => {
      let fit = layout(maxCell);
      apply(fit);
      for (let i = 0; i < 4; i++) {
        const excess = overflow();
        if (excess <= 0 || fit.cell <= MIN_CELL) break;
        fit = layout(Math.max(MIN_CELL, fit.cell - Math.ceil(excess / 7)));
        apply(fit);
      }
      return { cell: fit.cell, excess: overflow() };
    };
    // In a short window, or with the recall totals open above, the forecast and recent-form
    // bars pack tighter (is-tight) before the squares get tiny or the column has to scroll
    const TIGHT_BELOW = 9;
    const TIGHT_MAX = Math.min(12, MAX_CELL);
    pane?.classList.remove("is-tight");
    const loose = fitAll(MAX_CELL);
    if (pane && (loose.excess > 0 || loose.cell < TIGHT_BELOW)) {
      // Squares stop at TIGHT_MAX here so the space left over goes to the forecast's bars
      pane.classList.add("is-tight");
      const tight = fitAll(TIGHT_MAX);
      if (tight.excess > loose.excess || (tight.excess === loose.excess && tight.cell <= loose.cell)) {
        pane.classList.remove("is-tight");
        fitAll(MAX_CELL);
      }
    }
  }

  // Collapsible right-pane list sections on Stats (persisted in settings.json)
  _statsCollapsedSet() {
    const arr = this.state?.settings?.stats_collapsed;
    return new Set(Array.isArray(arr) ? arr : []);
  }

  _applyStatsCollapsed() {
    const collapsed = this._statsCollapsedSet();
    document.querySelectorAll("[data-stats-section]").forEach((sec) => {
      const key = sec.dataset.statsSection;
      const isCollapsed = collapsed.has(key);
      sec.classList.toggle("is-collapsed", isCollapsed);
      const btn = sec.querySelector(".stats-acc-toggle");
      if (btn) btn.setAttribute("aria-expanded", isCollapsed ? "false" : "true");
    });
  }

  toggleStatsSection(key) {
    if (!key) return;
    const set = this._statsCollapsedSet();
    if (set.has(key)) set.delete(key);
    else set.add(key);
    const next = [...set];
    if (this.state?.settings) this.state.settings.stats_collapsed = next;
    this._applyStatsCollapsed();
    // Any panel opening or closing changes the room the heatmap has
    requestAnimationFrame(() => this._fitActivityHeatmap());
    if (key === "forecast" && !set.has("forecast")) {
      requestAnimationFrame(() => this._fitForecastLabels());
    }
    if (this.state) {
      apiPost("/api/settings", { stats_collapsed: next }).catch(() => {});
    }
  }

  _syncStartedOnly() {
    const btn = document.getElementById("btn-ch-started");
    btn?.classList.toggle("active", this.statsChStartedOnly);
    btn?.setAttribute("aria-pressed", String(this.statsChStartedOnly));
  }

  _setStatsAccPill(key, text) {
    const el = document.getElementById(`stats-acc-pill-${key}`);
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("hidden", !text);
  }

  // The Games and Lichess views live in stats_games.js and stats_lichess.js.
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
    document.getElementById("stats-split-workspace")?.classList.toggle("hidden", lichess);
    document.getElementById("stats-ribbon").classList.toggle("hidden", lichess);
    document.getElementById("stats-meta-summary").title = "";
    const kpiGrid = document.getElementById("stats-kpi-grid");
    kpiGrid.classList.toggle("kpi-6", !games); // Games has four
    kpiGrid.classList.remove("hidden");
    this._applyStatsCollapsed();
    if (lichess) {
      this._stopUpNextTick();
      this._renderLichessStats();
      return;
    }
    this._renderInsights();
    if (games) {
      this._stopUpNextTick();
      this._renderGameStats(st);
      return;
    }
    const s = st.summary || {};

    const metaEl = document.getElementById("stats-meta-summary");
    if (scope === "all") {
      metaEl.textContent = `${s.ex_total || 0} exercises · ${s.op_total || 0} opening lines · ${s.tried || 0} started`;
    } else if (scope === "openings") {
      metaEl.textContent = `${s.total || 0} opening lines · ${s.tried || 0} started`;
    } else {
      metaEl.textContent = `${s.total || 0} exercises · ${s.tried || 0} started`;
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
    const prevAcc = act.prev_7d_pass_rate;
    let accDelta = "";
    if (hasPass7d && prevAcc !== null && prevAcc !== undefined) {
      const diffAcc = Math.round(pass7d - prevAcc);
      if (diffAcc !== 0) {
        const cls = diffAcc > 0 ? "kpi-delta up" : "kpi-delta down";
        accDelta = ` <span class="${cls}">${diffAcc > 0 ? "+" : "−"}${Math.abs(diffAcc)}</span>`;
      }
    }
    const retSub = hasPass7d
      ? `<span class="${passLow ? "sub-warn" : ""}">actual ${Math.round(pass7d)}%</span>${accDelta} · target ${targetRet}%`
      : (accLife !== null && accLife !== undefined
        ? `actual ${Math.round(accLife)}% · target ${targetRet}%`
        : `target ${targetRet}% · no reviews yet`);
    const retTip = hasRet
      ? "Predicted recall: the chance FSRS gives, averaged over every card you have started, that you'd solve it " +
        "if it were shown right now. Most items aren't due yet, so this is usually near or above target.\n" +
        "Actual: the share of reviews you passed in the last 7 days. Reviews happen when items are due, " +
        "when recall is lowest, so this runs lower than the prediction.\n" +
        `Lifetime pass rate: ${accLife != null ? Math.round(accLife) + "%" : "—"} (${st.total_passed || 0}/${st.total_attempts || 0})`
      : "Complete drills to measure FSRS recall retention";

    const pctTxt = (v) => (v === null || v === undefined ? "—" : `${Math.round(v)}%`);
    const retHud = {
      title: "Recall",
      badge: hasRet ? `${retTxt} predicted` : "No reviews yet",
      rows: hasRet ? [
        { k: "Passed, last 7 days", v: pctTxt(pass7d), cls: passLow ? "warn" : "" },
        { k: "Passed, 7 days before", v: pctTxt(prevAcc) },
        { k: "Passed, all time", v: accLife != null ? `${pctTxt(accLife)} (${st.total_passed || 0}/${st.total_attempts || 0})` : "—" },
        { k: "Target", v: `${targetRet}%` },
      ] : [],
      note: hasRet
        ? "Predicted is the average chance that you'd solve a card if it were shown now. Reviews come when that chance is lowest, so the share you pass runs lower. Hard counts as a pass here, but not in Clean recall below."
        : "Complete drills to measure it.",
    };

    // 2. Coverage (Started / Total + Mastered 21d+)
    const totalCnt = s.total || 0;
    const triedCnt = s.tried || 0;
    const masteredCnt = s.mastered || 0;
    const covPct = st.coverage_pct != null ? st.coverage_pct : (totalCnt > 0 ? (100 * triedCnt) / totalCnt : 0);
    const covTxt = totalCnt > 0 ? `${Math.round(covPct)}%` : "—";
    const covSub = `${triedCnt}/${totalCnt} · ${masteredCnt} mastered`;

    const covHud = {
      title: "Coverage",
      badge: `${covTxt} started`,
      rows: [
        { k: "Started", v: `${triedCnt} of ${totalCnt}` },
        { k: "Mastered", v: `${masteredCnt}`, cls: masteredCnt ? "mastered" : "is-dim" },
        { k: "New", v: `${s.new || 0}` },
        ...[["openings", "Openings", this.state?.openings], ["exercises", "Exercises", this.state?.exercises]].flatMap(([key, name, rows]) => {
          const finish = scope === "all" || scope === key ? this._finish(rows || []) : null;
          return finish ? [{ k: scope === "all" ? `${name} all started by` : "All started by", v: finish.text }] : [];
        }),
      ],
      note: "Mastered: memory of 21 days or more.",
    };

    // 3. Avg Stability (Mean + Median + cards struggling lately)
    const hasStab = st.avg_stability_text && st.avg_stability_text !== "—";
    const medStabTxt = st.median_stability_text && st.median_stability_text !== "—" ? st.median_stability_text : "—";
    const struggling = st.recent_form?.struggling || 0;
    const stabSub = hasStab ? `median ${medStabTxt} · ${struggling} struggling` : "no reviews yet";

    const stabHud = {
      title: "Memory",
      rows: hasStab ? [
        { k: "Average", v: st.avg_stability_text },
        { k: "Median", v: medStabTxt },
        { k: "Struggling lately", v: String(struggling) },
      ] : [],
      note: "How long until your chance of recalling a card falls to 90%, over every card you have started.",
    };

    // 4. Workload (Due Now + Next 7d + Leeches)
    const dueCnt = s.due || 0;
    const next7d = st.next_7d_due != null ? st.next_7d_due : 0;
    const leechCnt = st.leech_count || 0;
    const leechHtml = `<span class="${leechCnt > 0 ? "sub-bad" : ""}">${leechCnt} ${leechCnt === 1 ? "leech" : "leeches"}</span>`;
    const todayForecast = (st.forecast || []).find((d) => d.day_offset === 0);
    const laterToday = todayForecast ? Math.max(0, (todayForecast.count || 0) - dueCnt) : 0;
    const dueKinds = {};
    for (const x of [...(scope === "openings" ? [] : this.state?.exercises || []), ...(scope === "exercises" ? [] : this.state?.openings || [])]) {
      if (x.state === "due") dueKinds[this._kind(x)] = (dueKinds[this._kind(x)] || 0) + 1;
    }
    const dueTime = this._aboutTime(this._secondsFor(dueKinds));
    const workSub = [dueTime || (laterToday > 0 ? "" : leechHtml),
      laterToday > 0 ? `+${laterToday} later today` : `${next7d} next 7d`].filter(Boolean).join(" · ");

    const workHud = {
      title: "Workload",
      badge: `${dueCnt} due now`,
      badgeCls: dueCnt > 0 ? "due" : "",
      rows: [
        ...(dueTime ? [{ k: "Time for what's due", v: dueTime }] : []),
        { k: "Later today", v: `${laterToday}` },
        { k: "Next 7 days", v: `${next7d}` },
        { k: "Leeches", v: `${leechCnt}`, cls: leechCnt ? "bad" : "is-dim" },
        { k: "Lapses, all time", v: `${st.total_lapses || 0}` },
      ],
      note: "Today's bar in the forecast counts due now and later today.",
    };

    // 5. Next due: the soonest card that isn't due yet
    const upcoming = st.upcoming || [];
    const nowTs = Date.now() / 1000;
    const nextUp = upcoming[0];
    let nextHtml = `<div class="kpi-value is-dim">—</div><div class="kpi-sub">nothing scheduled</div>`;
    let nextTip = "No card is waiting to come due: drill some new ones to schedule them";
    if (nextUp?.retry) {
      nextHtml = `<div class="kpi-value" data-until="${nextUp.due}">${untilText(nextUp.due - nowTs)}</div>
        <div class="kpi-sub">Failed card retry</div>`;
      nextTip = "Time until your next failed card is ready to retry.";
    } else if (nextUp) {
      const day = upNextDayHeading(nextUp);
      nextHtml = `<div class="kpi-value">${upcomingCount(nextUp)}</div>
        <div class="kpi-sub">${escapeHtml(day)}</div>`;
      nextTip = "Upcoming reviews on the next scheduled study day.";
    }

    const nextHud = {
      title: "Next due",
      rows: (st.forecast || []).filter((d) => d.day_offset > 0 && d.count > 0).slice(0, 4)
        .map((d) => ({ k: forecastDate(d), v: `${d.count} card${d.count === 1 ? "" : "s"}` })),
      note: nextUp && !nextUp.retry ? "" : nextTip,
    };

    // 6. Momentum (Streak + Today + 7d Avg Pace)
    const momTip = `${act.studied_today ? "Reviewed today — streak active" : "Complete a drill today to extend your streak"} · Best streak: ${bestStreak}d · ${activeDays} active day${activeDays === 1 ? "" : "s"}`;
    const prev7d = act.prev_7d_reviews || 0;
    const rec7d = act.recent_7d_reviews || 0;
    let momDelta = "";
    if (prev7d >= 5) {
      const pctChg = Math.round(((rec7d - prev7d) / prev7d) * 100);
      if (pctChg !== 0) {
        const cls = pctChg > 0 ? "kpi-delta up" : "kpi-delta down";
        momDelta = ` <span class="${cls}">${pctChg > 0 ? "+" : "−"}${Math.abs(pctChg)}%</span>`;
      }
    }

    const momHud = {
      title: "Momentum",
      badge: act.studied_today ? "Reviewed today" : "Not yet today",
      badgeCls: act.studied_today ? "good" : "",
      rows: [
        { k: "Streak", v: `${curStreak}d` },
        { k: "Best streak", v: `${bestStreak}d` },
        { k: "Reviews, last 7 days", v: `${rec7d}` },
        { k: "Reviews, 7 days before", v: `${prev7d}` },
        { k: "Active days", v: `${activeDays}` },
      ],
      note: act.studied_today ? "" : "Complete a drill today to extend your streak.",
    };

    document.getElementById("stats-kpi-grid").innerHTML = `
      <div class="kpi-card" ${hudAttrs(retHud, retTip)}>
        <div class="kpi-label">Recall · predicted</div>
        <div class="kpi-value ${retCls}">${retTxt}</div>
        <div class="kpi-sub">${retSub}</div>
      </div>
      <div class="kpi-card" ${hudAttrs(covHud, `${triedCnt} started · ${masteredCnt} mastered (memory of 21 days or more) · ${s.new || 0} new`)}>
        <div class="kpi-label">Coverage</div>
        <div class="kpi-value ${triedCnt > 0 ? "" : "is-dim"}">${covTxt}</div>
        <div class="kpi-sub">${escapeHtml(covSub)}</div>
      </div>
      <div class="kpi-card" ${hudAttrs(stabHud, "Average memory of the cards you have started: how long until your chance of recalling one falls to 90%")}>
        <div class="kpi-label">Memory · average</div>
        <div class="kpi-value ${hasStab ? "" : "is-dim"}">${escapeHtml(st.avg_stability_text || "—")}</div>
        <div class="kpi-sub">${escapeHtml(stabSub)}</div>
      </div>
      <div class="kpi-card" ${hudAttrs(workHud, `${dueCnt} due now · ${laterToday} more come due later today (the forecast's Today bar counts both) · ${next7d} scheduled in the next 7 days · ${leechCnt} ${leechCnt === 1 ? "leech" : "leeches"} · ${st.total_lapses || 0} total lapses`)}>
        <div class="kpi-label">Workload</div>
        <div class="kpi-value ${dueCnt > 0 ? "" : "is-dim"}">${dueCnt} <span class="kpi-unit">due now</span></div>
        <div class="kpi-sub">${workSub}</div>
      </div>
      <div class="kpi-card" id="kpi-next-due" ${hudAttrs(nextHud, nextTip)}>
        <div class="kpi-label">Next due</div>
        ${nextHtml}
      </div>
      <div class="kpi-card" ${hudAttrs(momHud, momTip)}>
        <div class="kpi-label">Momentum</div>
        <div class="kpi-value ${curStreak > 0 ? "" : "is-dim"}">${curStreak}d</div>
        <div class="kpi-sub">${todayCnt} today · 7d avg ${avg7dTxt}${momDelta}</div>
      </div>
    `;

    this._renderActivity(act, scope);

    // 21-day forecast bar chart (stacked ex/op in 'all' mode)
    const forecast = st.forecast || [];
    const totalFc = forecast.reduce((acc, d) => acc + (d.count || 0), 0);
    document.getElementById("stats-forecast-total").textContent = `${totalFc} scheduled`;
    const legendEl = document.getElementById("stats-forecast-legend");
    if (legendEl) legendEl.classList.toggle("hidden", scope !== "all");

    const maxCnt = Math.max(1, ...forecast.map((d) => d.count || 0));
    const load7d = forecast.slice(0, 7).reduce((a, d) => a + (d.count || 0), 0);
    const chartEl = document.getElementById("stats-forecast-chart");
    chartEl.style.setProperty("--fc-days", String(forecast.length || 21));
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
      const fcRows = [];
      const fcBar = [];
      if (scope === "all" && cnt > 0) {
        const exC = d.ex_count || 0;
        const opC = d.op_count || 0;
        const exPct = Math.round((exC * 100) / cnt);
        const opPct = 100 - exPct;
        if (exC > 0) {
          fcBar.push({ pct: exPct, color: "var(--series-ex)" });
          fcRows.push({ k: "Exercises", v: `${exC} card${exC === 1 ? "" : "s"}`, cls: "series-ex" });
        }
        if (opC > 0) {
          fcBar.push({ pct: opPct, color: "var(--series-op)" });
          fcRows.push({ k: "Opening lines", v: `${opC} line${opC === 1 ? "" : "s"}`, cls: "series-op" });
        }
      } else if (cnt === 0) {
        fcRows.push({ k: "Scheduled", v: "None", cls: "is-dim" });
      }
      const shareTxt = cnt > 0
        ? (d.day_offset < 7 && load7d > 0
          ? `${Math.round((cnt * 100) / load7d)}% of 7d load`
          : totalFc > 0 ? `${Math.round((cnt * 100) / totalFc)}% of 21d load` : "")
        : "";
      const isPeak = cnt > 0 && cnt === maxCnt;
      const fcHud = encodeHud({
        title: forecastDate(d),
        badge: `${cnt} due`,
        badgeCls: cnt > 0 ? "due" : "",
        bar: fcBar,
        rows: fcRows,
        footLeft: shareTxt,
        footRight: isPeak ? "Peak day" : "",
        footRightCls: isPeak ? "warn" : "",
      });
      const weekSep = d.day_offset > 0 && d.day_offset % 7 === 0 ? " week-start" : "";
      return `<div class="forecast-col${weekSep}" title="${escapeHtml(tip)}" data-hud="${fcHud}">
        <span class="forecast-val ${cnt > 0 ? (d.day_offset === 0 ? "today" : "") : "zero"}">${cnt > 0 ? cnt : ""}</span>
        <div class="forecast-bar-wrap">${barHtml}</div>
        <span class="forecast-lbl ${d.day_offset === 0 ? "today" : ""}" data-full-lbl="${escapeHtml(shortLbl)}">${escapeHtml(shortLbl)}</span>
      </div>`;
    }).join("");
    this._fitForecastLabels();

    // Memory & Maturity panel (maturity funnel + recent form)
    const mat = st.maturity || { mastered: 0, young: 0, learning: 0, unseen: 0, total: 0 };
    const memMeta = document.getElementById("stats-memory-meta");
    if (memMeta) {
      const studied = (mat.mastered || 0) + (mat.young || 0) + (mat.learning || 0);
      memMeta.textContent = `${studied} started · ${mat.unseen || 0} new`;
    }
    const memBody = document.getElementById("stats-memory-body");
    if (memBody) {
      const mTot = Math.max(1, mat.total || 0);
      const pctOf = (v) => (v > 0 ? Math.max(1.5, (100 * v) / mTot) : 0);
      const mStages = [
        { key: "mastered", label: "Mastered", val: mat.mastered || 0, tip: "Memory of 21 days or more" },
        { key: "young", label: "Learned", val: mat.young || 0, tip: "Memory of 1 to 21 days" },
        { key: "learning", label: "Learning", val: mat.learning || 0, tip: "Memory under a day, or missed last time" },
        { key: "unseen", label: "New", val: mat.unseen || 0, tip: "Not started yet" },
      ];
      const studiedTot = (mat.mastered || 0) + (mat.young || 0) + (mat.learning || 0);
      // The Learned part shows its cards' own memory, from almost mastered to just learned
      const inScope = [...(scope === "openings" ? [] : this.state?.exercises || []),
        ...(scope === "exercises" ? [] : this.state?.openings || [])];
      const young = stripBackground(memoryColors(inScope.filter((ex) =>
        ex.state !== "retired" && ex.status === "solved" && !ex.mastered && ex.stability >= 1)));
      const stageHud = Object.fromEntries(mStages.map((x) => {
          const shareAll = Math.round((100 * x.val) / mTot);
          const mRows = [];
          if (x.key !== "unseen" && studiedTot > 0) {
            mRows.push({ k: "Share of started", v: `${Math.round((100 * x.val) / studiedTot)}% (${x.val}/${studiedTot})` });
          }
          return [x.key, encodeHud({
            title: `${x.label} cards`,
            badge: `${x.val} · ${shareAll}%`,
            badgeCls: x.key === "mastered" ? "mastered" : x.key === "young" ? "good" : x.key === "learning" ? "due" : "",
            rows: mRows,
            note: `${x.tip}.`,
          })];
        }));
      const barSegs = mStages
        .filter((x) => x.val > 0)
        .map((x) => {
          return `<span class="mat-seg ${x.key}" style="width:${pctOf(x.val).toFixed(2)}%${x.key === "young" ? `;background-image:${young}` : ""}" title="${x.label} (${x.tip}): ${x.val}" data-hud="${stageHud[x.key]}"></span>`;
        })
        .join("");

      // Recent form: how each studied card's last three reviews went (srs.recent_form)
      const form = st.recent_form || {};
      const forms = [
        { key: "struggling", label: "Struggling", rule: "missed last time, or 2 of the last 3 were Again or Hard" },
        { key: "settling", label: "Settling", rule: "in between, or fewer than 3 reviews so far" },
        { key: "steady", label: "Steady", rule: "the last 3 were all Good or Easy" },
      ].map((f) => ({ ...f, val: form[f.key] || 0 }));
      const formTotal = forms.reduce((n, f) => n + f.val, 0);
      const formMax = Math.max(1, ...forms.map((f) => f.val));
      const formBarsHtml = forms.map((f) => {
        const jump = f.key === "struggling" && f.val > 0;
        const hud = {
          title: `${f.label} cards`,
          badge: `${f.val} · ${Math.round((100 * f.val) / Math.max(1, formTotal))}%`,
          note: `${f.rule[0].toUpperCase()}${f.rule.slice(1)}.`,
          footLeft: `${formTotal} started cards`,
          footRight: jump ? "Click to drill" : "",
          footRightCls: jump ? "due" : "",
        };
        return `<div class="diff-row ${jump ? "clickable" : ""}" data-form="${f.key}" ${hudAttrs(hud, `${f.label}: ${f.val} (${f.rule})${jump ? " · click to drill them" : ""}`)}>
          <span class="diff-lbl">${f.label}</span>
          <div class="diff-track">${f.val ? `<div class="diff-bar ${f.key}" style="width:${Math.max(2, Math.round((100 * f.val) / formMax))}%"></div>` : ""}</div>
          <span class="diff-val ${f.val ? "" : "is-dim"}">${f.val}</span>
        </div>`;
      }).join("");

      memBody.innerHTML = `
        <div class="mat-block">
          <div class="mat-bar">${barSegs || '<span class="mat-seg unseen" style="width:100%"></span>'}</div>
          <div class="mat-legend">
            ${mStages.map((x) => `<span class="mat-item" title="${x.tip}" data-hud="${stageHud[x.key]}">
              <span class="mat-dot ${x.key}"></span>
              <span class="mat-name">${x.label}</span>
              <span class="mat-num ${x.val > 0 ? "" : "is-dim"}">${x.val}</span>
            </span>`).join("")}
          </div>
        </div>
        <div class="diff-block">
          <div class="diff-head">
            <span class="diff-title">Recent form</span>
            <span class="diff-meta">last 3 reviews</span>
          </div>
          <div class="diff-chart">${formBarsHtml}</div>
        </div>
      `;
      memBody.querySelector('.clickable[data-form="struggling"]')
        ?.addEventListener("click", () => this._drillStruggling(inScope));
    }

    // Breakdown table (Books + Repertoires | Books | Opening Chapters)
    const bdTitle = document.getElementById("stats-breakdown-title");
    const bdMeta = document.getElementById("stats-breakdown-meta");
    const bdCol = document.getElementById("stats-breakdown-col");
    const bdControls = document.getElementById("stats-bd-controls");
    if (bdControls) bdControls.classList.toggle("hidden", scope !== "openings");

    if (scope === "openings") {
      bdTitle.textContent = "Progress by chapter";
      if (bdMeta) bdMeta.textContent = "";
      bdCol.textContent = "Chapter";
    } else if (scope === "exercises") {
      bdTitle.textContent = "Books";
      if (bdMeta) bdMeta.textContent = "Click a book to drill it";
      bdCol.textContent = "Book";
    } else {
      bdTitle.textContent = "Books & repertoires";
      if (bdMeta) bdMeta.textContent = "Click a source to drill it";
      bdCol.textContent = "Source";
    }

    const booksBody = document.getElementById("stats-books-body");
    const rows = st.breakdown || st.books || [];
    if (!rows.length) {
      booksBody.innerHTML = `<tr><td colspan="6" class="stats-empty">No books yet.</td></tr>`;
    } else if (scope === "openings") {
      this._renderGroupedOpeningChapters(booksBody, rows);
    } else {
      booksBody.innerHTML = rows.map((b, idx) => {
        const hasAccB = b.accuracy !== null && b.accuracy !== undefined;
        const acc = hasAccB ? `${b.accuracy.toFixed(0)}%` : "·";
        const accCls = dcAccClass(b.accuracy);
        const isRep = b.kind === "repertoire";
        const dot = scope === "all"
          ? `<span class="kind-dot ${isRep ? "op" : "ex"}" title="${isRep ? "Opening repertoire" : "Exercise book"}"></span>`
          : "";
        const bookItems = (isRep ? this.state?.openings : this.state?.exercises) || [];
        const inBook = bookItems.filter((e) => e.db_name === b.db_name);
        const noun = isRep ? "line" : "exercise";
        const startedHtml = startedCellHtml(b.db_label, inBook, noun, b, "val-strong",
          this._memoryHudFinish(b.db_label, inBook, noun, { shared: true }));
        const hoverCta = `<span class="row-hover-cta" aria-hidden="true">${b.due > 0 ? "Drill due →" : "Drill →"}</span>`;
        const hasStabB = b.avg_stability_text && b.avg_stability_text !== "—";
        const stabClsB = hasStabB ? dcStabClass(b.avg_stability) : "is-dim";
        return `<tr class="clickable-row ${b.tried === 0 ? "is-untouched" : ""}" data-bd-idx="${idx}">
          <td title="${escapeHtml(b.db_label)}"><span class="src-cell">${dot}<span class="src-name">${escapeHtml(b.db_label)}</span>${hoverCta}</span></td>
          ${startedHtml}
          <td class="num ${b.mastered > 0 ? "mastered" : "is-dim"}">${b.mastered > 0 ? b.mastered : "·"}</td>
          <td class="num ${b.due > 0 ? "due-now" : "is-dim"}">${b.due > 0 ? b.due : "·"}</td>
          <td class="num ${accCls}">${acc}</td>
          <td class="num ${stabClsB}">${hasStabB ? escapeHtml(b.avg_stability_text) : "·"}</td>
        </tr>`;
      }).join("");
      booksBody.querySelectorAll("[data-bd-idx]").forEach((tr) => {
        tr.addEventListener("click", () => {
          const b = rows[parseInt(tr.dataset.bdIdx, 10)];
          if (!b) return;
          if (b.kind === "repertoire") {
            this.showPage("openings", true);
            const sideVal = (b.side === "White" || b.side === "Black") ? b.side : "__all__";
            document.getElementById("filter-db").value = sideVal;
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

    this._setStatsAccPill("progress", s.total ? `${s.tried || 0} / ${s.total}` : "");
    this._troubleLists = {
      hardest: { items: st.hardest || [], count: st.hardest_count ?? (st.hardest || []).length },
      leeches: { items: st.leeches || [], count: leechCnt },
    };
    this._renderTroubleCards(scope);
    this._renderUpNext(st, scope);
  }

  // Trouble cards: the hardest cards (most Again and Hard lately) or the leeches (most lapses), one list
  // with a switch between the two; "Drill these" opens the shown list in order
  setTroubleList(ranking) {
    if (!["hardest", "leeches"].includes(ranking)) return;
    this.statsTrouble = ranking;
    this._renderTroubleCards(this.statsData?.scope || this.statsScope);
  }

  _renderTroubleCards(scope) {
    const ranking = this.statsTrouble === "leeches" ? "leeches" : "hardest";
    document.querySelectorAll("#stats-trouble-sort [data-trouble]").forEach((b) => {
      const on = b.dataset.trouble === ranking;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    const { items = [], count = 0 } = this._troubleLists?.[ranking] || {};
    this._renderRankedTable(ranking, items, scope, count);
  }

  _renderRankedTable(ranking, items, scope, count = items.length) {
    const body = document.getElementById("stats-trouble-body");
    const empty = ranking === "leeches"
      ? "No leeches. A card qualifies after two lapses, or after one if its difficulty is 8.2 or more out of 10."
      : "None. A card is listed while its last five reviews include an Again or a Hard.";
    document.getElementById("btn-drill-trouble").disabled = !items.length;
    // One Again or Hard is enough for the Hardest list, so how many there are says little
    this._setStatsAccPill("trouble", count <= items.length ? String(count)
      : `Top ${items.length}${ranking === "leeches" ? ` of ${count}` : ""}`);
    if (!items.length) {
      body.innerHTML = `<tr><td colspan="5" class="stats-empty">${empty}</td></tr>`;
      return;
    }
    body.innerHTML = items.map((item, idx) => {
      const sub = [item.event, item.ref].filter(Boolean).join(" · ");
      const posHtml = this._statsItemPosHtml(item, scope);
      const laps = item.lapses || 0;
      const lapCls = dcLapseClass(laps);
      const dueTxt = item.due_text || "·";
      const dueSoon = /^(now|due)$/i.test(dueTxt) || /min\b/i.test(dueTxt);
      const hasStab = item.stability_text && item.stability_text !== "—";
      const stabTxt = hasStab ? item.stability_text : "·";
      const stabCls = hasStab ? dcStabClass(item.stability, item.mastered) : "is-dim";
      const histHtml = recentPipsHtml(item.recent_ratings, { withTitle: false });
      const card = `data-hud="@card" data-hud-wait`;
      return `<tr class="clickable-row" data-hard-idx="${idx}" data-card-id="${escapeHtml(item.id)}">
        <td title="${escapeHtml(item.db_label + " / " + sub)}">${posHtml}</td>
        <td class="num col-hist" ${card}>${histHtml}</td>
        <td class="num ${lapCls}" ${card}>${laps > 0 ? laps : "·"}</td>
        <td class="num ${stabCls}" ${card}>${escapeHtml(stabTxt)}</td>
        <td class="num ${dueSoon ? "due-now" : (dueTxt === "·" ? "is-dim" : "")}">${escapeHtml(dueTxt)}</td>
      </tr>`;
    }).join("");
    body.querySelectorAll("[data-hard-idx]").forEach((tr) => {
      tr.addEventListener("click", () => this._openStatsItem(items[Number(tr.dataset.hardIdx)], ranking));
    });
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

  // From the Struggling bar: those cards in Hardest first order, starting with the hardest. Under All
  // that opens the page the hardest one is on.
  _drillStruggling(rows) {
    const cards = rows.filter((r) => r.form === "struggling" && r.state !== "retired");
    this._openStatsItem(this._sortQueue(cards, "hardest")[0], "struggling");
  }

  // Open a card from a Stats table on its trainer page, with the filters cleared so it is in the list
  _openStatsItem(item, ranking = null) {
    if (!item) return;
    const isOp = item.kind === "opening";
    const sourceArr = isOp ? (this.state?.openings || []) : (this.state?.exercises || []);
    const row = sourceArr.find((e) => e.id === item.id);
    if (!row) return;
    this.showPage(isOp ? "openings" : "drills", true);
    document.getElementById("queue-search").value = "";
    document.getElementById("filter-db").value = "__all__";
    this.refreshChapterOptions();
    document.getElementById("filter-chapter").value = "__all__";
    document.getElementById("filter-status").value = "all";
    if (ranking) {
      document.getElementById("filter-hide-retired").checked = true;
      document.getElementById("filter-status").value = ranking === "hardest" ? "all" : ranking;
      document.getElementById("filter-order").value = "hardest";
    }
    this._statsReturn = true;
    this.filtered = this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();
    this.loadExercise(row);
  }

  // Up Next: what's due now, then the cards that come due next, by day
  _renderUpNext(st, scope) {
    const body = document.getElementById("stats-upnext-body");
    const metaEl = document.getElementById("stats-upnext-meta");
    const s = st.summary || {};
    const nowTs = Date.now() / 1000;
    const upcoming = st.upcoming || [];
    const forecast = st.forecast || [];
    const dueNow = s.due || 0;
    const laterToday = Math.max(0, ((forecast[0] || {}).count || 0) - dueNow);
    metaEl.textContent = upcoming.length ? "Click a position to drill early" : "";
    const upPill = dueNow > 0 && laterToday > 0
      ? `${dueNow} due · +${laterToday} today`
      : dueNow > 0 ? `${dueNow} due`
        : laterToday > 0 ? `${laterToday} today`
          : upcoming.length ? upNextDayHeading(upcoming[0]) : "";
    this._setStatsAccPill("upnext", upPill);

    const groups = groupUpcoming(upcoming);
    const shown = groups.slice(0, UPNEXT_ROWS);
    const rows = [];
    if (dueNow > 0) {
      rows.push(`<tr class="clickable-row" data-upnext-now="1" title="Review the cards due now">
        <td><span class="src-name">${dueNow} due now</span> <span class="stats-row-sub">· review them</span></td>
      </tr>`);
    }
    let lastOff = -1;
    let displayed = 0;
    shown.forEach((items, idx) => {
      const item = items[0];
      if (item.day_offset !== lastOff) {
        rows.push(`<tr class="upnext-day"><td>${escapeHtml(upNextDayHeading(item))} · ${upcomingCount(item)}</td></tr>`);
        lastOff = item.day_offset;
        displayed = 0;
      }
      displayed += items.length;
      const retry = item.retry
        ? `<span class="upnext-retry">Retry in <span data-until="${item.due}">${untilText(item.due - nowTs)}</span></span>`
        : "";
      rows.push(`<tr class="clickable-row" data-upnext-idx="${idx}">
        <td>${retry}${this._statsItemPosHtml(item, scope, items.length)}</td>
      </tr>`);
    });
    if (shown.length) {
      const rest = shown.at(-1)[0].day_count - displayed;
      if (rest > 0) rows.push(`<tr class="upnext-more"><td>+${rest} more</td></tr>`);
    }
    if (!rows.length) {
      rows.push(`<tr><td class="stats-empty">Nothing scheduled. Review a card to see it here.</td></tr>`);
    }
    body.innerHTML = rows.join("");


    body.querySelector("[data-upnext-now]")?.addEventListener("click", () => {
      const toOpenings = scope === "openings" || (scope === "all" && !(s.ex_due > 0));
      this.showPage(toOpenings ? "openings" : "drills");
      this.reviewDue("due");
    });
    body.querySelectorAll("[data-upnext-idx]").forEach((tr) => {
      tr.addEventListener("click", () => this._openStatsItem(shown[Number(tr.dataset.upnextIdx)][0]));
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

  // Group opening chapters by Side -> Opening Family (matching Stats -> Lichess 1:1)
  _buildOpeningFamilyGroups(rows) {
    const filtered = rows.filter((r) => {
      if (this.statsChSide !== "all" && r.side !== this.statsChSide) return false;
      if (this.statsChStartedOnly && !(r.tried > 0 || r.due > 0)) return false;
      return true;
    });
    const sides = this.statsChSide === "all" ? ["White", "Black"] : [this.statsChSide];
    const result = [];
    for (const side of sides) {
      const sideRows = filtered.filter((r) => r.side === side);
      if (!sideRows.length) continue;
      const fams = new Map();
      for (const r of sideRows) {
        const fam = familyKey(r.chapter);
        if (!fams.has(fam)) {
          fams.set(fam, {
            key: `${side}::${fam}`, side, fam, items: [],
            total: 0, tried: 0, mastered: 0, due: 0, attempts: 0, passed: 0, stabSum: 0, stabCnt: 0,
          });
        }
        const g = fams.get(fam);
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
      const total = sideRows.reduce((n, r) => n + (r.total || 0), 0);
      const tried = sideRows.reduce((n, r) => n + (r.tried || 0), 0);
      result.push({ side, total, tried, families: [...fams.values()] });
    }
    return result;
  }

  _toggleAllStatsGroups() {
    const rows = this.statsData?.breakdown || [];
    const multi = this._buildOpeningFamilyGroups(rows)
      .flatMap((s) => s.families)
      .filter((f) => f.items.length > 1);
    if (!this.statsExpandedGroups) this.statsExpandedGroups = new Set();
    const allOpen = multi.length > 0 && multi.every((g) => this.statsExpandedGroups.has(g.key));
    if (allOpen) {
      this.statsExpandedGroups.clear();
    } else {
      for (const g of multi) this.statsExpandedGroups.add(g.key);
    }
    this.renderStats();
  }

  _renderGroupedOpeningChapters(booksBody, rows) {
    const sideGroups = this._buildOpeningFamilyGroups(rows);
    const multiFams = sideGroups.flatMap((s) => s.families).filter((f) => f.items.length > 1);
    if (!this.statsExpandedGroups) {
      this.statsExpandedGroups = new Set();
      for (const f of multiFams) {
        if (f.tried > 0 || f.due > 0) this.statsExpandedGroups.add(f.key);
      }
    }
    const expBtn = document.getElementById("btn-ch-expand");
    if (expBtn) {
      const allOpen = multiFams.length > 0 && multiFams.every((f) => this.statsExpandedGroups.has(f.key));
      expBtn.textContent = allOpen ? "Collapse all" : "Expand all";
      expBtn.classList.toggle("hidden", multiFams.length === 0);
    }
    if (!sideGroups.length) {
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
    const showSideHeaders = this.statsChSide === "all" && sideGroups.length > 1;

    const chapterLines = new Map();
    const chapterKey = (side, chapter) => `${side}\u0000${chapter || ""}`;
    for (const line of this.state?.openings || []) {
      const key = chapterKey(line.side, line.chapter);
      if (!chapterLines.has(key)) chapterLines.set(key, []);
      chapterLines.get(key).push(line);
    }
    const linesOf = (b) => chapterLines.get(chapterKey(b.side, b.chapter)) || [];

    const chapterRowHtml = (b, inFam) => {
      const idx = chapterLookup.length;
      chapterLookup.push(b);
      const hasAccB = b.accuracy !== null && b.accuracy !== undefined;
      const bAcc = hasAccB ? `${b.accuracy.toFixed(0)}%` : "·";
      const bAccCls = dcAccClass(b.accuracy);
      const hasStabB = b.avg_stability_text && b.avg_stability_text !== "—";
      const bStabCls = hasStabB ? dcStabClass(b.avg_stability) : "is-dim";
      const untouched = !(b.tried > 0 || b.due > 0);
      return `
        <tr class="clickable-row stats-ch-row ${inFam ? "in-fam" : ""} ${untouched ? "is-untouched" : ""}" data-ch-idx="${idx}">
          <td title="${escapeHtml(b.db_label + " / " + b.chapter)}">${escapeHtml(b.chapter)}</td>
          ${startedCellHtml(b.chapter, linesOf(b), "line", b, "")}
          <td class="num ${b.mastered > 0 ? "mastered" : "is-dim"}">${b.mastered > 0 ? b.mastered : "·"}</td>
          <td class="num ${b.due > 0 ? "due-now" : "is-dim"}">${b.due > 0 ? b.due : "·"}</td>
          <td class="num ${bAccCls}">${bAcc}</td>
          <td class="num ${bStabCls}">${hasStabB ? escapeHtml(b.avg_stability_text) : "·"}</td>
        </tr>`;
    };

    for (const sg of sideGroups) {
      if (showSideHeaders) {
        htmlParts.push(`<tr class="lc-side-head"><td colspan="6">As ${sg.side}<span class="grp-count">${sg.tried}/${sg.total} started</span></td></tr>`);
      }
      for (const f of sg.families) {
        if (f.items.length === 1) {
          htmlParts.push(chapterRowHtml(f.items[0], false));
          continue;
        }
        const open = this.statsExpandedGroups.has(f.key);
        const famIdx = familyLookup.length;
        familyLookup.push({ side: f.side, key: f.fam });
        const hasAcc = f.attempts > 0;
        const accNum = hasAcc ? Math.round((100 * f.passed) / f.attempts) : null;
        const acc = hasAcc ? `${accNum}%` : "·";
        const accCls = dcAccClass(accNum);
        const hasStab = f.stabCnt > 0;
        const avgStabVal = hasStab ? (f.stabSum / f.stabCnt) : null;
        const avgS = hasStab ? formatStability(avgStabVal) : "·";
        const fStabCls = hasStab ? dcStabClass(avgStabVal) : "is-dim";
        htmlParts.push(`
          <tr class="stats-group-row stats-fam-row ${open ? "expanded" : ""}" data-grp-key="${escapeHtml(f.key)}"
              title="${escapeHtml(`${f.fam}: ${f.items.length} chapters · click to ${open ? "collapse" : "expand"}`)}">
            <td>
              <span class="grp-chev">${chevSvg}</span><span class="src-name">${escapeHtml(f.fam)}</span><span class="grp-count">${f.items.length} ch</span><button type="button" class="stats-fam-drill" data-fam-idx="${famIdx}" title="Filter Openings queue to all ${f.items.length} ${escapeHtml(f.fam)} chapters">Drill</button>
            </td>
            ${startedCellHtml(f.fam, f.items.flatMap(linesOf), "line", f, "val-strong")}
            <td class="num ${f.mastered > 0 ? "mastered" : "is-dim"}">${f.mastered > 0 ? f.mastered : "·"}</td>
            <td class="num ${f.due > 0 ? "due-now" : "is-dim"}">${f.due > 0 ? f.due : "·"}</td>
            <td class="num ${accCls}">${acc}</td>
            <td class="num ${fStabCls}">${avgS}</td>
          </tr>
        `);
        if (open) {
          for (const b of f.items) {
            htmlParts.push(chapterRowHtml(b, true));
          }
        }
      }
    }

    booksBody.innerHTML = htmlParts.join("");
    booksBody.querySelectorAll("[data-grp-key]").forEach((tr) => {
      tr.addEventListener("click", (e) => {
        if (e.target.closest("[data-fam-idx]")) return;
        const key = tr.dataset.grpKey;
        if (this.statsExpandedGroups.has(key)) this.statsExpandedGroups.delete(key);
        else this.statsExpandedGroups.add(key);
        this.renderStats();
      });
    });
    booksBody.querySelectorAll("[data-fam-idx]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const f = familyLookup[parseInt(btn.dataset.famIdx, 10)];
        if (f) this._openOpeningsFiltered(f.side, familyFilterValue(f.side, f.key));
      });
    });
    booksBody.querySelectorAll("[data-ch-idx]").forEach((tr) => {
      tr.addEventListener("click", () => {
        const b = chapterLookup[parseInt(tr.dataset.chIdx, 10)];
        if (b) this._openOpeningsFiltered(b.side, b.chapter);
      });
    });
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
});
