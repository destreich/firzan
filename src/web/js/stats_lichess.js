/**
 * SCID Drills: Stats page — Your Lichess Games view.
 */

mixinMethods(ScidDrillsApp, class StatsLichessMethods {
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
    if (!["all", "you", "opp", "offbook"].includes(filter)) return;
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

    const fetchBtn = document.getElementById("btn-fetch-lichess");
    if (fetchBtn) {
      fetchBtn.classList.toggle("hidden", !lc.enabled);
      fetchBtn.disabled = lc.state === "fetching";
      const lbl = fetchBtn.querySelector("span");
      if (lbl) lbl.textContent = lc.state === "fetching" ? "Fetching…" : "Fetch games";
    }
    this._renderInsights();
    this._renderLichessBlundersBar(lc);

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
      chBody.innerHTML = `<tr><td colspan="5" class="stats-empty lc-empty">${msg}</td></tr>`;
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
      return true;
    });

    if (!filtered.length) {
      const emptyMsg = !allRecent.length
        ? `No games ${side === "all" ? "" : `as ${side} `}in this period.`
        : filter === "you" ? "No games where you left book."
          : filter === "opp" ? "No games where opponents left book."
            : "Every game matched your repertoire.";
      body.innerHTML = `<tr><td colspan="3" class="stats-empty">${emptyMsg}</td></tr>`;
      return;
    }

    const drillIcon = `<svg class="icon icon-sm" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/></svg>`;
    const extIcon = `<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M15 3h6v6"/><path d="M10 14 21 3"/>` +
      `<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>`;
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
      const blunderBtn = r.blunder_count > 0 && r.first_blunder_id
        ? `<button type="button" class="lc-blunder-btn" data-blunder-id="${escapeHtml(r.first_blunder_id)}" ` +
          `title="Drill blunder from this game in Drills">${r.blunder_count} blunder${r.blunder_count === 1 ? "" : "s"}</button>`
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
        divTop = `<span class="lc-who is-opp">Opp</span><span class="lc-move">${escapeHtml(r.div_move)}</span>`;
        if (r.your_moves > 0) {
          divSub = `<div class="lc-div-sub">${r.your_moves} move${r.your_moves === 1 ? "" : "s"} in book</div>`;
        }
      } else if (r.outcome === "end" || r.outcome === "short") {
        divTop = `<span class="lc-who is-book">In book</span>` +
          `<span class="lc-move">${r.your_moves} move${r.your_moves === 1 ? "" : "s"}</span>`;
        divSub = `<div class="lc-div-sub">${r.outcome === "end" ? "Line played out" : "Ended in book"}</div>`;
      } else {
        divTop = `<span class="lc-who is-none">No rep</span>`;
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
        <td class="col-link">${actionHtml}</td>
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
        html += `<tr class="clickable-row lc-none-row" data-lc-offbook="${s}" title="Games that left your repertoire before reaching any opening — click to filter Recent Games to Not in book">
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
    body.querySelectorAll("[data-lc-offbook]").forEach((tr) => {
      tr.addEventListener("click", () => this.setLichessFilter("offbook"));
    });
  }

  _renderLichessBlundersBar(lc) {
    const bar = document.getElementById("stats-lc-blunders-bar");
    if (!bar) return;
    const bl = lc?.blunders;
    if (!lc?.enabled || !bl?.enabled) {
      bar.classList.add("hidden");
      return;
    }
    bar.classList.remove("hidden");
    const scanning = bl.state === "scanning";
    const speedTxt = (bl.speeds || ["rapid", "classical"]).join(" / ");
    let text;
    if (scanning) {
      text = `<strong>Lichess blunders</strong> · Scanning ${bl.done || 0} / ${bl.total || 0} ${escapeHtml(speedTxt)} games… ` +
        `${bl.found || 0} new blunder${bl.found === 1 ? "" : "s"} found`;
    } else if (bl.state === "error") {
      text = `<strong>Lichess blunders</strong> · <span class="due-now">${escapeHtml(bl.error)}</span>`;
    } else {
      const parts = [
        `<strong>Lichess blunders</strong>`,
        `${bl.cards || 0} drill card${bl.cards === 1 ? "" : "s"} (${escapeHtml(speedTxt)}, out of book)`,
      ];
      if (bl.unanalyzed > 0) {
        parts.push(`${bl.unanalyzed} unanalyzed game${bl.unanalyzed === 1 ? "" : "s"}`);
      }
      text = parts.join(" · ");
    }
    const drillBtn = bl.cards > 0
      ? `<button type="button" class="btn btn-primary btn-xs" title="Open your Lichess blunder cards in Drills." data-lc-drill-blunders>Drill ${bl.cards} blunder${bl.cards === 1 ? "" : "s"}</button>`
      : "";
    const scanBtn = scanning
      ? `<button type="button" class="btn btn-warn btn-xs" title="Stop the scan and keep results from completed games." data-lc-stop-scan>Stop scan</button>`
      : (bl.unanalyzed > 0 && bl.engine_available
        ? `<button type="button" class="btn btn-secondary btn-xs" title="Analyse unscanned games with Stockfish to find new blunder cards." data-lc-scan-blunders>Scan ${bl.unanalyzed} unanalyzed</button>`
        : "");
    bar.innerHTML = `<div class="db-lichess-status">${text}</div><div class="db-lichess-actions">${drillBtn}${scanBtn}</div>`;
    bar.querySelector("[data-lc-drill-blunders]")?.addEventListener("click", () => this.drillLichessBlunders());
    bar.querySelector("[data-lc-scan-blunders]")?.addEventListener("click", () => this.triggerBlunderScan());
    bar.querySelector("[data-lc-stop-scan]")?.addEventListener("click", () => this.stopBlunderScan());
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
});
