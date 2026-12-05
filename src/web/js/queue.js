/**
 * SCID Drills: Filtering and ordering the queue, the daily new-item cap, the queue table and its context menu.
 */

mixinMethods(ScidDrillsApp, class QueueMethods {
  // ------------------------------------------------------------- filtering & queue
  _computeFilteredQueue() {
    if (this.isGamesMode()) return this._gameQueueRows();
    const isOp = this.isOpeningMode();
    const all = isOp ? (this.state?.openings || []) : (this.state?.exercises || []);
    const dbVal = document.getElementById("filter-db").value;
    const chVal = document.getElementById("filter-chapter").value;
    const statusVal = document.getElementById("filter-status").value;
    const orderVal = document.getElementById("filter-order").value;
    const hideRetired = document.getElementById("filter-hide-retired").checked;
    const terms = this._searchTerms();

    const list = all.filter((ex) => {
      if (terms.length && !this._matchesSearch(ex, terms)) return false;
      if (isOp) {
        if (dbVal !== "__all__" && ex.side !== dbVal) return false;
      } else {
        if (dbVal !== "__all__" && ex.db_label !== dbVal) return false;
      }
      const ch = ex.event || "(No chapter)";
      if (chVal !== "__all__" && ch !== chVal) return false;
      if (hideRetired && statusVal !== "retired" && ex.state === "retired") return false;
      if (statusVal === "due_new" && ex.state !== "due" && ex.state !== "new") return false;
      if (statusVal === "due" && ex.state !== "due") return false;
      if (statusVal === "new" && ex.state !== "new") return false;
      if (statusVal === "added" && !ex.is_new) return false;
      if (statusVal === "failed" && ex.status !== "failed") return false;
      if (statusVal === "leeches" && !(ex.leech || (ex.lapses || 0) >= 1)) return false;
      if (statusVal === "mastered" && !ex.mastered) return false;
      if (statusVal === "retired" && ex.state !== "retired") return false;
      return true;
    });

    if (orderVal === "book") {
      list.sort((a, b) => a.db_name.localeCompare(b.db_name) || a.order_index - b.order_index);
    } else if (orderVal === "newest_added") {
      list.sort((a, b) => (b.is_new - a.is_new) || a.db_name.localeCompare(b.db_name) || a.order_index - b.order_index);
    } else if (orderVal === "hardest") {
      list.sort((a, b) => {
        const ta = a.status ? 0 : 1;
        const tb = b.status ? 0 : 1;
        if (ta !== tb) return ta - tb;
        const lapDiff = (b.lapses || 0) - (a.lapses || 0);
        if (lapDiff !== 0) return lapDiff;
        const dDiff = (b.difficulty ?? 0) - (a.difficulty ?? 0);
        if (Math.abs(dDiff) > 1e-6) return dDiff;
        const sDiff = (a.stability ?? 1e9) - (b.stability ?? 1e9);
        if (Math.abs(sDiff) > 1e-6) return sDiff;
        return a.db_name.localeCompare(b.db_name) || a.order_index - b.order_index;
      });
    } else if (orderVal === "random") {
      this._seededShuffle(list, this._randomSeed);
    } else {
      // FSRS review queue: due (relearn first, then lowest retrievability) -> new -> later -> retired
      const rank = { due: 0, new: 1, later: 2, retired: 3 };
      list.sort((a, b) => {
        const ra = rank[a.state] ?? 9;
        const rb = rank[b.state] ?? 9;
        if (ra !== rb) return ra - rb;
        if (a.state === "due") {
          const fa = a.status === "failed" ? 0 : 1;
          const fb = b.status === "failed" ? 0 : 1;
          if (fa !== fb) return fa - fb;
          const retDiff = (a.retrievability ?? 0) - (b.retrievability ?? 0);
          if (Math.abs(retDiff) > 1e-6) return retDiff;
          return (a.due || 0) - (b.due || 0);
        }
        if (a.state === "later") {
          return (a.due || 0) - (b.due || 0);
        }
        return (b.is_new - a.is_new) || a.db_name.localeCompare(b.db_name) || a.order_index - b.order_index;
      });
    }
    return list;
  }

  // Shuffles the list in place. The same seed gives the same order, so a random queue holds still
  // while you work through it; picking Random again draws a new seed.
  _seededShuffle(list, seed) {
    let s = seed >>> 0;
    const rand = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  }

  // ------------------------------------------------------------- search
  // The words typed in the queue's search box, lower case; a row has to match every one
  _searchTerms() {
    const q = document.getElementById("queue-search")?.value || "";
    return q.toLowerCase().split(/\s+/).filter(Boolean);
  }

  _matchesSearch(ex, terms) {
    const hay = [ex.db_label, ex.event, ex.ref, ex.players, ex.side, ex.year, ex.eco, ex.site, ex.annotator,
      ex.kind === "game" ? ex.result : ""]
      .filter(Boolean).join(" ").toLowerCase();
    return terms.every((t) => hay.includes(t));
  }

  // Typing narrows the list but leaves the item on the board alone; click a row (or press Enter)
  // to open one
  onQueueSearch() {
    this.filtered = this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();
    if (this.currentRow) this._highlightQueueRow(this.currentRow.id);
    this._updateActionButtons();
  }

  clearQueueSearch() {
    const inp = document.getElementById("queue-search");
    if (!inp.value) return false;
    inp.value = "";
    this.onQueueSearch();
    return true;
  }

  // While searching, Next walks down the matches: the row after the current one, or the first
  // match when the item on the board isn't one of them
  _searchNextRow() {
    if (!this.currentRow) return this.filtered[0] || null;
    const inList = this.filtered.some((e) => e.id === this.currentRow.id);
    return inList ? this._neighbour(1) : (this.filtered[0] || null);
  }

  rebuildQueueAndSelect(keepCurrent = true) {
    this.filtered = this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();

    if (keepCurrent && this.currentRow) {
      const updated = this.filtered.find((e) => e.id === this.currentRow.id);
      if (updated) {
        this.currentRow = updated;
        this._highlightQueueRow(updated.id);
        this._updateBoardFooter();
        return;
      }
    }
    if (this.filtered.length === 0) {
      this.showEmptyState();
    } else if (this._usesDailyQueue()) {
      this._loadPickOrPanel(this._pickReviewItem());
    } else {
      this.loadExercise(this.filtered[0]);
    }
  }

  // ------------------------------------------------------------- daily new cap
  _todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  }

  _capOverridden() {
    return this._newCapOverride[this.trainerMode] === this._todayKey();
  }

  _newCapInfo() {
    const isOp = this.isOpeningMode();
    const cfg = this.state?.settings || {};
    const cap = isOp ? (cfg.opening_new_per_day ?? 15) : (cfg.new_per_day ?? 15);
    const summ = isOp ? this.state?.opening_summary : this.state?.summary;
    const newToday = summ?.new_today ?? 0;
    return { cap, newToday, left: Math.max(0, cap - newToday), overridden: this._capOverridden() };
  }

  // The daily queue (due first, then new up to the cap, then stop) applies to the FSRS review
  // order with the scheduling-oriented status filters. Explicit orders (book, random, hardest)
  // and targeted filters (failed, leeches, mastered, retired) keep plain list browsing.
  _usesDailyQueue() {
    if (this.isGamesMode()) return false;
    const order = document.getElementById("filter-order").value;
    const status = document.getElementById("filter-status").value;
    return order === "review" && ["all", "due_new", "due", "new", "added"].includes(status) &&
      this._searchTerms().length === 0;
  }

  _pickReviewItem(excludeId = null) {
    const pool = this.filtered.filter((e) => e.id !== excludeId);
    const due = pool.find((e) => e.state === "due");
    if (due) return { row: due };
    const fresh = pool.filter((e) => e.state === "new");
    const info = this._newCapInfo();
    if (fresh.length && (info.left > 0 || info.overridden)) return { row: fresh[0] };
    if (fresh.length) return { capReached: true, newRemaining: fresh.length, ...info };
    return { done: true };
  }

  _loadPickOrPanel(pick) {
    if (pick.row) this.loadExercise(pick.row);
    else this.showQueueDonePanel(pick);
  }

  showQueueDonePanel(pick) {
    this.showEmptyState();
    this._queuePanel = pick.dueNow ? "due" : (pick.capReached ? "cap" : "done");
    const isOp = this.isOpeningMode();
    const noun = isOp ? "lines" : "exercises";
    const summ = isOp ? this.state?.opening_summary : this.state?.summary;
    const nextDue = summ?.next_due_text ? `Next review due in ${summ.next_due_text}.` : "";
    document.getElementById("coach-breadcrumb").textContent = isOp ? "Openings" : "Exercises";

    if (pick.dueNow) {
      const dueCount = this.filtered.filter((e) => e.state === "due").length;
      const what = dueCount === 1 ? `1 ${noun.slice(0, -1)} is` : `${dueCount} ${noun} are`;
      document.getElementById("coach-title").textContent = "Reviews due";
      this.setFeedback(
        "neutral",
        `${what} due for review now.`,
        ""
      );
      document.getElementById("btn-review-now").classList.remove("hidden");
    } else if (pick.capReached) {
      document.getElementById("coach-title").textContent = "Daily new limit reached";
      const started = `${pick.newToday} new ${pick.newToday === 1 ? noun.slice(0, -1) : noun}`;
      let strong;
      if (pick.cap === 0) strong = `✓ New ${noun} are paused (daily limit is 0).`;
      else if (pick.newToday > pick.cap) strong = `✓ You've started ${started} today, over your daily limit of ${pick.cap}.`;
      else strong = `✓ You've started ${started} today: that's your daily limit.`;
      this.setFeedback(
        "good",
        strong,
        [
          `${pick.newRemaining} more new ${noun} waiting.`,
          nextDue,
        ].filter(Boolean).join(" ")
      );
      document.getElementById("btn-keep-going").classList.remove("hidden");
    } else {
      document.getElementById("coach-title").textContent = "All done for today";
      this.setFeedback(
        "good",
        `✓ Nothing is due right now.`,
        nextDue
      );
    }
    this._updateActionButtons();
  }

  actionReviewNow() {
    this.rebuildQueueAndSelect(false);
  }

  actionKeepGoing() {
    this._newCapOverride[this.trainerMode] = this._todayKey();
    const noun = this.isOpeningMode() ? "lines" : "exercises";
    this.showToast(`Continuing past today's new ${noun} limit`, "info", 2500);
    this.rebuildQueueAndSelect(false);
  }

  renderSummary() {
    if (this.isGamesMode()) {
      const total = this.filtered.length;
      const played = this.filtered.filter((g) => g.attempts > 0).length;
      document.getElementById("drill-summary-text").textContent = total
        ? `${total} ${total === 1 ? "game" : "games"}${played ? ` · ${played} played` : ""}`
        : "";
      return;
    }
    const isOp = this.isOpeningMode();
    const list = this.filtered;
    const total = list.length;
    const tried = list.filter((e) => e.status).length;
    const solved = list.filter((e) => e.status === "solved").length;
    const mastered = list.filter((e) => e.mastered).length;
    const due = list.filter((e) => e.state === "due").length;
    const newCount = list.filter((e) => e.state === "new").length;
    const newCap = isOp
      ? (this.state?.settings?.opening_new_per_day ?? 15)
      : (this.state?.settings?.new_per_day ?? 15);
    const activeSummary = isOp ? this.state?.opening_summary : this.state?.summary;
    const newToday = activeSummary?.new_today ?? 0;
    const newLeft = Math.min(newCount, Math.max(0, newCap - newToday));

    const noun = isOp ? "lines" : "exercises";
    let text = total ? `${total} ${noun}` : "";
    if (tried) text += ` · ${tried} tried · ${solved} solved · ${mastered} mastered`;
    document.getElementById("drill-summary-text").textContent = text;

    const pill = document.getElementById("today-pill");
    const todayText = document.getElementById("today-text");
    if (!total) {
      pill.classList.remove("done");
      todayText.textContent = isOp ? "No lines in view" : "No exercises in view";
    } else if (newCount > 0 && newLeft === 0 && this._capOverridden()) {
      pill.classList.remove("done");
      todayText.textContent = `Today: ${due} due · ${newCount} new (past limit)`;
    } else if (due > 0 || newLeft > 0) {
      pill.classList.remove("done");
      todayText.textContent = `Today: ${due} due · ${newLeft} new`;
    } else {
      pill.classList.add("done");
      const nextDue = activeSummary?.next_due_text;
      const base = newCount > 0 ? "Daily new limit reached" : "All done for today";
      todayText.textContent = nextDue ? `${base} · Next in ${nextDue}` : base;
    }
  }

  renderQueueTable() {
    const tbody = document.getElementById("queue-body");
    document.getElementById("queue-count").textContent = String(this.filtered.length);
    const activeId = this.currentRow?.id;
    const isOp = this.isOpeningMode();
    const dbVal = document.getElementById("filter-db")?.value || "__all__";
    const chVal = document.getElementById("filter-chapter")?.value || "__all__";

    // Context-aware column visibility:
    // - Always drop redundant REPERTOIRE column on Openings (SIDE shows W/B)
    // - Hide filtered BOOK / CHAPTER / SIDE only on compact windowed widths (<= 1680px via CSS)
    const games = this.isGamesMode();
    this._setQueueHead(games);
    const qTable = document.getElementById("queue-table");
    if (qTable) {
      qTable.classList.toggle("is-games", games);
      qTable.classList.toggle("hide-book", isOp);
      qTable.classList.toggle("is-op", isOp);
      qTable.classList.toggle("hide-book-filtered", !isOp && dbVal !== "__all__");
      qTable.classList.toggle("hide-ch-filtered", chVal !== "__all__");
      qTable.classList.toggle("hide-side-filtered", isOp && dbVal !== "__all__");
    }

    tbody.innerHTML = games ? this._gameQueueRowsHtml(activeId) : this.filtered.map((ex) => {
      const resHtml = ex.status === "solved"
        ? ICONS.resGood
        : ex.status === "failed"
          ? ICONS.resBad
          : "";
      let dueCls = "later";
      let dueTxt = ex.due_text;
      if (ex.state === "due") dueCls = "now";
      else if (ex.state === "new") {
        dueCls = ex.is_new ? "new added" : "new";
        dueTxt = ex.is_new ? "NEW" : "new";
      } else if (ex.state === "retired") {
        dueCls = "retired";
      } else if (ex.mastered) {
        dueCls = "mastered";
      }
      const refMatch = String(ex.ref || "").match(/^(.+?)\s+(\(.+\))$/);
      const refHtml = refMatch
        ? `${escapeHtml(refMatch[1])} <span class="ref-parent">${escapeHtml(refMatch[2])}</span>`
        : escapeHtml(ex.ref);
      const movesCol = isOp
        ? (this._openingStartMode() === "branch" ? ex.player_moves_branch : ex.player_moves_full)
        : ex.solver_moves;
      const att = ex.attempts || 0;
      const sol = ex.solved_count || 0;
      const recTxt = att > 0 ? `${sol}/${att}` : "·";
      const recCls = att === 0 ? "is-dim" : (ex.leech ? "bad" : (sol === att && att >= 2 ? "good" : ""));
      const hasStab = ex.stability_text && ex.stability_text !== "—";
      const stabTxt = hasStab ? ex.stability_text : "·";
      const stabCls = !hasStab ? "is-dim" : (ex.mastered ? "mastered" : "");
      return `<tr data-id="${escapeHtml(ex.id)}" class="${ex.id === activeId ? "active" : ""}">
        <td class="col-res">${resHtml}</td>
        <td class="col-due"><span class="due-tag ${dueCls}">${escapeHtml(dueTxt)}</span></td>
        <td class="col-book" title="${escapeHtml(ex.db_label)}">${escapeHtml(ex.db_label)}</td>
        <td class="col-ch" title="${escapeHtml(ex.event || "—")}">${escapeHtml(ex.event || "—")}</td>
        <td class="col-ref" title="${escapeHtml(ex.ref)}">${refHtml}</td>
        <td class="col-side">${ex.side[0]}</td>
        <td class="col-moves">${movesCol}</td>
        <td class="col-rec ${recCls}" title="${att > 0 ? `${sol} passed / ${att} attempts` : "Not attempted yet"}">${recTxt}</td>
        <td class="col-stab ${stabCls}" title="${hasStab ? `FSRS stability: ${ex.stability_text}` : "No stability yet"}">${escapeHtml(stabTxt)}</td>
        <td class="col-menu"><button class="row-menu-btn" data-menu-id="${escapeHtml(ex.id)}" title="Options">⋯</button></td>
      </tr>`;
    }).join("");
    const query = document.getElementById("queue-search")?.value.trim();
    if (!this.filtered.length && query) {
      tbody.innerHTML = `<tr class="queue-empty"><td colspan="10">No ${games ? "games" : isOp ? "lines" : "exercises"} match ` +
        `“${escapeHtml(query)}”. Press Escape to clear the search.</td></tr>`;
    }

    tbody.querySelectorAll("tr").forEach((tr) => {
      const id = tr.dataset.id;
      tr.addEventListener("click", (e) => {
        if (e.target.closest(".row-menu-btn")) return;
        const ex = this.filtered.find((x) => x.id === id);
        if (ex && (!this.currentRow || ex.id !== this.currentRow.id)) {
          this.loadExercise(ex);
        }
      });
      tr.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        const ex = this.filtered.find((x) => x.id === id);
        if (ex) this.openContextMenu(e.clientX, e.clientY, ex);
      });
    });

    tbody.querySelectorAll(".row-menu-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = btn.dataset.menuId;
        const ex = this.filtered.find((x) => x.id === id);
        const rect = btn.getBoundingClientRect();
        if (ex) this.openContextMenu(rect.left - 150, rect.bottom + 4, ex);
      });
    });
  }

  _highlightQueueRow(exId) {
    const tbody = document.getElementById("queue-body");
    // The column headers are sticky: pad the scroll area by their height so scrolling a row into
    // view doesn't leave it underneath them.
    const wrap = tbody.closest(".queue-table-wrap");
    const head = wrap?.querySelector("thead");
    if (wrap && head) wrap.style.scrollPaddingTop = `${head.offsetHeight}px`;
    tbody.querySelectorAll("tr").forEach((tr) => {
      const on = tr.dataset.id === exId;
      tr.classList.toggle("active", on);
      if (on) tr.scrollIntoView({ block: "nearest" });
    });
  }

  // ------------------------------------------------------------- context menu
  openContextMenu(x, y, ex) {
    const menu = document.getElementById("context-menu");
    const isRetired = ex.state === "retired";
    const isGame = ex.kind === "game";
    const isOp = !isGame && (ex.kind === "opening" || this.isOpeningMode());
    const noun = isOp ? "line" : "exercise";
    const detailEp = isGame
      ? `/api/game/${encodeURIComponent(ex.id)}`
      : isOp ? `/api/opening/${encodeURIComponent(ex.id)}` : `/api/exercise/${encodeURIComponent(ex.id)}`;
    menu.innerHTML = (isGame ? "" : `
      <button class="ctx-item" data-act="${isRetired ? "unretire" : "retire"}">${isRetired ? `Unretire ${noun}` : `Retire ${noun}`}</button>
      <button class="ctx-item" data-act="reset">Reset SRS progress</button>
      <div class="ctx-sep"></div>`) + `
      <button class="ctx-item" data-act="open_lichess">Analyze on Lichess</button>
      <button class="ctx-item" data-act="copy_fen">Copy starting FEN</button>
      <button class="ctx-item" data-act="copy_pgn">Copy PGN</button>
    `;
    menu.classList.remove("hidden");
    const mw = menu.offsetWidth || 195;
    const mh = menu.offsetHeight || 175;
    const left = Math.min(x, window.innerWidth - mw - 10);
    const top = Math.min(y, window.innerHeight - mh - 10);
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;

    menu.querySelectorAll(".ctx-item").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const act = btn.dataset.act;
        this.hideContextMenu();
        if (act === "open_lichess") {
          if (this.currentDetail && this.currentDetail.id === ex.id) {
            await this.openCurrentOnLichess();
          } else {
            const det = await apiGet(detailEp);
            await this.openLichessForDetail(det);
          }
        } else if (act === "copy_fen") {
          await navigator.clipboard.writeText(ex.fen);
          this.showToast("Copied starting FEN.", "info", 2000);
        } else if (act === "copy_pgn") {
          const det = await apiGet(detailEp);
          await navigator.clipboard.writeText(det.pgn);
          this.showToast("Copied PGN.", "info", 2000);
        } else {
          const name = isOp ? `${ex.event} · ${ex.ref}` : `${ex.db_label} ${ex.ref}`;
          if (act === "reset") {
            const ok = window.confirm(
              `Reset progress for ${name}?\n\nIts review history is cleared and it becomes new again. ` +
              "This can't be undone."
            );
            if (!ok) return;
          }
          try {
            const st = isOp
              ? await apiPost("/api/opening/action", { line_id: ex.id, action: act })
              : await apiPost("/api/exercise/action", { exercise_id: ex.id, action: act });
            this.applyServerState(st);
            this.rebuildQueueAndSelect();
            if (act === "reset") this.showToast(`Progress reset for ${name}.`, "info", 3000);
          } catch (err) {
            this.showToast(`Could not ${act} ${noun}: ${err.message}`, "bad");
          }
        }
      });
    });
  }

  hideContextMenu() {
    document.getElementById("context-menu").classList.add("hidden");
  }
});
