/**
 * Firzan: Stats page — Your Lichess games view.
 */

// What each situation tag of a blunder means (blunders.classify_situation)
const SITUATION_HELP = {
  "Equal / sharp": "The game was about level: you were less than 2 pawns ahead and less than 1 behind.",
  "Conversion (+2+)": "You were at least 2 pawns ahead, and let some of it slip.",
  Defense: "You were already at least 1 pawn behind.",
  "Missed mate": "You had a forced mate and played something else.",
  "Allowed mate": "Your move let the opponent force mate.",
};

mixinMethods(FirzanApp, class StatsLichessMethods {
  // Both sides, or only your games as White or as Black, in the Lichess view
  setLichessSide(side) {
    if (!["all", "White", "Black"].includes(side)) return;
    this.lcSide = side;
    this._lcRecentLimit = 20;
    document.querySelectorAll(".scope-btn[data-lc-side]").forEach((b) => {
      b.classList.toggle("active", b.dataset.lcSide === side);
    });
    this._renderLichessStats();
  }

  setLichessFilter(filter) {
    if (!["all", "you", "opp", "offbook", "rapid", "classical"].includes(filter)) return;
    this.lcFilter = filter;
    this._lcRecentLimit = 20;
    document.querySelectorAll(".scope-btn[data-lc-filter]").forEach((b) => {
      b.classList.toggle("active", b.dataset.lcFilter === filter);
    });
    this._renderLichessStats();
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

    this._renderInsights();
    this._renderLichessBlundersBar(lc, this.statsData?.lichess?.blunder_phases);

    let msg = "";
    if (!lc.enabled) {
      msg = `Add your Lichess username in <button type="button" class="stats-inline-btn" title="Configure your Lichess username and game imports." data-lc-settings>Settings</button> ` +
        "to see which of your lines you reach in your games.";
    } else if (!an?.games && lc.state === "fetching") {
      msg = `Fetching your games from Lichess… ${lc.fetched || 0} so far`;
    } else if (!an?.games && lc.state === "error") {
      msg = escapeHtml(lc.error || "Could not fetch your Lichess games.");
    } else if (!an?.games) {
      msg = `No games in this period. You can change the period and the game speeds in ` +
        `<button type="button" class="stats-inline-btn" title="Configure your Lichess username and game imports." data-lc-settings>Settings</button>.`;
    }
    document.getElementById("stats-lc-side").classList.toggle("hidden", Boolean(msg));
    document.getElementById("stats-kpi-grid").classList.toggle("hidden", Boolean(msg));
    document.getElementById("stats-lc-sides").classList.toggle("hidden", Boolean(msg));
    if (msg) {
      meta.textContent = lc.enabled ? `Lichess: ${lc.username || this.state?.settings?.lichess_username || ""}` : "";
      chBody.innerHTML = `<tr><td colspan="8" class="stats-empty lc-empty">${msg}</td></tr>`;
      chBody.querySelectorAll("[data-lc-settings]").forEach((b) => {
        b.addEventListener("click", () => this.openSettings("lichess"));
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
    this._renderLichessRecent(an, shortDate);
  }

  _renderLichessRecent(an, shortDate) {
    const body = document.getElementById("stats-lc-recent");
    if (!body) return;
    const side = this.lcSide || "all";
    const filter = this.lcFilter || "all";
    const limit = this._lcRecentLimit || 20;
    document.querySelectorAll(".scope-btn[data-lc-filter]").forEach((b) => {
      b.classList.toggle("active", b.dataset.lcFilter === filter);
    });

    const allRecent = (an.recent || []).filter((r) => side === "all" || r.side === side);
    const filtered = allRecent.filter((r) => {
      if (filter === "you") return r.outcome === "you";
      if (filter === "opp") return r.outcome === "opp";
      if (filter === "offbook") return !r.in_book;
      if (filter === "rapid" || filter === "classical") return r.speed === filter;
      return true;
    });

    if (!filtered.length) {
      const emptyMsg = !allRecent.length
        ? `No games ${side === "all" ? "" : `as ${side} `}in this period.`
        : filter === "you" ? "No games where you left book."
          : filter === "opp" ? "No games where opponents left book."
            : filter === "rapid" || filter === "classical" ? `No ${filter} games in this period.`
              : "Every game matched your repertoire.";
      body.innerHTML = `<tr><td colspan="3" class="stats-empty">${emptyMsg}</td></tr>`;
      return;
    }

    const drillIcon = `<svg class="icon icon-sm" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/></svg>`;
    const extIcon = `<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M15 3h6v6"/><path d="M10 14 21 3"/>` +
      `<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>`;
    const addIcon = `<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>`;
    const savedIcon = `<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
    const resLabel = { w: "W", d: "D", l: "L" };
    const resWord = { w: "Won", d: "Drawn", l: "Lost" };

    const shown = filtered.slice(0, limit);
    const rowsHtml = shown.map((r, idx) => {
      const colorCls = r.side === "White" ? "is-white" : "is-black";
      const res = resLabel[r.res] || "D";
      const resCls = `is-${r.res || "d"}`;
      const openingHtml = r.in_book
        ? `<span class="lc-opening">${escapeHtml(r.chapter || r.family)}</span>`
        : `<span class="lc-offbook-badge">Not in book</span>` +
          (r.opening_moves ? `<span class="lc-offbook-moves">${escapeHtml(r.opening_moves)}</span>` : "");

      const metaParts = [];
      if (r.opp) metaParts.push(`vs ${escapeHtml(r.opp)}`);
      if (r.speed) metaParts.push(escapeHtml(r.speed));
      if (r.t) metaParts.push(escapeHtml(shortDate(r.t)));
      const phSuffix = r.blunder_phases?.length ? ` · ${escapeHtml(r.blunder_phases.join(" / "))}` : "";
      const blunderText = `${r.blunder_count} blunder${r.blunder_count === 1 ? "" : "s"}${phSuffix}`;
      const blunderBtn = r.blunder_card_id
        ? `<button type="button" class="lc-blunder-btn" data-blunder-id="${escapeHtml(r.blunder_card_id)}" ` +
          `title="Drill the card from this game in Drills">${blunderText}</button>`
        : r.blunder_count > 0
          ? `<span class="lc-blunder-btn is-plain" title="No clear lesson for a card here: no single best move that wins something concrete">${blunderText}</span>`
        : "";
      const metaHtml = `<div class="lc-game-meta">${metaParts.join(" · ")}${blunderBtn}</div>`;

      let divTop;
      let divSub = "";
      if (r.outcome === "you") {
        divTop = `<span class="lc-who is-you">You</span><span class="lc-move">${escapeHtml(r.div_move)}</span>`;
        if (r.book_moves?.length) {
          divSub = `<div class="lc-div-sub">book: ${escapeHtml(r.book_moves.join(", "))}</div>`;
        }
      } else if (r.outcome === "opp") {
        divTop = `<span class="lc-who is-opp">They</span><span class="lc-move">${escapeHtml(r.div_move)}</span>`;
        if (r.your_moves > 0) {
          divSub = `<div class="lc-div-sub">${r.your_moves} move${r.your_moves === 1 ? "" : "s"} in book</div>`;
        }
      } else if (r.outcome === "end" || r.outcome === "short") {
        divTop = `<span class="lc-who is-book">In book</span>` +
          `<span class="lc-move">${r.your_moves} move${r.your_moves === 1 ? "" : "s"}</span>`;
        divSub = `<div class="lc-div-sub">${r.outcome === "end" ? "Line played out" : "Ended in book"}</div>`;
      } else {
        divTop = `<span class="is-muted" title="This game never reached your repertoire">—</span>`;
      }

      const showDrill = Boolean(r.line_id && (r.in_book || r.outcome === "you"));
      const actionHtml = showDrill
        ? `<button type="button" class="lc-drill-btn" data-fen="${escapeHtml(r.decision_fen||"")}" data-line-id="${escapeHtml(r.line_id)}" ` +
          `title="Practise this repertoire line in Openings (ungraded)" aria-label="Practise this repertoire line">${drillIcon}</button>`
        : `<span class="lc-ext-hint" aria-hidden="true">${extIcon}</span>`;

      const tipLines = [
        `${r.side} (${resWord[r.res] || "Drawn"})${r.opp ? ` vs ${r.opp}` : ""}${r.speed ? ` · ${r.speed}` : ""}`,
        r.in_book
          ? `Repertoire: ${r.chapter || r.family}`
          : `Not in repertoire${r.opening_moves ? ` (${r.opening_moves})` : ""}`,
        r.outcome === "you"
          ? `You left book with ${r.div_move}${r.book_moves?.length ? ` (book: ${r.book_moves.join(", ")})` : ""}`
          : r.outcome === "opp"
            ? `Opponent left book with ${r.div_move}`
            : r.outcome === "end"
              ? `Played out in book (${r.your_moves} moves)`
              : "",
        "Click to open this game on Lichess at the divergence move",
      ].filter(Boolean).join("\n");

      return `<tr class="clickable-row lc-recent-row${r.in_book ? "" : " is-offbook"}" data-lc-recent="${idx}" title="${escapeHtml(tipLines)}">
        <td class="col-game">
          <div class="lc-game-top">
            <span class="lc-color ${colorCls}" title="Played as ${r.side}" aria-label="${r.side}"></span>
            <span class="lc-res ${resCls}" title="${resWord[r.res] || "Drawn"}">${res}</span>
            ${openingHtml}
          </div>
          ${metaHtml}
        </td>
        <td class="col-div">
          <div class="lc-div-top">${divTop}</div>
          ${divSub}
        </td>
        <td class="col-link">${r.saved
    ? `<button type="button" class="lc-save-btn is-saved" data-save title="In your Online games database. Click to open it on the Games page." aria-label="Open it on the Games page">${savedIcon}</button>`
    : `<button type="button" class="lc-save-btn" data-save title="Add to your Online games database" aria-label="Add to your Online games database">${addIcon}</button>`}${actionHtml}</td>
      </tr>`;
    }).join("");

    const remaining = filtered.length - shown.length;
    const moreHtml = remaining > 0
      ? `<tr class="lc-more"><td colspan="3">` +
        `<button type="button" class="stats-inline-btn" title="Show the next batch of games matching the current filters." data-lc-more>Show ${Math.min(25, remaining)} more</button>` +
        (remaining > 25
          ? ` · <button type="button" class="stats-inline-btn" title="Show every game matching the current filters." data-lc-all>Show all ${filtered.length}</button>`
          : "") +
        ` <span class="is-muted">(${shown.length} of ${filtered.length})</span></td></tr>`
      : "";

    body.innerHTML = rowsHtml + moreHtml;

    body.querySelector("[data-lc-more]")?.addEventListener("click", () => {
      this._lcRecentLimit = shown.length + 25;
      this._renderLichessRecent(an, shortDate);
    });
    body.querySelector("[data-lc-all]")?.addEventListener("click", () => {
      this._lcRecentLimit = filtered.length;
      this._renderLichessRecent(an, shortDate);
    });
    body.querySelectorAll("[data-lc-recent]").forEach((tr) => {
      const r = shown[parseInt(tr.dataset.lcRecent, 10)];
      tr.addEventListener("click", async (e) => {
        const drillBtn = e.target.closest(".lc-drill-btn");
        if (drillBtn) {
          e.stopPropagation();
          this._statsReturn = true;
          if (drillBtn.dataset.fen) {
            this._practicePosition(drillBtn.dataset.lineId, drillBtn.dataset.fen);
          } else {
            this._practice(drillBtn.dataset.lineId);
          }
          return;
        }
        const saveBtn = e.target.closest("[data-save]");
        if (saveBtn) {
          e.stopPropagation();
          if (r.saved) this._openSavedGame(r.saved);
          else this._saveLichessGame(r, saveBtn);
          return;
        }
        const blBtn = e.target.closest(".lc-blunder-btn");
        if (blBtn) {
          e.stopPropagation();
          this._openStatsItem({ kind: "exercise", id: blBtn.dataset.blunderId });
          return;
        }
        if (!r?.url) return;
        try {
          await openLichessUrl(r.url);
        } catch (err) {
          this.showToast(`Could not open Lichess: ${err.message}`, "bad");
        }
      });
    });
  }

  async _openSavedGame(id) {
    this.showPage("viewer");
    await this.openGame(id);
  }

  // Put one of your Lichess games among your Online games
  async _saveLichessGame(row, btn) {
    btn.disabled = true;
    const changed = async (id) => {
      this._xpForgetYours();
      this.applyServerState(await apiGet("/api/state"));
      const now = this.statsData?.lichess?.analysis?.recent?.find((r) => r.id === row.id);
      if (now) now.saved = id;
      if (this.activePage === "stats" && this.statsScope === "lichess") this._renderLichessStats();
    };
    try {
      const res = await apiPost("/api/lichess/add", { id: row.id });
      if (res.error) throw new Error(res.error);
      await changed(res.id);
      const book = /games/i.test(res.label) ? res.label : `${res.label} games`;
      this.showToast(`Your game${row.opp ? ` against ${row.opp}` : ""} was added to your ${book} database.`, "good", 7000, async () => {
        const gone = await apiPost("/api/book/edit", { kind: "mine", name: res.book, index: res.index, base: res.base, op: { type: "remove" } });
        if (gone.error || gone.moved || gone.busy) this.showToast("It was changed meanwhile. Delete it on the Games page.", "bad", 6000);
        else await changed("");
      });
    } catch (err) {
      btn.disabled = false;
      this.showToast(`Not added: ${err.message}.`, "bad", 7000);
    }
  }

  // Won, drawn and lost, with a bar of their shares
  _resultsHud(title, { games, score, w, d, l }) {
    const share = (n) => (games ? (100 * n) / games : 0);
    const row = (k, n, dot) => ({ k, v: `${n} · ${Math.round(share(n))}%`, dot });
    return {
      title,
      badge: score == null ? "No games" : `${score}%`,
      bar: games ? [
        { pct: share(w), color: "var(--good)" }, { pct: share(d), color: "var(--text-muted)" }, { pct: share(l), color: "var(--bad)" },
      ] : [],
      rows: [row("Won", w, "var(--good)"), row("Drawn", d, "var(--text-muted)"), row("Lost", l, "var(--bad)")],
      footLeft: `${games} game${games === 1 ? "" : "s"}`,
    };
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
    const isLeak = (r) => r.games >= 3 && r.score != null && r.score < 40;
    // Clean recall of these chapters' lines in training, next to how the games went
    const days = this.recallDays || 30;
    const trained = new Map((this.statsData?.insights?.[days]?.sources || [])
      .map((r) => [JSON.stringify([r.db, r.side, r.chapter]), r.current]));
    const recallCell = (list) => {
      const found = list.map((c) => trained.get(JSON.stringify([c.db_name, c.side, c.chapter]))).filter((m) => m?.total);
      const total = found.reduce((n, m) => n + m.total, 0);
      const clean = found.reduce((n, m) => n + (m.clean || 0), 0);
      return `<td class="num ${total ? "" : "is-dim"}" title="${total ? `${clean} of ${total} reviews in the last ${days} days were clean`
        : `No reviews in the last ${days} days`}">${total ? `${Math.round((100 * clean) / total)}%` : "·"}</td>`;
    };
    const left = (n) => `<td class="num ${n ? "" : "is-dim"}">${n || "·"}</td>`;
    const figures = (r, name, list = []) => `
        <td class="num ${isLeak(r) ? "val-strong" : ""}">${r.games}</td>
        <td class="num ${r.avg_your_moves == null ? "is-dim" : "is-muted"}">${r.avg_your_moves == null ? "·" : r.avg_your_moves.toFixed(1)}</td>
        <td class="num ${dcScoreClass(r.score, r.games)}" ${hudAttrs(this._resultsHud(name, r), `${r.w} won · ${r.d} drawn · ${r.l} lost`)}>${r.score == null ? "·" : `${r.score}%`}</td>
        ${left(r.you)}${left(r.opp)}${recallCell(list)}
        <td class="num is-muted">${r.last ? escapeHtml(shortDate(r.last)) : "·"}</td>`;
    const chapters = [];
    const families = [];
    let html = "";
    for (const s of sides) {
      const tot = an.totals?.[s] || {};
      if (!tot.games && sides.length > 1) continue;
      if (sides.length > 1) {
        html += `<tr class="lc-side-head"><td colspan="8">As ${s}<span class="grp-count">${tot.games} game${tot.games === 1 ? "" : "s"}` +
          `${tot.score == null ? "" : ` · ${tot.score}%`}</span></td></tr>`;
      }
      // Families, most played first; each adds up its chapters
      const fams = new Map();
      for (const c of (an.chapters || []).filter((x) => x.side === s)) {
        const key = familyKey(c.chapter);
        if (!fams.has(key)) fams.set(key, { key, list: [], games: 0, w: 0, d: 0, l: 0, you: 0, opp: 0, moves: 0, last: 0 });
        const f = fams.get(key);
        f.list.push(c);
        f.games += c.games;
        f.w += c.w;
        f.d += c.d;
        f.l += c.l;
        f.you += c.you || 0;
        f.opp += c.opp || 0;
        f.moves += c.avg_your_moves * c.games;
        f.last = Math.max(f.last, c.last);
      }
      for (const p of (an.families || []).filter((x) => x.side === s)) {
        if (!fams.has(p.family)) fams.set(p.family, { key: p.family, list: [], games: 0, w: 0, d: 0, l: 0, you: 0, opp: 0, moves: 0, last: 0 });
        const f = fams.get(p.family);
        f.pre = p;
        f.games += p.games;
        f.w += p.w;
        f.d += p.d;
        f.l += p.l;
        f.you += p.you || 0;
        f.opp += p.opp || 0;
        f.moves += p.avg_your_moves * p.games;
        f.last = Math.max(f.last, p.last);
      }
      const chapterRow = (c, cls) => {
        chapters.push(c);
        const leakCls = isLeak(c) ? " is-leak" : "";
        return `<tr class="clickable-row ${cls}${leakCls}" data-lc-ch="${chapters.length - 1}" ` +
          `title="${escapeHtml(`${c.chapter}\nClick to show its lines`)}">
          <td><span class="src-name">${escapeHtml(c.chapter)}</span></td>${figures(c, c.chapter, [c])}</tr>`;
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
        html += `<tr class="stats-group-row lc-fam-row ${open ? "expanded" : ""}${isLeak(row) ? " is-leak" : ""}" data-lc-fam="${escapeHtml(key)}" ` +
          `title="${escapeHtml(`${f.key}: ${reached} · click to ${open ? "fold" : "show"} them`)}">
          <td><span class="grp-chev">${chevSvg}</span>${escapeHtml(f.key)}<span class="grp-count">${f.list.length} ch</span></td>
          ${figures(row, f.key, f.list)}</tr>`;
        if (open) {
          for (const c of [...f.list].sort((a, b) => b.games - a.games || b.last - a.last)) {
            html += chapterRow(c, "stats-ch-row in-fam");
          }
          if (f.pre) {
            families.push({ side: s, key: f.key });
            html += `<tr class="clickable-row stats-ch-row in-fam lc-pre-row" data-lc-pre="${families.length - 1}" ` +
              `title="${escapeHtml(`Games that reached the ${f.key} but left book before any one of its chapters\nClick to show its lines`)}">
              <td>Before a chapter</td>${figures(f.pre, `${f.key} · before a chapter`)}</tr>`;
          }
        }
      }
      const none = tot.no_chapter;
      if (none?.games) {
        html += `<tr class="clickable-row lc-none-row" data-lc-offbook="${s}" title="Games that left your repertoire before reaching any opening — click to filter Recent games to Not in book">
          <td>Left book before any opening</td>${figures(none, "Left book before any opening")}</tr>`;
      }
    }
    body.innerHTML = html || `<tr><td colspan="8" class="stats-empty">No games ${side === "all"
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
    body.querySelectorAll("[data-lc-offbook]").forEach((tr) => {
      tr.addEventListener("click", () => this.setLichessFilter("offbook"));
    });
  }

  _renderLichessBlundersBar(lc, bpAll) {
    const bar = document.getElementById("stats-lc-blunders-bar");
    if (!bar) return;
    const bl = lc?.blunders;
    if (!lc?.enabled || !bl?.enabled) {
      bar.classList.add("hidden");
      return;
    }
    bar.classList.remove("hidden");
    const side = this.lcSide || "all";
    const bp = bpAll?.[side] || bpAll?.all || null;
    const scanning = bl.state === "scanning" || bl.state === "checking";
    const speedTxt = (bl.speeds || ["rapid", "classical"]).join(" / ");
    let metaHtml;
    if (bl.state === "checking") {
      metaHtml = `Checking which blunders make good cards… ${bl.done || 0} / ${bl.total || 0}`;
    } else if (scanning) {
      metaHtml = `Scanning ${bl.done || 0} / ${bl.total || 0} ${escapeHtml(speedTxt)} games… ` +
        `${bl.found || 0} new blunder${bl.found === 1 ? "" : "s"} found`;
    } else if (bl.state === "error") {
      metaHtml = `<span class="due-now">${escapeHtml(bl.error)}</span>`;
    } else {
      const cardCnt = bp ? bp.cards : (bl.cards || 0);
      const total = bp ? bp.total : 0;
      const sideLabel = side === "all" ? "" : ` as ${side}`;
      const parts = [
        `${total} blunder${total === 1 ? "" : "s"}${sideLabel} (${escapeHtml(speedTxt)}, out of book)`,
        `<span title="Blunders with one clearly best move that wins material or mates: the win you missed, or what your move allowed">${cardCnt} drill card${cardCnt === 1 ? "" : "s"}</span>`,
      ];
      if (bl.unchecked > 0) {
        parts.push(bl.engine_available ? `${bl.unchecked} still to check` : `${bl.unchecked} need Stockfish to become cards (Settings → Stockfish)`);
      }
      if (bl.unanalyzed > 0) {
        parts.push(`${bl.unanalyzed} unanalyzed game${bl.unanalyzed === 1 ? "" : "s"}`);
      }
      metaHtml = parts.join(" · ");
    }
    // Say what the button starts: the cards due now, then today's new ones
    const { due, fresh } = this._mistakesToDrill();
    const parts = [due ? `${due} due` : "", fresh ? `${fresh} new` : ""].filter(Boolean);
    const [drillText, drillTip] = parts.length
      ? [`Drill ${parts.join(" + ")}`, "Drill the Game mistakes cards that are due, then new ones up to today's limit."]
      : ["Browse cards", "Nothing to drill right now: none are due and today's new cards are done. Opens the list so you can pick one."];
    const drillBtn = bl.cards > 0
      ? `<button type="button" class="btn btn-secondary btn-xs" title="${drillTip}" data-lc-drill-blunders>${drillText}</button>`
      : "";
    const scanBtn = scanning
      ? `<button type="button" class="btn btn-warn btn-xs" title="Stop the scan and keep results from completed games." data-lc-stop-scan>Stop scan</button>`
      : (bl.unanalyzed > 0 && bl.engine_available
        ? `<button type="button" class="btn btn-secondary btn-xs" title="Analyze unscanned games with Stockfish to find new blunder cards." data-lc-scan-blunders>Scan ${bl.unanalyzed} unanalyzed</button>`
        : "");

    const headHtml = `
      <div class="stats-sheet-head stats-acc-head">
        <div class="lc-bp-head-left">
          <button type="button" class="stats-acc-toggle" data-acc-target="lc_blunders" aria-expanded="true" title="Expand or collapse Lichess Blunders by Phase. Your choice is remembered.">
            <svg class="icon icon-xs stats-acc-chev" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9" stroke-width="2.2"/></svg>
            <span class="stats-sheet-title">Lichess blunders · by phase</span>
          </button>
        </div>
        <div class="db-lichess-actions"><span class="stats-sheet-meta">${metaHtml}</span>${drillBtn}${scanBtn}</div>
      </div>`;

    let bodyHtml = "";
    if (bp && bp.total > 0) {
      if (!this._lcPhaseOpen) this._lcPhaseOpen = new Set();
      const phCls = { Opening: "open", Middlegame: "mid", Endgame: "end" };
      const maxPhCount = Math.max(1, ...bp.phases.map((p) => p.count || 0));
      const chevSvg = `<svg class="icon icon-xs" viewBox="0 0 24 24"><polyline points="9 6 15 12 9 18" stroke-width="2.4"/></svg>`;

      const segsHtml = bp.phases
        .filter((p) => p.count > 0)
        .map((p) => {
          const w = (100 * p.count / bp.total).toFixed(1);
          const cls = phCls[p.phase] || "mid";
          const hud = encodeHud({
            title: p.phase,
            badge: `${p.count} blunder${p.count === 1 ? "" : "s"}`,
            rows: [{ k: "Share of all", v: `${p.pct}%` }, { k: "Drill cards", v: `${p.cards}` }, { k: "Due now", v: `${p.due || 0}`, cls: p.due ? "due" : "is-dim" }],
            footRight: p.cards ? "Click to see the cards" : "",
            footRightCls: "due",
          });
          return `<button type="button" class="lc-bp-seg ${cls}" data-hud="${hud}" style="width:${w}%" data-bp-phase="${escapeHtml(p.phase)}" title="${escapeHtml(`${p.phase}: ${p.count} blunder${p.count === 1 ? "" : "s"} (${p.pct}%), ${p.cards} drill card${p.cards === 1 ? "" : "s"}`)}"></button>`;
        }).join("");

      const legHtml = bp.phases.map((p) => {
        const cls = phCls[p.phase] || "mid";
        return `<span class="lc-bp-leg-item"><i class="lc-bp-dot ${cls}"></i>${escapeHtml(p.phase)} <strong>${p.pct}%</strong></span>`;
      }).join("");

      const sitHtml = (bp.situations || []).length
        ? `<div class="lc-bp-sit-wrap">
            <div class="lc-bp-sit-head">
              <span>Situation tags</span>
              <span class="lc-bp-sit-hint">Click to filter Drills</span>
            </div>
            <div class="lc-bp-sit-chips">
              ${bp.situations.map((s) => {
                const cls = s.tag.startsWith("Conversion") ? "is-conv"
                  : (s.tag.includes("mate") ? "is-mate" : "");
                return `<button type="button" class="lc-sit-chip ${cls}" data-bp-sit="${escapeHtml(s.tag)}" ${s.cards ? "" : "disabled "}${hudAttrs({
                  title: s.tag,
                  rows: [{ k: "Blunders", v: `${s.count}` }, { k: "Drill cards", v: `${s.cards}` }],
                  note: SITUATION_HELP[s.tag] || "",
                  footRight: s.cards ? "Click to see the cards" : "",
                  footRightCls: "due",
                }, `${s.count} blunder${s.count === 1 ? "" : "s"}, ${s.cards} drill card${s.cards === 1 ? "" : "s"}`)}>${escapeHtml(s.tag)} <span class="cnt">${s.count}</span></button>`;
              }).join("")}
            </div>
          </div>`
        : "";

      const cardsTip = (n, what) => (n ? `Show the ${n} ${what} card${n === 1 ? "" : "s"} in Drills` : `No ${what} cards`);
      const rowsHtml = bp.phases.map((p) => {
        const cls = phCls[p.phase] || "mid";
        const open = this._lcPhaseOpen.has(p.phase);
        const barW = p.count ? Math.max(4, Math.round(100 * p.count / maxPhCount)) : 0;
        const accTxt = p.acc == null ? "·" : `${p.acc}%`;
        const accCls = p.acc == null ? "is-dim" : dcAccClass(p.acc);
        const avgTxt = p.avg_s_text || "·";
        const avgCls = p.avg_s == null ? "is-dim" : dcStabClass(p.avg_s, false);
        const hasSubs = (p.subs || []).length > 0;
        const chevBtn = hasSubs
          ? `<button type="button" class="lc-bp-chev" data-bp-toggle="${escapeHtml(p.phase)}" aria-expanded="${open ? "true" : "false"}" title="${open ? "Collapse" : "Expand"} ${escapeHtml(p.phase)} sub-categories">${chevSvg}</button>`
          : `<span class="lc-bp-chev-pad"></span>`;
        const phRow = `<tr class="clickable-row lc-bp-ph-row${open ? " expanded" : ""}${p.count === 0 ? " is-dim" : ""}" data-bp-phase="${escapeHtml(p.phase)}" title="${escapeHtml(cardsTip(p.cards, p.phase.toLowerCase()))}">
          <td>${chevBtn}<i class="lc-bp-dot ${cls}"></i><span class="lc-bp-name">${escapeHtml(p.phase)}</span></td>
          <td class="num"><span class="lc-bp-share"><span class="lc-bp-track"><span class="lc-bp-fill ${cls}" style="width:${barW}%"></span></span><span class="lc-bp-cnt">${p.count}</span><span class="lc-bp-pct">${p.pct}%</span></span></td>
          <td class="num ${p.cards ? "" : "is-dim"}">${p.cards || "·"}</td>
          <td class="num ${p.started ? "" : "is-dim"}">${p.cards ? `${p.started}/${p.cards}` : "·"}</td>
          <td class="num ${p.due ? "due-now" : "is-dim"}">${p.due || "·"}</td>
          <td class="num ${accCls}">${accTxt}</td>
          <td class="num ${avgCls}">${escapeHtml(avgTxt)}</td>
          <td class="num ${p.conv ? "lc-bp-conv" : "is-dim"}">${p.conv || "·"}</td>
        </tr>`;
        if (!open || !hasSubs) return phRow;
        const subRows = p.subs.map((sub) => {
          const sBarW = p.count ? Math.max(4, Math.round(100 * sub.count / p.count)) : 0;
          const sAccTxt = sub.acc == null ? "·" : `${sub.acc}%`;
          const sAccCls = sub.acc == null ? "is-dim" : dcAccClass(sub.acc);
          const sAvgTxt = sub.avg_s_text || "·";
          const sAvgCls = sub.avg_s == null ? "is-dim" : dcStabClass(sub.avg_s, false);
          return `<tr class="clickable-row lc-bp-sub-row" data-bp-phase="${escapeHtml(p.phase)}" data-bp-sub="${escapeHtml(sub.subphase)}" title="${escapeHtml(cardsTip(sub.cards, sub.subphase.toLowerCase()))}">
            <td><span class="lc-bp-sub-name">${escapeHtml(sub.subphase)}</span></td>
            <td class="num"><span class="lc-bp-share"><span class="lc-bp-track"><span class="lc-bp-fill ${cls} is-sub" style="width:${sBarW}%"></span></span><span class="lc-bp-cnt">${sub.count}</span><span class="lc-bp-pct">${sub.pct}%</span></span></td>
            <td class="num ${sub.cards ? "" : "is-dim"}">${sub.cards || "·"}</td>
            <td class="num ${sub.started ? "" : "is-dim"}">${sub.cards ? `${sub.started}/${sub.cards}` : "·"}</td>
            <td class="num ${sub.due ? "due-now" : "is-dim"}">${sub.due || "·"}</td>
            <td class="num ${sAccCls}">${sAccTxt}</td>
            <td class="num ${sAvgCls}">${escapeHtml(sAvgTxt)}</td>
            <td class="num ${sub.conv ? "lc-bp-conv" : "is-dim"}">${sub.conv || "·"}</td>
          </tr>`;
        }).join("");
        return phRow + subRows;
      }).join("");

      bodyHtml = `
        <div class="lc-bp-body">
          <div class="lc-bp-summary">
            <div>
              <div class="lc-bp-bar-label">
                <span>Phase distribution</span>
                <span class="lc-bp-total">${bp.total} total</span>
              </div>
              <div class="lc-bp-stacked">${segsHtml}</div>
              <div class="lc-bp-legend">${legHtml}</div>
            </div>
            ${sitHtml}
          </div>
          <div class="lc-bp-table-wrap">
            <table class="stats-table stats-table-blunder-phase" style="--cnt-digits:${String(maxPhCount).length}">
              <thead>
                <tr>
                  <th>Phase / Sub-category</th>
                  <th class="num">Blunders</th>
                  <th class="num" title="Blunders with a clear lesson, which became drill cards">Cards</th>
                  <th class="num" title="Cards reviewed at least once">Started</th>
                  <th class="num" title="Due for review now">Due</th>
                  <th class="num" title="Accuracy: share of all reviews passed">Acc</th>
                  <th class="num" title="Average memory: how long until your chance of recalling one falls to 90%">Memory</th>
                  <th class="num" title="Blunders made from a winning (+2.0 or better) position">Was winning</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>`;
    }

    bar.innerHTML = headHtml + bodyHtml;
    this._applyStatsCollapsed();

    bar.querySelector("[data-acc-target='lc_blunders']")?.addEventListener("click", () => {
      this.toggleStatsSection("lc_blunders");
    });
    bar.querySelector("[data-lc-drill-blunders]")?.addEventListener("click", () => this.drillGameMistakes());
    bar.querySelector("[data-lc-scan-blunders]")?.addEventListener("click", () => this.triggerBlunderScan());
    bar.querySelector("[data-lc-stop-scan]")?.addEventListener("click", () => this.stopBlunderScan());

    bar.querySelectorAll("[data-bp-toggle]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const ph = btn.dataset.bpToggle;
        if (this._lcPhaseOpen.has(ph)) this._lcPhaseOpen.delete(ph);
        else this._lcPhaseOpen.add(ph);
        this._renderLichessBlundersBar(lc, bpAll);
      });
    });
    // A phase or sub-category opens its cards in Drills, if any of its blunders became one
    const openCards = (phase, sub = null) => {
      const row = bp.phases.find((p) => p.phase === phase);
      const part = sub ? row.subs.find((s) => s.subphase === sub) : row;
      if (part?.cards) this.drillGameMistakes(phase, sub ? `"${sub}"` : "");
    };
    bar.querySelectorAll(".lc-bp-seg[data-bp-phase]").forEach((btn) => {
      btn.addEventListener("click", () => openCards(btn.dataset.bpPhase));
    });
    bar.querySelectorAll("tr.lc-bp-ph-row[data-bp-phase]").forEach((tr) => {
      tr.addEventListener("click", () => {
        openCards(tr.dataset.bpPhase);
      });
    });
    bar.querySelectorAll("tr.lc-bp-sub-row[data-bp-sub]").forEach((tr) => {
      tr.addEventListener("click", () => {
        openCards(tr.dataset.bpPhase, tr.dataset.bpSub);
      });
    });
    bar.querySelectorAll("[data-bp-sit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.drillGameMistakes("__all__", `"${btn.dataset.bpSit}"`);
      });
    });
  }

  // The Lichess view's headline figures, for both sides or the one picked
  _renderLichessKpis(an) {
    const side = this.lcSide || "all";
    const t = an.totals?.[side] || {};
    const covered = t.covered || 0;
    const pct = (n) => (covered ? `${Math.round((100 * n) / covered)}%` : "");
    const share = (n) => (covered ? `${pct(n)} of games` : "");
    const card = (label, value, sub, tip, dim = false, hud = {}) => `<div class="kpi-card" ${
      hudAttrs({ title: label, badge: value, note: tip, ...hud }, tip)}>
        <div class="kpi-label">${label}</div>
        <div class="kpi-value ${dim ? "is-dim" : ""}">${value}</div>
        <div class="kpi-sub">${escapeHtml(sub)}</div>
      </div>`;
    const onSide = (r) => side === "all" || r.side === side;
    const topYou = (an.you || []).find(onSide);
    const topOpp = (an.opp || []).find(onSide);
    const all = an.totals?.all || {};
    // Does study carry over? How often you played the book move, the last 30 days against the 30 before
    const bookCard = (kind, label, where) => {
      const now = an.book_moves?.[side]?.now?.[kind] || {};
      const before = an.book_moves?.[side]?.before?.[kind] || {};
      const rate = (ok, n) => (n ? `${Math.round((100 * ok) / n)}%` : "—");
      const count = (r) => (r.n ? `${r.ok} of ${r.n} moves` : "no such positions");
      const tip = [
        `How often you played the book move, in ${where}`,
        `Last 30 days: ${count(now)}${now.late_n ? ` (from move 4 on, ${now.late_ok} of ${now.late_n})` : ""}`,
        `30 days before: ${count(before)}${before.late_n ? ` (from move 4 on, ${before.late_ok} of ${before.late_n})` : ""}`,
      ].join("\n");
      return card(label, rate(now.ok, now.n), `last 30 days${before.n ? ` · was ${rate(before.ok, before.n)}` : ""}`, tip, !now.n, {
        rows: [["Last 30 days", now], ["30 days before", before]].flatMap(([k, r]) => [
          { k, v: r.n ? `${r.ok} of ${r.n} · ${rate(r.ok, r.n)}` : "—" },
          ...(r.late_n ? [{ k: "from move 4 on", v: `${r.late_ok} of ${r.late_n}`, cls: "is-dim" }] : []),
        ]),
        note: `How often you played the book move, in ${where}.`,
      });
    };
    const leftBook = (n, top) => ({
      rows: covered ? [{ k: "Share of games", v: pct(n || 0) }, ...(n && top ? [{ k: "Most often", v: top.move }] : [])] : [],
    });
    const gamesSub = side === "all"
      ? `${an.totals?.White?.games || 0} as White · ${an.totals?.Black?.games || 0} as Black`
      : `${all.games ? Math.round((100 * (t.games || 0)) / all.games) : 0}% of your games`;
    document.getElementById("stats-kpi-grid").innerHTML = [
      card("Games", `${t.games || 0}`, gamesSub,
        `${t.games || 0} games in the period; ${covered} of them started in your repertoire`, false,
        { rows: [{ k: "Started in your repertoire", v: `${covered}` }], note: "" }),
      card("Score", t.score == null ? "—" : `${t.score}%`, `${t.w || 0} won · ${t.d || 0} drawn · ${t.l || 0} lost`,
        "Your score in these games (a draw counts half)", t.score == null,
        { ...this._resultsHud("Score", { games: t.games || 0, score: t.score, w: t.w || 0, d: t.d || 0, l: t.l || 0 }), note: "A draw counts half." }),
      bookCard("studied", "Book moves, started lines", "positions from lines you had already started when you played"),
      bookCard("new", "Book moves, new lines", "positions from lines you hadn't started yet when you played"),
      card("You left book", `${t.you || 0}`, topYou ? `${pct(t.you || 0)} · most often ${topYou.move}` : share(0),
        "Games where you played a move that isn't in your repertoire", !t.you, leftBook(t.you, topYou)),
      card("They left book", `${t.opp || 0}`, topOpp ? `${pct(t.opp || 0)} · most often ${topOpp.move}` : share(0),
        "Games where your opponent played a move your repertoire doesn't cover", !t.opp, leftBook(t.opp, topOpp)),
    ].join("");
  }
});
