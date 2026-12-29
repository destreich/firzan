/**
 * Firzan: Filtering and ordering the queue, the daily new-item cap, the queue table and its context menu.
 */

// While opening lines are due, a new one comes up after every this many reviewed that day
const REVIEWS_PER_NEW_LINE = 5;

mixinMethods(FirzanApp, class QueueMethods {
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
    this._syncOrderHint(isOp, orderVal, statusVal);
    // The item on the board stays listed until you move on, even once drilling it takes it out of
    // the status filter (no longer due, now failed, ...), so it stays highlighted
    const cur = this.currentRow;
    const keepId = cur && (isOp ? cur.kind === "opening" : cur.kind !== "opening") ? cur.id : null;
    this._queueKeptId = null;

    const list = all.filter((ex) => {
      if (terms.length && !this._matchesSearch(ex, terms)) return false;
      if (isOp) {
        if (this._lineScope && !this._lineScope.ids.has(ex.id)) return false;
        if (dbVal !== "__all__" && ex.side !== dbVal) return false;
      } else {
        if (dbVal !== "__all__" && ex.db_label !== dbVal) return false;
      }
      if (!itemInChapterFilter(ex, chVal)) return false;
      if (ex.id === keepId && !this._passesStatusFilter(ex, statusVal, hideRetired)) {
        this._queueKeptId = ex.id;
        return true;
      }
      return this._passesStatusFilter(ex, statusVal, hideRetired);
    });
    return this._sortQueue(list, orderVal, isOp, statusVal);
  }

  _passesStatusFilter(ex, statusVal, hideRetired) {
    if (hideRetired && statusVal !== "retired" && ex.state === "retired") return false;
    if (statusVal === "due_new" && ex.state !== "due" && ex.state !== "new") return false;
    if (statusVal === "due" && ex.state !== "due") return false;
    if (statusVal === "new" && ex.state !== "new") return false;
    if (statusVal === "started" && !ex.status) return false;
    if (statusVal === "added" && !ex.is_new) return false;
    if (statusVal === "failed" && ex.status !== "failed") return false;
    if (statusVal === "struggling" && ex.form !== "struggling") return false;
    if (statusVal === "leeches" && !ex.leech) return false;
    if (statusVal === "mastered" && !ex.mastered) return false;
    if (statusVal === "retired" && ex.state !== "retired") return false;
    return true;
  }

  _sortQueue(list, orderVal, isOp, statusVal = "") {
    if (orderVal === "book") {
      list.sort((a, b) => a.db_name.localeCompare(b.db_name) || a.order_index - b.order_index);
    } else if (orderVal === "hardest") {
      // Most trouble in the last five reviews first (see srs.recent_trouble); with Status on
      // Leeches, most lapses first. The Trouble cards on Stats rank the same way.
      const trouble = statusVal === "leeches"
        ? (a, b) => (b.lapses || 0) - (a.lapses || 0) || (b.difficulty ?? 0) - (a.difficulty ?? 0)
        : (a, b) => (b.trouble || 0) - (a.trouble || 0);
      list.sort((a, b) => Number(Boolean(b.status)) - Number(Boolean(a.status)) || trouble(a, b) ||
        (a.stability ?? 1e9) - (b.stability ?? 1e9));
    } else if (orderVal === "played" && isOp) {
      // Most reached in your Lichess games first, the most recent breaking ties
      list.sort((a, b) => (b.played || 0) - (a.played || 0) || (b.played_last || 0) - (a.played_last || 0) ||
        a.db_name.localeCompare(b.db_name) || a.order_index - b.order_index);
    } else if (orderVal === "random") {
      this._seededShuffle(list, this._randomSeed);
    } else {
      // Review: due (just failed first, then lines your Lichess games went wrong on, then lowest
      // predicted recall) -> new ones you can still start today -> later -> other new ones -> retired
      const rank = { due: 0, new: 3, later: 2, retired: 4 };
      const byNew = this._newRowOrder(isOp);
      const today = this._newRowsForToday(list, byNew);
      const rankOf = (row) => (today.has(row.id) ? 1 : rank[row.state] ?? 9);
      list.sort((a, b) => {
        const ra = rankOf(a);
        const rb = rankOf(b);
        if (ra !== rb) return ra - rb;
        if (a.state === "due") {
          const fa = a.status === "failed" ? 0 : 1;
          const fb = b.status === "failed" ? 0 : 1;
          if (fa !== fb) return fa - fb;
          const lichess = this._lichessPriority(b) - this._lichessPriority(a);
          if (lichess) return lichess;
          const retDiff = (a.retrievability ?? 0) - (b.retrievability ?? 0);
          if (Math.abs(retDiff) > 1e-6) return retDiff;
          return (a.due || 0) - (b.due || 0);
        }
        if (a.state === "later") {
          return (a.due || 0) - (b.due || 0);
        }
        return byNew(a, b);
      });
    }
    return list;
  }

  // The order new rows come up in: lines your Lichess games reach first (training.new_line_order),
  // then book order
  _newRowOrder(isOp) {
    const place = new Map((isOp ? this.state?.training?.new_order || [] : []).map((id, i) => [id, i]));
    return (a, b) => {
      const pa = place.get(a.id) ?? Infinity;
      const pb = place.get(b.id) ?? Infinity;
      if (pa !== pb) return pa - pb;
      return a.db_name.localeCompare(b.db_name) || a.order_index - b.order_index;
    };
  }

  // Ids of the new rows in `list` you can still start today: the first few of each kind, up to
  // what is left of its daily limit (all of them once you've lifted the limit)
  _newRowsForToday(list, byNew) {
    const fresh = list.filter((e) => e.state === "new");
    if (this._capOverridden()) return new Set(fresh.map((e) => e.id));
    const left = {};
    return new Set(fresh.sort(byNew).filter((e) => {
      const kind = this._kind(e);
      left[kind] ??= this._left(kind);
      return left[kind]-- > 0;
    }).map((e) => e.id));
  }

  // The Order dropdown's tooltip says what the chosen order does
  _syncOrderHint(isOp, order, status) {
    const hints = {
      review: isOp
        ? "Due lines first: ones you just failed, then lines your Lichess games left the repertoire on, then the ones you're most likely to have forgotten. New lines are mixed in, up to your daily limit, starting with the ones your Lichess games reach most. In the list, lines you've started come next, soonest review first, then the rest of the new ones."
        : "Due items first: ones you just failed, then the ones you're most likely to have forgotten. New items follow, up to your daily limit. In the list, ones you've started come next, soonest review first, then the rest of the new ones.",
      book: "In book and chapter order.",
      hardest: status === "leeches" ? "Most lapses first, then highest difficulty." : "Most Again and Hard ratings in the last five reviews first, then the weakest memory.",
      played: "Lines reached most often in your Lichess games first.",
      random: "Shuffled. The order holds while you work through it.",
    };
    document.getElementById("filter-order").title = hints[order] || "";
    document.getElementById("filter-db").title = isOp ? "Show your lines as White, as Black, or both" : "Show the exercises of one book";
    document.getElementById("filter-status").title = {
      all: "Every card, whatever its state. Pick a status to narrow the queue.",
      due_new: "Cards due now, and new ones up to your daily limit.",
      due: "Cards due for review now.",
      new: "Cards you haven't started yet.",
      started: "Cards you have reviewed at least once.",
      added: "Cards added to your books lately that you haven't started yet.",
      failed: "Cards you missed on their last review.",
      struggling: "Cards you missed last time, or rated Again or Hard in two of the last three reviews.",
      leeches: "Cards that keep slipping: missed again after you'd learned them at least twice, or once for a very difficult card.",
      mastered: "Cards with a memory of 21 days or more.",
      retired: "Cards you took out of your drills. Untick Hide retired to see them among the others.",
    }[status] || "";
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
  // The words (or "quoted exact phrases") typed in the queue's search box, lower case
  _searchTerms() {
    const q = (document.getElementById("queue-search")?.value || "").trim().toLowerCase();
    if (!q) return [];
    const out = [];
    const re = /"([^"]+)"|(\S+)/g;
    let m;
    while ((m = re.exec(q)) !== null) {
      if (m[1]) out.push({ exact: true, text: m[1].trim() });
      else if (m[2]) out.push({ exact: false, text: m[2] });
    }
    return out.filter((t) => t.text);
  }

  _matchesSearch(ex, terms) {
    const fields = [
      ex.db_label, ex.event, ex.ref, ex.players, ex.side, ex.year, ex.eco, ex.site, ex.annotator,
      ex.blunder_phase, ex.blunder_subphase, ex.blunder_situation,
      ex.kind === "game" ? ex.result : "",
    ].filter(Boolean).map((s) => String(s).toLowerCase());
    const hay = fields.join(" ");
    return terms.every((t) => {
      if (typeof t === "string") return hay.includes(t);
      if (t.exact) return fields.some((f) => f === t.text);
      return hay.includes(t.text);
    });
  }

  // Typing narrows the list but leaves the item on the board alone; click a row (or press Enter)
  // to open one
  onQueueSearch() {
    this._relistQueue();
  }

  // Works the list out again, leaving the item on the board alone
  _relistQueue() {
    this.filtered = this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();
    if (this.currentRow) this._highlightQueueRow(this.currentRow.id);
    this._updateActionButtons();
  }

  // The list again after a change that isn't yours. While you drill Hardest first, rows keep their
  // places: the item you just passed ranks lower now, and Next would skip the ones it moved past.
  _refreshFiltered() {
    const places = new Map(this.filtered.map((e, i) => [e.id, i]));
    this.filtered = this._computeFilteredQueue();
    if (this._browsing || !this.currentRow || document.getElementById("filter-order").value !== "hardest") return;
    const place = (e) => places.get(e.id) ?? places.size;
    this.filtered.sort((a, b) => place(a) - place(b));
  }

  clearQueueSearch() {
    const inp = document.getElementById("queue-search");
    if (!inp.value) return false;
    inp.value = "";
    this.onQueueSearch();
    return true;
  }

  // Ranked practice follows the global ranking even when tiles are grouped by chapter.
  _visualQueueList() {
    if (!this.isGamesMode() && document.getElementById("filter-order").value === "hardest") {
      return this.filtered;
    }
    if (this._queueView() === "grid" && this._gridOrdered?.length) {
      return this._gridOrdered;
    }
    return this.filtered;
  }

  // While searching, Next walks down the matches: the item after the current one in view, or the
  // first match when the item on the board isn't one of them
  _searchNextRow() {
    const list = this._visualQueueList();
    if (!this.currentRow) return list[0] || null;
    const inList = list.some((e) => e.id === this.currentRow.id);
    return inList ? this._neighbour(1) : (list[0] || null);
  }

  _setBrowsing(browse) {
    this._browsing = browse;
    if (browse) this._dueRun = false;
    document.getElementById("page-drills").classList.toggle("browsing", browse);
    this._updateReviewDueButton();
  }

  startQueue() {
    this._setBrowsing(false);
    this.rebuildQueueAndSelect(false);
  }

  rebuildQueueAndSelect(keepCurrent = true) {
    this.filtered = this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();

    if (this._browsing) return;
    if (keepCurrent && this.isGamesMode() && this.currentDetail?.temporary) {
      this._highlightQueueRow(null);
      this._updateBoardFooter();
      return;
    }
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
      this.loadExercise(this._visualQueueList()[0]);
    }
  }

  // ------------------------------------------------------------- daily new cap
  _todayKey() {
    if (this.state?.study_day) return this.state.study_day;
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
    const newToday = this.state?.training?.limits?.[isOp?"opening":"exercise"]?.started ?? summ?.new_today ?? 0;
    return { cap, newToday, left: Math.max(0, cap - newToday), overridden: this._capOverridden() };
  }

  // The daily queue (due first, then new up to the cap, then stop) applies to the FSRS review
  // order with the scheduling-oriented status filters. Explicit orders (book, random, hardest)
  // and targeted filters (failed, struggling, leeches, mastered, retired) keep plain list browsing.
  _usesDailyQueue() {
    if (this.isGamesMode()) return false;
    const order = document.getElementById("filter-order").value;
    const status = document.getElementById("filter-status").value;
    return order === "review" && ["all", "due_new", "due", "new", "started", "added"].includes(status) &&
      this._searchTerms().length === 0;
  }

  _pickReviewItem(afterRow = null) {
    const excludeId = typeof afterRow === "string" ? afterRow : afterRow?.id || null;
    const pool = this.filtered.filter((e) => e.id !== excludeId);
    const mixed = this._newLineAmongReviews(excludeId, afterRow);
    if (mixed) return { row: mixed };
    const due = pool.find((e) => e.state === "due");
    if (due) return { row: due };
    // In their own order: the list puts today's new rows above the others
    const allNew=pool.filter(e=>e.state==="new").sort(this._newRowOrder(this.isOpeningMode()));
    const info = this._newCapInfo();
    const fresh=allNew.filter(e=>info.overridden || this._left(this._kind(e))>0);
    if (fresh.length) {
      // Lines your games reach come in that order; the rest go on from where you are in the book
      const ranked = this.state.training?.new_order?.includes(fresh[0].id);
      if (!ranked && afterRow && typeof afterRow === "object" && afterRow.db_name !== undefined) {
        const after = fresh.find((e) =>
          (e.db_name.localeCompare(afterRow.db_name) || (e.order_index - afterRow.order_index)) > 0
        );
        if (after) return { row: after };
      }
      return { row: fresh[0] };
    }
    if (allNew.length) {
      // Book exercises and Game mistakes each have a limit: report the kinds still waiting here
      const kinds = [...new Set(allNew.map((e) => this._kind(e)))]
        .map((kind) => ({ kind, started: this.state.training.limits[kind].started, cap: this._newAllowed(kind) }));
      return { capReached: true, newRemaining: allNew.length, kinds };
    }
    return { done: true };
  }

  // New lines would never come up while reviews pile up, so on Openings one is due after every few
  // reviews of the day, within the daily limit. Null when it isn't time for one, when the filters
  // leave new lines out, or when you just passed over one (its turn comes after the next review).
  _newLineAmongReviews(excludeId, afterRow) {
    const limit = this.state?.training?.limits?.opening;
    if (!this.isOpeningMode() || !limit || afterRow?.state === "new" || this._left("opening") <= 0) return null;
    if (limit.started >= Math.floor((limit.reviewed || 0) / REVIEWS_PER_NEW_LINE)) return null;
    const isFresh = (e) => e.state === "new" && e.id !== excludeId;
    if (!this._dueRun) return this.filtered.find(isFresh) || null;
    return this._sortQueue(this.state.openings.filter(isFresh), "review", true)[0] || null;
  }

  // The Review button narrows the queue to what's due. Once that is done, today's new items follow.
  _endDueRun() {
    if (!this._dueRun || this._newSlotsToday() <= 0) return;
    if (this.filtered.some((e) => e.state === "due" && e.id !== this.currentRow?.id)) return;
    this._dueRun = false;
    document.getElementById("filter-status").value = "all";
    this.filtered = this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();
  }

  _loadPickOrPanel(pick) {
    if (pick.row) this.loadExercise(pick.row);
    else this.showQueueDonePanel(pick);
  }

  // Done here, but reviews are due on the other page (Drills or Openings): show the button that
  // starts them and return the sentence that says so
  _offerOtherPage() {
    const isOp = this.isOpeningMode();
    const due = (isOp ? this.state?.summary : this.state?.opening_summary)?.due || 0;
    if (!due) return "";
    const what = `${due} ${isOp ? "exercise" : "opening line"}${due === 1 ? "" : "s"}`;
    const btn = document.getElementById("btn-review-other");
    btn.textContent = `Review ${what}`;
    btn.title = `Go to ${isOp ? "Drills" : "Openings"} and review what's due there`;
    btn.classList.remove("hidden");
    return `${what} still due on ${isOp ? "Drills" : "Openings"}.`;
  }

  actionReviewOther() {
    this.showPage(this.isOpeningMode() ? "drills" : "openings", true);
    this.reviewDue();
  }

  showQueueDonePanel(pick) {
    this.showEmptyState();
    // The Due filter (Review due sets it) or Started, which leaves new ones out, ran out: say so,
    // rather than "all done for today"
    const dueOnly = !pick.dueNow && ["due", "started"].includes(document.getElementById("filter-status").value);
    this._queuePanel = pick.dueNow ? "due" : (dueOnly ? "due_done" : (pick.capReached ? "cap" : "done"));
    this._updateReviewDueButton();
    const isOp = this.isOpeningMode();
    const noun = isOp ? "lines" : "exercises";
    const summ = isOp ? this.state?.opening_summary : this.state?.summary;
    const retries = (isOp?this.state.openings:this.state.exercises).filter(r=>r.status==="failed" && r.state==="later").length;
    const nextDue = summ?.next_due_text ? `Next review due in ${summ.next_due_text}.` : "";
    document.getElementById("coach-breadcrumb").textContent = isOp ? "Openings" : "Exercises";
    const other = pick.dueNow ? "" : this._offerOtherPage();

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
      const count = (n, kind) => {
        const what = kind === "opening" ? "line" : kind === "personal" ? "mistake card" : "exercise";
        return `${n} new ${what}${n === 1 ? "" : "s"}`;
      };
      const newToday = pick.kinds.reduce((n, k) => n + k.started, 0);
      const cap = pick.kinds.reduce((n, k) => n + k.cap, 0);
      const started = pick.kinds.filter((k) => k.started || pick.kinds.length === 1)
        .map((k) => count(k.started, k.kind)).join(" and ");
      let strong;
      if (cap === 0) strong = `✓ New ${noun} are paused (daily limit is 0).`;
      else if (newToday > cap) strong = `✓ You've started ${started} today, over your daily limit of ${cap}.`;
      else strong = `✓ You've started ${started} today: that's your daily limit.`;
      this.setFeedback(
        "good",
        strong,
        [
          `${pick.newRemaining} more new ${isOp ? "lines" : "cards"} waiting.`,
          nextDue,
          other,
        ].filter(Boolean).join(" ")
      );
      document.getElementById("btn-keep-going").classList.remove("hidden");
    } else if (retries && !summ.due) {
      document.getElementById("coach-title").textContent = "Waiting for review";
      this.setFeedback("neutral", `${retries} pending for another try.`, [nextDue, other].filter(Boolean).join(" "));
      if (dueOnly) document.getElementById("btn-show-all-statuses").classList.remove("hidden");
    } else if (dueOnly) {
      document.getElementById("coach-title").textContent = "All due reviews done";
      const all = isOp ? (this.state?.openings || []) : (this.state?.exercises || []);
      const fresh = all.filter((e) => e.state === "new").length;
      const info = this._newCapInfo();
      const waiting = fresh && (info.left > 0 || info.overridden)
        ? `${fresh} new ${fresh === 1 ? noun.slice(0, -1) : noun} waiting.`
        : "";
      this.setFeedback("good", "✓ You've reviewed everything that was due.", [waiting, nextDue, other].filter(Boolean).join(" "));
      document.getElementById("btn-show-all-statuses").classList.remove("hidden");
    } else {
      document.getElementById("coach-title").textContent = "All done for today";
      this.setFeedback(
        "good",
        `✓ Nothing is due right now.`,
        [nextDue, other].filter(Boolean).join(" ")
      );
    }
    this._updateActionButtons();
  }

  actionReviewNow() {
    this.rebuildQueueAndSelect(false);
  }

  // From the "all due reviews done" panel: back to every status, and on with the queue
  actionShowAllStatuses() {
    document.getElementById("filter-status").value = "all";
    this._refreshChapterKeepingPick();
    this._persistFilters();
    this.rebuildQueueAndSelect(false);
  }

  actionKeepGoing() {
    this._newCapOverride[this.trainerMode] = this._todayKey();
    const noun = this.isOpeningMode() ? "lines" : "exercises";
    this.showToast(`Continuing past today's new ${noun} limit`, "info", 2500);
    this.rebuildQueueAndSelect(false);
  }

  // Review due: every due card on this page (as the sidebar badge counts them), whatever the
  // filters were, most urgent first; the first one opens on the board
  reviewDue(status = null) {
    if (!this.state || this.isGamesMode()) return;
    const isOp = this.isOpeningMode();
    const search = document.getElementById("queue-search");
    if (search.value) search.value = "";
    document.getElementById("filter-db").value = "__all__";
    this.state.settings[isOp ? "opening_filter_side" : "filter_db"] = "__all__";
    this.refreshChapterOptions("__all__");
    const due = (isOp ? this.state.opening_summary : this.state.summary)?.due || 0;
    document.getElementById("filter-status").value = status || (due ? "due" : "new");
    document.getElementById("filter-order").value = "review";
    // Not saved: your own filters come back next time (Reset shows the queue is narrowed)
    this._dueRun = document.getElementById("filter-status").value === "due";
    this.startQueue();
  }

  // Openings with only some lines in the queue: the ones through a position on the Explorer page.
  // The ones giving you most trouble come first, then the weakest memory; new ones come last.
  // `move`: what the lines have in common ("" for every line); `label`: what to call that
  drillLines(ids, side, move, label = null) {
    const rows = this.state.openings.filter((r) => ids.includes(r.id) && r.state !== "retired");
    if (!rows.length) return;
    this.showPage("openings", true);
    document.getElementById("queue-search").value = "";
    document.getElementById("filter-db").value = side;
    this.refreshChapterOptions("__all__");
    document.getElementById("filter-status").value = "all";
    document.getElementById("filter-order").value = "hardest";
    document.getElementById("filter-hide-retired").checked = true;
    // Not saved: your own filters come back with the next page you open
    const scopeLabel = label || (move ? `Through ${move}` : "");
    if (scopeLabel) this._lineScope = { ids: new Set(rows.map((r) => r.id)), move: move || "", label: scopeLabel };
    this._renderLineScope();
    this.startQueue();
  }

  _clearLineScope() {
    if (!this._lineScope) return;
    this._lineScope = null;
    this._renderLineScope();
    if (this.isOpeningMode()) this._restoreModeFiltersFromSettings();
  }

  _renderLineScope() {
    const btn = document.getElementById("line-scope");
    btn.classList.toggle("hidden", !this._lineScope);
    btn.innerHTML = this._lineScope ? `<span>${escapeHtml(this._lineScope.label)}</span><span aria-hidden="true">✕</span>` : "";
  }

  // Every filter on this page back to its default (All, the default order, retired hidden) and
  // the search cleared; the item on the board stays if it's still in the queue
  resetFilters() {
    if (!this.state) return;
    this._clearLineScope();
    const defaults = this.isGamesMode()
      ? { game_filter_db: "__all__", game_filter_era: "__all__", game_filter_status: "all", game_filter_order: "collection" }
      : this.isOpeningMode()
      ? {
          opening_filter_side: "__all__", opening_filter_chapter: "__all__", opening_filter_status: "all",
          opening_filter_order: "review", opening_filter_hide_retired: true,
        }
      : {
          filter_db: "__all__", filter_chapter: "__all__", filter_status: "all",
          filter_order: "review", filter_hide_retired: true,
        };
    Object.assign(this.state.settings, defaults);
    document.getElementById("queue-search").value = "";
    // Both rebuild the dropdowns from the settings (the Book list, then its Chapter or Era list)
    if (this.isGamesMode()) this.refreshBookOptions();
    else this._restoreModeFiltersFromSettings();
    this._persistFilters();
    this.rebuildQueueAndSelect();
  }

  // The one start button (Drills and Openings): Review the due items, or Learn new ones when
  // nothing is due; hidden while you're drilling, back when you browse or the queue is done
  _updateReviewDueButton() {
    const btn = document.getElementById("btn-review-due");
    if (!btn) return;
    const isOp = this.isOpeningMode();
    const summ = isOp ? this.state?.opening_summary : this.state?.summary;
    const due = summ?.due || 0;
    const fresh = this._newSlotsToday();
    const reviewing = !this._browsing && Boolean(this.currentRow) && !this._queuePanel;
    btn.classList.toggle("hidden", reviewing);
    btn.disabled = !due && !fresh;
    btn.dataset.start = due ? "due" : "new";
    const noun = isOp ? (due === 1 || fresh === 1 ? "line" : "lines") : (due === 1 || fresh === 1 ? "exercise" : "exercises");
    document.getElementById("review-due-text").textContent = due ? `Review ${due} due` : fresh ? `Learn ${fresh} new` : "Nothing due";
    btn.title = due
      ? `Review the ${due} ${noun} due, most urgent first`
      : fresh ? `Start today's ${fresh} new ${noun}` : "Nothing is due for review right now";
  }

  // New items you can still start today in this mode (each kind within its daily limit)
  _newSlotsToday() {
    if (!this.state || this.isGamesMode()) return 0;
    const isOp = this.isOpeningMode();
    const rows = isOp ? this.state.openings : this.state.exercises;
    if (this._capOverridden()) return rows.filter((e) => e.state === "new").length;
    return (isOp ? ["opening"] : ["exercise", "personal"]).reduce((sum, k) =>
      sum + Math.min(this._left(k), rows.filter((e) => this._kind(e) === k && e.state === "new").length), 0);
  }


  _filtersAreDefault() {
    const search = document.getElementById("queue-search")?.value.trim() || "";
    if (search || this._lineScope) return false;
    if (this.isGamesMode()) {
      return document.getElementById("filter-db").value === "__all__" &&
        document.getElementById("filter-game-era").value === "__all__" &&
        document.getElementById("filter-game-status").value === "all" &&
        document.getElementById("filter-game-order").value === "collection";
    }
    return document.getElementById("filter-db").value === "__all__" &&
      document.getElementById("filter-chapter").value === "__all__" &&
      document.getElementById("filter-status").value === "all" &&
      document.getElementById("filter-order").value === "review" &&
      document.getElementById("filter-hide-retired").checked;
  }

  _updateResetFiltersButton() {
    const btn = document.getElementById("btn-reset-filters");
    if (btn) btn.classList.toggle("hidden", this._filtersAreDefault());
  }

  renderSummary() {
    this._updateReviewDueButton();
    this._updateResetFiltersButton();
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
    const due = list.filter((e) => e.state === "due").length;
    const newCount = list.filter((e) => e.state === "new").length;
    const newCap = isOp
      ? (this.state?.settings?.opening_new_per_day ?? 15)
      : (this.state?.settings?.new_per_day ?? 15);
    const activeSummary = isOp ? this.state?.opening_summary : this.state?.summary;
    const newToday = this.state.training?.limits?.[isOp?"opening":"exercise"]?.started ?? activeSummary?.new_today ?? 0;
    // The same count the start button uses: the suggested limit applies when it is on
    const newLeft = this._capOverridden()
      ? Math.min(newCount, Math.max(0, newCap - newToday))
      : Math.min(newCount, this._newSlotsToday());

    // Counts for the whole page (not the filtered list), plus how many the filters show
    const noun = isOp ? "lines" : "exercises";
    const allRows = (isOp ? this.state.openings : this.state.exercises) || [];
    const allStarted = allRows.filter((e) => e.status).length;
    const allMastered = allRows.filter((e) => e.mastered).length;
    let text = allRows.length ? `${allRows.length} ${noun}` : "";
    if (allStarted) text += ` · ${allStarted} started · ${allMastered} mastered`;
    if (total !== allRows.length) text += ` · ${total} shown`;
    document.getElementById("drill-summary-text").textContent = text;

    const pill = document.getElementById("today-pill");
    const todayText = document.getElementById("today-text");
    const capTxtEl = document.getElementById("session-cap-text");
    if (capTxtEl) capTxtEl.textContent = "Limits";
    const personal = this.state.training?.limits?.personal;
    document.getElementById("limit-breakdown").textContent = isOp || !personal ? "" :
      `Game mistakes · ${personal.started} / ${personal.cap} new today`;
    const popTodayEl = document.getElementById("cap-pop-today");
    if (popTodayEl) popTodayEl.textContent = `${newToday} / ${newCap} new today`;
    const popNoteEl = document.getElementById("cap-pop-note");
    if (popNoteEl) {
      const nextDue = activeSummary?.next_due_text;
      const lowered = this._loweredLimitText();
      popNoteEl.textContent = (lowered ? `${lowered} ` : "") + (due > 0
        ? `${due} due now${nextDue ? ` · Next in ${nextDue}` : ""}`
        : (nextDue ? `Nothing due now · Next in ${nextDue}` : "Nothing scheduled yet."));
    }

    let summaryLine;
    if (!total) {
      pill.classList.remove("done");
      summaryLine = isOp ? "No lines in view" : "No exercises in view";
    } else if (newCount > 0 && newLeft === 0 && this._capOverridden()) {
      pill.classList.remove("done");
      summaryLine = `Today: ${due} due · ${newCount} new (past limit)`;
    } else if (due > 0 || newLeft > 0) {
      pill.classList.remove("done");
      summaryLine = `Today: ${due} due · ${newLeft} new`;
    } else {
      pill.classList.add("done");
      const nextDue = activeSummary?.next_due_text;
      const base = newCount > 0 ? "Daily new limit reached" : "All done for today";
      summaryLine = nextDue ? `${base} · Next in ${nextDue}` : base;
    }
    todayText.textContent = summaryLine;

    // Session progress bar (in topbar session pill + Zen focus mode top edge)
    // Tracks real items completed today (both due reviews and new cards) against today's goal.
    const modeRows=isOp?this.state.openings:this.state.exercises;
    const waiting=modeRows.filter(e=>e.status==="failed" && e.state==="later").length;
    const kinds = isOp ? ["opening"] : ["exercise", "personal"];
    const fresh = Object.fromEntries(kinds.map((k) =>
      [k, Math.min(this._left(k), modeRows.filter((e) => this._kind(e) === k && e.state === "new").length)]));
    const slots = kinds.reduce((sum, k) => sum + fresh[k], 0);
    const timeLeft = this._aboutTime(this._secondsFor(Object.fromEntries(kinds.map((k) => [k, fresh[k] +
      modeRows.filter((e) => this._kind(e) === k && (e.state === "due" || (e.status === "failed" && e.state === "later"))).length]))));
    const remaining = (activeSummary?.due ?? due) + slots + waiting;
    if (total) {
      const parts = [`${activeSummary?.due ?? due} due`, `${slots} new`];
      if (waiting) parts.push(`${waiting} ${waiting === 1 ? "retry" : "retries"} soon`);
      if (timeLeft) parts.push(timeLeft.replace("about ", "~"));
      if (remaining) todayText.textContent = parts.join(" · ");
    }
    pill.classList.toggle("done",remaining===0);
    const doneToday = activeSummary?.reviewed_today ?? 0;
    const goalTotal = doneToday + remaining;
    const isGoalDone = goalTotal > 0 && remaining === 0;
    const progPct = !total || goalTotal === 0 ? 0 : isGoalDone ? 100 : Math.round((doneToday / goalTotal) * 100);
    // Every kind on this page, as in the count of new cards still to start
    const startedToday = kinds.reduce((sum, k) => sum + (this.state.training?.limits?.[k]?.started || 0), 0);
    const progTip = isGoalDone
      ? `Reviewed today · ${doneToday} solved (${startedToday} new)`
      : goalTotal > 0
        ? `Today's progress: ${doneToday} / ${goalTotal} solved (${progPct}%) · ${remaining} left`
        : "Nothing due today";
    const nextUp = activeSummary?.next_due_text;
    setHud(pill, {
      title: "Today",
      badge: goalTotal > 0 ? `${progPct}%` : "Nothing due",
      badgeCls: isGoalDone ? "good" : "",
      bar: goalTotal > 0 ? [{ pct: progPct, color: isGoalDone ? "var(--good)" : "var(--accent)" }] : [],
      rows: [
        { k: "Reviewed today", v: `${doneToday}` },
        { k: "Due now", v: `${activeSummary?.due ?? due}`, cls: (activeSummary?.due ?? due) ? "due" : "is-dim" },
        ...(waiting ? [{ k: waiting === 1 ? "Retry soon" : "Retries soon", v: `${waiting}`, cls: "bad" }] : []),
        { k: "New still to start", v: `${slots}`, cls: slots ? "" : "is-dim" },
        ...(timeLeft ? [{ k: "Time for these", v: timeLeft }] : []),
      ],
      note: [
        fresh.personal ? `New: ${fresh.exercise} from your books, ${fresh.personal} from Game mistakes.` : "",
        this._loweredLimitText(),
      ].filter(Boolean).join(" "),
      footLeft: `${startedToday} new started today`,
      footRight: nextUp ? `Next in ${nextUp}` : "",
    }, progTip);
    const spFill = document.getElementById("session-progress-fill");
    if (spFill) {
      spFill.style.width = `${progPct}%`;
      spFill.classList.toggle("is-done", isGoalDone);
    }
    const zenFill = document.getElementById("zen-progress-fill");
    if (zenFill) {
      zenFill.style.width = `${progPct}%`;
      zenFill.classList.toggle("is-done", isGoalDone);
    }
    const zenText = document.getElementById("zen-session-text");
    if (zenText) zenText.textContent = todayText.textContent;
  }

  // "Suggested limit today: 4 new instead of 5.", when the suggested limit is below yours
  _loweredLimitText() {
    const kind = this.isOpeningMode() ? "opening" : "exercise";
    const { recommended } = this.state?.training?.limits?.[kind] || {};
    const { cap } = this._newCapInfo();
    return this._training().adaptive && !this._capOverridden() && recommended < cap
      ? `Suggested limit today: ${recommended} new instead of ${cap}.` : "";
  }

  // Does the Chapter filter cover a single chapter (a chapter, or a family of one)?
  _chapterFilterIsSingle(chVal) {
    if (!chVal || chVal === "__all__") return false;
    if (!parseFamilyFilter(chVal)) return true;
    const chapters = new Set();
    const all = this.isOpeningMode() ? (this.state?.openings || []) : (this.state?.exercises || []);
    for (const item of all) {
      if (itemInChapterFilter(item, chVal)) chapters.add(item.event || "(No chapter)");
      if (chapters.size > 1) return false;
    }
    return true;
  }

  // Game mistakes cards appear as Stockfish checks your blunders, so say how far it is where you
  // would look for them: in that book, or in all books (it isn't listed before its first card)
  _renderCheckNote() {
    const note = document.getElementById("queue-check-note");
    const bl = this.state?.lichess?.blunders;
    const book = document.getElementById("filter-db").value || "__all__";
    const show = this.activePage === "drills" && bl?.enabled && bl.state === "checking" &&
      ["__all__", MISTAKES_LABEL].includes(book);
    note.classList.toggle("hidden", !show);
    if (show) note.textContent = `Checking which Lichess blunders make good cards… ${bl.done || 0} / ${bl.total || 0}`;
  }

  // The strip over the queue: a slice for every card the Book (or Side) and Chapter filters pick, by
  // how well you know it. Status and search don't change it, so it always shows the whole selection.
  // On Games it is a slice per game in the collection and era, by your best score.
  _renderMemoryStrip() {
    const strip = document.getElementById("memory-strip");
    const dbVal = document.getElementById("filter-db").value || "__all__";
    const games = this.isGamesMode();
    const isOp = this.isOpeningMode();
    let colors;
    let tip;
    let hud;
    if (games) {
      const era = document.getElementById("filter-game-era").value || "__all__";
      const list = this._sortGames((this.state?.games || []).filter((g) =>
        this._inCollection(g, dbVal) && (era === "__all__" || this._gameDecade(g) === era)), "collection");
      const played = list.filter((g) => g.attempts > 0).length;
      colors = list.map((g) => (g.attempts > 0 ? gameScoreColor(g.best_pct) : ""));
      tip = `Best scores: ${played} of ${list.length} games played`;
      const best = list.filter((g) => g.attempts > 0).map((g) => g.best_pct || 0);
      hud = {
        title: [dbVal === "__all__" ? "All master games" : dbVal, era === "__all__" ? "" : era === "unknown" ? "Unknown year" : `${era}s`]
          .filter(Boolean).join(" · "),
        badge: `${list.length} game${list.length === 1 ? "" : "s"}`,
        rows: [
          { k: "Played", v: `${played}`, cls: played ? "" : "is-dim" },
          ...(played ? [
            { k: "Average best score", v: `${Math.round(best.reduce((a, b) => a + b, 0) / played)}%` },
            { k: "Highest score", v: `${Math.round(Math.max(...best))}%` },
          ] : []),
        ],
        note: "One cell for each game, coloured by your best score.",
      };
    } else {
      const chVal = document.getElementById("filter-chapter").value;
      const list = (isOp ? this.state?.openings || [] : this.state?.exercises || []).filter((ex) =>
        ex.state !== "retired" && (!isOp || !this._lineScope || this._lineScope.ids.has(ex.id)) && (dbVal === "__all__" || (isOp ? ex.side : ex.db_label) === dbVal) &&
        itemInChapterFilter(ex, chVal));
      const count = (test) => list.filter(test).length;
      const relearn = count((ex) => ex.status === "failed");
      const mastered = count((ex) => ex.mastered && ex.status !== "failed");
      const fresh = count((ex) => !ex.status);
      colors = memoryColors(list);
      tip = `Memory of the ${list.length} ${isOp ? "line" : "exercise"}${list.length === 1 ? "" : "s"} here, strongest first: ` +
        [[mastered, "mastered"], [list.length - mastered - relearn - fresh, "learned"], [relearn, "to relearn"], [fresh, "new"]]
          .filter(([n]) => n).map(([n, label]) => `${n} ${label}`).join(" · ");
      const picked = [dbVal, chVal, isOp && this._lineScope ? this._lineScope.label : ""].map((v, i) => (!v || v === "__all__" ? ""
        : i === 0 ? (isOp ? `As ${v}` : v) : i === 1 ? parseFamilyFilter(v)?.key || v : v)).filter(Boolean).join(" · ");
      hud = this._memoryHudFinish(picked || (isOp ? "All openings" : "All exercises"), list, isOp ? "line" : "exercise",
        { note: "One slice for each card, strongest first.", shared: Boolean(picked) });
    }
    strip.classList.toggle("hidden", !colors.length);
    strip.classList.toggle("is-cells", games);
    strip.style.setProperty("--n", colors.length || 1);
    strip.style.backgroundImage = stripBackground(colors);
    setHud(strip, hud, tip);
    strip.setAttribute("aria-label", tip);
  }

  renderQueueTable() {
    this._renderCheckNote();
    this._renderMemoryStrip();
    const tbody = document.getElementById("queue-body");
    document.getElementById("queue-count").textContent = String(this.filtered.length);
    const startBtn = document.getElementById("btn-start-queue");
    startBtn.disabled = !this.filtered.length;
    // Drills and Openings start from the top bar's Review button; Games has no due items
    startBtn.classList.toggle("hidden", !this.isGamesMode());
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
      // One chapter in view: its column says nothing (a family of several still needs it)
      qTable.classList.toggle("hide-ch-filtered", this._chapterFilterIsSingle(chVal));
      qTable.classList.toggle("hide-side-filtered", isOp && dbVal !== "__all__");
    }

    const view = this._queueView();
    this._syncQueueViewSwitch(view);
    const legend = document.getElementById("queue-legend");
    if (legend) legend.classList.toggle("hidden", games || view !== "grid");
    if (view === "grid") {
      this._renderQueueGrid(activeId);
      tbody.innerHTML = "";
      return;
    }
    this._gridOrdered = null;

    const byPlayed = document.getElementById("filter-order")?.value === "played";
    tbody.innerHTML = games ? this._gameQueueRowsHtml(activeId) : this.filtered.map((ex) => {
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
      // Sorted by Most played: each line says how many of your Lichess games reached it
      const playedHtml = isOp && byPlayed && ex.played
        ? ` <span class="ref-played">${ex.played} game${ex.played === 1 ? "" : "s"}</span>` : "";
      const sub = this._mistakeDetail(ex);
      const subHtml = sub
        ? ` <span class="ref-parent">${escapeHtml(sub)}</span>`
        : "";
      const refHtml = (refMatch
        ? `${escapeHtml(refMatch[1])} <span class="ref-parent">${escapeHtml(refMatch[2])}</span>`
        : escapeHtml(ex.ref)) + playedHtml;
      const movesCol = isOp
        ? this._openingMoves(ex, false)
        : this._exerciseTargetMoves(ex);
      const att = ex.attempts || 0;
      const sol = ex.solved_count || 0;
      const hasRetr = ex.retrievability !== null && ex.retrievability !== undefined;
      const recTxt = hasRetr ? `${Math.round(ex.retrievability * 100)}%` : (att > 0 ? `${sol}/${att}` : "·");
      const recCls = hasRetr ? dcRecallClass(ex.retrievability) : (att === 0 ? "is-dim" : (ex.leech ? "bad" : ""));
      const hasStab = ex.stability_text && ex.stability_text !== "—";
      const stabTxt = hasStab ? ex.stability_text : "·";
      const memCol = hasStab && ex.state !== "retired" ? memoryColor(ex) : "";
      const stabHtml = memCol
        ? `<span class="heat-chip${ex.status === "failed" ? " is-failed" : ex.stability < 1.5 ? " is-weak" : ""}" style="--tile: ${memCol}">${escapeHtml(stabTxt)}</span>`
        : escapeHtml(stabTxt);
      const histHtml = recentPipsHtml(ex.recent_ratings, { withTitle: false });
      return `<tr data-id="${escapeHtml(ex.id)}" class="${ex.id === activeId ? "active" : ""}">
        <td class="col-due"><span class="due-tag ${dueCls}">${escapeHtml(dueTxt)}</span></td>
        <td class="col-book" title="${escapeHtml(ex.db_label)}">${escapeHtml(ex.db_label)}</td>
        <td class="col-ch" title="${escapeHtml([ex.event || "—", sub].filter(Boolean).join(" · "))}">${escapeHtml(ex.event || "—")}${subHtml}</td>
        <td class="col-ref" title="${escapeHtml([ex.ref, isOp ? this._lichessLineText(ex) : ""].filter(Boolean).join("\n"))}">${refHtml}</td>
        <td class="col-side">${ex.side[0]}</td>
        <td class="col-moves">${movesCol}</td>
        <td class="col-hist" data-hud="@card" data-hud-wait>${histHtml}</td>
        <td class="col-rec ${recCls}" data-hud="@card" data-hud-wait title="${att > 0 ? `${sol} passed / ${att} attempts${hasRetr ? ` · ${Math.round(ex.retrievability * 100)}% predicted recall` : ""}` : "Not attempted yet"}">${recTxt}</td>
        <td class="col-stab ${hasStab ? "" : "is-dim"}" data-hud="@card" data-hud-wait title="${hasStab ? `Memory ${ex.stability_text}: until your chance of recalling it falls to 90%` : "Not reviewed yet"}">${stabHtml}</td>
        <td class="col-menu"><button class="row-menu-btn" data-menu-id="${escapeHtml(ex.id)}" title="Show actions for this item, including progress and export options.">⋯</button></td>
      </tr>`;
    }).join("");
    const query = document.getElementById("queue-search")?.value.trim();
    if (!this.filtered.length && this._browsing && !query) {
      const noun = isOp ? "opening lines" : "exercises";
      const any = (isOp ? this.state?.openings : this.state?.exercises)?.length;
      const message = any ? "No " + noun + " match these filters." : "No " + noun + " available. Add a book on the Library page, or switch one on.";
      tbody.innerHTML = `<tr class="queue-empty"><td colspan="${games ? 11 : 10}">${message}</td></tr>`;
    } else if (!this.filtered.length && query) {
      tbody.innerHTML = `<tr class="queue-empty"><td colspan="${games ? 11 : 10}">No ${games ? "games" : isOp ? "lines" : "exercises"} match ` +
        `“${escapeHtml(query)}”. Press Escape to clear the search.</td></tr>`;
    }

    tbody.querySelectorAll("tr").forEach((tr) => {
      const id = tr.dataset.id;
      tr.addEventListener("click", (e) => {
        if (e.target.closest(".row-menu-btn")) return;
        const ex = this.filtered.find((x) => x.id === id);
        if (ex && (!this.currentRow || ex.id !== this.currentRow.id)) {
          this.loadExercise(ex,true);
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

  // ------------------------------------------------------------- grid view
  // Exercises and opening lines can be shown as a list (the table) or as a grid of tiles grouped
  // by book (or side) and chapter. The choice is kept separately for each; Games is always a list.
  _queueViewKey() {
    return this.isOpeningMode() ? "opening_queue_view" : "queue_view";
  }

  _queueView() {
    if (this.isGamesMode()) return "list";
    return this.state?.settings?.[this._queueViewKey()] === "grid" ? "grid" : "list";
  }

  async setQueueView(view) {
    if (this.isGamesMode() || !this.state || this._queueView() === view) return;
    const key = this._queueViewKey();
    this.state.settings[key] = view;
    this.renderQueueTable();
    if (this.currentRow) this._highlightQueueRow(this.currentRow.id);
    this._updateActionButtons();
    try {
      await apiPost("/api/settings", { [key]: view });
    } catch (_) {}
  }

  _syncQueueViewSwitch(view) {
    const games = this.isGamesMode();
    document.getElementById("queue-view-switch").classList.toggle("hidden", games);
    document.querySelectorAll(".queue-view-btn").forEach((b) => {
      const on = b.dataset.queueView === view;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    document.getElementById("queue-grid").classList.toggle("hidden", view !== "grid");
    document.querySelector(".queue-table-wrap").classList.toggle("hidden", view === "grid");
  }

  // What a tile stands for: failed (last try missed) > due > new > mastered > learning; retired is dimmed
  _queueTileState(ex) {
    if (ex.state === "retired") return "retired";
    if (ex.status === "failed") return "failed";
    if (ex.state === "due") return "due";
    if (ex.state === "new") return "new";
    return ex.mastered ? "mastered" : "later";
  }

  // How often your Lichess games reached a line ("" when no Lichess username is set)
  _lichessLineText(ex) {
    if (!this.state?.lichess?.enabled || ex.played === undefined) return "";
    const n = ex.played || 0;
    if (!n) return "Not reached in your Lichess games";
    const last = ex.played_last ? `, last on ${new Date(ex.played_last).toLocaleDateString()}` : "";
    return `Reached in ${n} of your Lichess games${last}`;
  }

  // Your Lichess games per chapter, keyed as the grid keys chapters (database and chapter name)
  _lichessChapterGames() {
    const out = new Map();
    const lc = this.state?.lichess;
    if (!lc?.enabled) return out;
    for (const c of lc.chapters || []) out.set(`${c.db_name}\u0000${c.chapter}`, c.games);
    return out;
  }

  // The card's popup outside the grid: on a list row, a Trouble cards row, or the open card's pill
  _cardHud(el) {
    const id = el.closest("[data-card-id]")?.dataset.cardId || el.closest("[data-id]")?.dataset.id;
    const ex = id ? this._findRow(id) : this.currentRow;
    if (!ex) return null;
    const hud = this._cardHudFigures(ex, ex.kind === "opening", this._queueTileState(ex));
    return id ? hud : { ...hud, footRight: "", note: `${hud.note ? `${hud.note} ` : ""}Memory is how long until your chance of recalling it falls to 90%.` };
  }

  _cardHudFigures(ex, isOp, st) {
    const badgeMap = {
      failed: ["Relearn", "bad"],
      due: ["Due", "due"],
      mastered: ["Mastered", "mastered"],
      later: ["Learned", "good"],
      new: [ex.is_new ? "Added" : "New", "new"],
      retired: ["Retired", ""],
    };
    const [badge, badgeCls] = badgeMap[st] || ["", ""];
    const moves = isOp
      ? this._openingMoves(ex, false)
      : this._exerciseTargetMoves(ex);
    const dueVal = ex.state === "due" ? "now"
      : ex.state === "new" ? "not started"
        : ex.state === "retired" ? "retired" : `in ${ex.due_text}`;
    const rows = [{ k: "Due", v: dueVal, cls: ex.state === "due" ? "due" : "" }];
    const att = ex.attempts || 0;
    if (att > 0) {
      rows.push({ k: "Memory", v: ex.stability_text || "—", cls: dcStabClass(ex.stability, ex.mastered) });
      if (ex.difficulty != null) rows.push({ k: "Difficulty", v: `${ex.difficulty.toFixed(1)} of 10` });
      if (ex.retrievability != null) {
        const pct = Math.round(ex.retrievability * 100);
        rows.push({ k: "Predicted recall", v: `${pct}%`, cls: dcRecallClass(ex.retrievability) });
      }
      rows.push({ k: "Last 5 reviews", pips: ex.recent_ratings || [] });
    }
    const sub = this._mistakeDetail(ex);
    if (sub) rows.push({ k: ex.game_id ? "Game" : "Category", v: sub });
    if (isOp && this.state?.lichess?.enabled && ex.played !== undefined) {
      rows.push({ k: "Lichess", v: ex.played ? `${ex.played} game${ex.played === 1 ? "" : "s"}` : "Not reached" });
    }
    const laps = ex.lapses || 0;
    const footLeft = att > 0
      ? `${moves} move${moves === 1 ? "" : "s"} · ${laps} lapse${laps === 1 ? "" : "s"}`
      : `${moves} move${moves === 1 ? "" : "s"} · Not attempted`;
    return {
      title: `${ex.event || "(No chapter)"} · ${ex.ref}`,
      badge,
      badgeCls,
      rows,
      note: ex.recent_ratings?.length ? `Oldest first: ${ratingsText(ex.recent_ratings)}.` : "",
      footLeft,
      footRight: "Click to drill",
      footRightCls: "due",
    };
  }

  // What a Game mistakes card's chapter doesn't say: the kind of position, or the master game
  _mistakeDetail(ex) {
    return ex.blunder_subphase || (ex.game_id ? ex.players : "") || "";
  }

  _queueTileTitle(ex, isOp) {
    const att = ex.attempts || 0;
    const due = ex.state === "due" ? "Due now"
      : ex.state === "new" ? (ex.is_new ? "New (just added)" : "New")
        : ex.state === "retired" ? "Retired" : `Due in ${ex.due_text}`;
    const moves = isOp
      ? this._openingMoves(ex, false)
      : this._exerciseTargetMoves(ex);
    const parts = [
      `${due} · ${moves} move${moves === 1 ? "" : "s"}`,
      att ? `${ex.solved_count || 0}/${att} passed${ex.status === "failed" ? " · last try missed" : ""}` : "Not attempted yet",
    ];
    if (ex.stability_text && ex.stability_text !== "—") {
      parts.push(`Memory ${ex.stability_text}${ex.mastered ? " (mastered)" : ""}`);
    }
    const played = isOp ? this._lichessLineText(ex) : "";
    if (played) parts.push(played);
    return `${ex.event || "(No chapter)"} · ${ex.ref}\n${parts.join("\n")}`;
  }

  _renderQueueGrid(activeId) {
    const grid = document.getElementById("queue-grid");
    const isOp = this.isOpeningMode();
    const noun = isOp ? "lines" : "exercises";
    grid.classList.toggle("is-op", isOp);
    if (!this.filtered.length) {
      grid.classList.remove("has-games");
      this._gridOrdered = [];
      const query = document.getElementById("queue-search")?.value.trim();
      grid.innerHTML = `<div class="qg-empty">${query
        ? `No ${noun} match “${escapeHtml(query)}”. Press Escape to clear the search.`
        : `No ${noun} in view.`}</div>`;
      document.getElementById("ql-item-retired")?.classList.add("hidden");
      return;
    }

    // An opening line's tile shows the move that makes it different (see lineTiles below). An
    // exercise's shows its book number when every one in the chapter has a short one ("12",
    // "4-5a"), else its place in the chapter, counted over every item (not just the ones in view)
    // so a number stays put while you filter.
    const all = isOp ? (this.state?.openings || []) : (this.state?.exercises || []);
    const bookOrder = (a, b) => a.db_name.localeCompare(b.db_name) || a.order_index - b.order_index;
    const chKey = (ex) => `${ex.db_name}\u0000${ex.event || ""}`;
    // A missed game move's ref is "move 16" (White) or "move 16…" (Black): its tile shows "16" / "16…".
    // A Lichess blunder's ref is "3-2": its tile shows "3-2".
    const shortRef = (ex) => {
      const m = String(ex.ref || "").replace(/^move\s+/, "").match(/^([^\s(#]{1,5})(?:\s|$)/);
      return m ? m[1] : null;
    };
    const ordinal = new Map();
    const counter = new Map();
    const useRef = new Map();
    for (const ex of [...all].sort(bookOrder)) {
      const k = chKey(ex);
      const n = (counter.get(k) || 0) + 1;
      counter.set(k, n);
      ordinal.set(ex.id, n);
      useRef.set(k, (useRef.get(k) ?? true) && !isOp && shortRef(ex) !== null);
    }

    const books = new Map();
    const orderVal = document.getElementById("filter-order").value;
    const ranked = orderVal === "hardest";
    // Insertion order puts the best-ranked book, chapter and tile first.
    for (const ex of ranked ? this.filtered : [...this.filtered].sort(bookOrder)) {
      let book = books.get(ex.db_name);
      if (!book) {
        // The Book filter's value for this group: the book name, or the side on Openings
        book = { label: ex.db_label, filterVal: isOp ? ex.side : ex.db_label, items: [], chapters: new Map() };
        books.set(ex.db_name, book);
      }
      book.items.push(ex);
      const ch = ex.event || "(No chapter)";
      if (!book.chapters.has(ch)) book.chapters.set(ch, []);
      book.chapters.get(ch).push(ex);
    }
    const chGames = isOp ? this._lichessChapterGames() : new Map();
    const gamesOf = (dbName, ch) => chGames.get(`${dbName}\u0000${ch}`) || 0;
    if (isOp && orderVal === "played") {
      for (const [dbName, book] of books) {
        book.chapters = new Map([...book.chapters].sort((a, b) => gamesOf(dbName, b[0]) - gamesOf(dbName, a[0])));
      }
    } else if (orderVal === "random") {
      for (const book of books.values()) {
        const entries = [...book.chapters];
        this._seededShuffle(entries, this._randomSeed);
        book.chapters = new Map(entries);
      }
    }
    const gridOrdered = [];
    for (const book of books.values()) {
      for (const items of book.chapters.values()) gridOrdered.push(...items);
    }
    this._gridOrdered = gridOrdered;

    // Due, new and total counts of a book's items in view (a chapter's tiles show its own)
    const counts = (items) => {
      const due = items.filter((e) => e.state === "due").length;
      const fresh = items.filter((e) => e.state === "new").length;
      return (due ? `<span class="qg-count due">${due} due</span>` : "") +
        (fresh ? `<span class="qg-count new">${fresh} new</span>` : "") +
        `<span class="qg-count total">${items.length}</span>`;
    };
    // Book and chapter names are filters: click one to show only it, again to show everything
    const dbVal = document.getElementById("filter-db").value;
    const chVal = document.getElementById("filter-chapter").value;
    const filterAttrs = (db, ch, on, title) =>
      `role="button" tabindex="0" data-filter-db="${escapeHtml(db)}" data-filter-ch="${escapeHtml(ch)}" ` +
      `aria-pressed="${on}" title="${escapeHtml(title)}"`;
    // On Openings a chapter name picks its whole opening family on that side (see familyKey);
    // family sizes count every line, not just the ones in view
    const familySize = new Map();
    if (isOp) {
      const chaptersOf = new Map();
      for (const ex of all) {
        const ch = ex.event || "(No chapter)";
        const key = familyFilterValue(ex.side, familyKey(ch));
        if (!chaptersOf.has(key)) chaptersOf.set(key, new Set());
        chaptersOf.get(key).add(ch);
      }
      for (const [key, chs] of chaptersOf) familySize.set(key, chs.size);
    }
    const seen = new Set();
    const tileHtml = (ex, label) => {
      const st = this._queueTileState(ex);
      seen.add(st);
      // The fill says how well you know it, so a due tile keeps its own and gets a corner dot
      const fill = st === "due" ? (ex.mastered ? "mastered" : "later") : st;
      const known = fill === "later" ? scaleColor(TILE_STOPS, ex.stability) : "";
      const cls = ["qg-tile", `is-${fill}`, ex.state === "due" ? "is-due" : "",
        known && ex.stability < 1.5 ? "is-weak" : "", ex.is_new && st === "new" ? "is-added" : "",
        ex.id === activeId ? "active" : ""].filter(Boolean).join(" ");
      return `<button type="button" class="${cls}" data-id="${escapeHtml(ex.id)}" ` +
        (known ? `style="--tile: ${known}" ` : "") +
        `title="${escapeHtml(this._queueTileTitle(ex, isOp))}" ` +
        `data-hud="${encodeHud(this._cardHudFigures(ex, isOp, st))}">${escapeHtml(label)}</button>`;
    };
    // A line's tile shows its single branch move with compact Unicode ellipsis ("5…b5", "7…O-O")
    // so every opening tile fits one uniform grid cell; the full disambiguated path (`ex.ref`)
    // remains in the 0ms hover HUD and native title.
    const ownMove = (ex) => String(ex.ref || "").split(" / ").pop();
    const lineLabel = (ex) => ownMove(ex).replaceAll("...", "…");
    // Keep a line and its direct sub-branches grouped in DOM order (display: contents snaps them to the uniform grid)
    const lineTiles = (items) => {
      const groups = [];
      for (const ex of items) {
        const parts = String(ex.ref || "").split(" / ");
        const own = ownMove(ex);
        const last = groups[groups.length - 1];
        if (parts.length > 1 && last?.moves.has(parts[0])) {
          last.moves.add(own);
          last.tiles.push(tileHtml(ex, lineLabel(ex)));
        } else {
          groups.push({ moves: new Set([own]), tiles: [tileHtml(ex, lineLabel(ex))] });
        }
      }
      return groups.map((g) => (g.tiles.length > 1 ? `<span class="qg-branch">${g.tiles.join("")}</span>` : g.tiles[0])).join("");
    };
    const exerciseLabel = (ex) => (useRef.get(chKey(ex)) ? shortRef(ex) : String(ordinal.get(ex.id) ?? ""));
    const exerciseTiles = (items) => items.map((ex) => tileHtml(ex, exerciseLabel(ex))).join("");
    // Size each exercise book's grid cells from all items in that book so columns never jump while filtering
    const bookCellW = new Map();
    if (!isOp) {
      const maxLens = new Map();
      for (const ex of all) {
        const len = exerciseLabel(ex).length;
        if (len > (maxLens.get(ex.db_name) || 0)) maxLens.set(ex.db_name, len);
      }
      for (const [dbName, len] of maxLens) {
        bookCellW.set(dbName, gridCellWidth(len));
      }
    }
    // Repertoire chapters start with a code ("E8 Four Knights"): it gets its own column
    const nameHtml = (ch) => {
      const title = isOp ? chapterTitle(ch) : ch;
      const code = ch.slice(0, ch.length - title.length).trim();
      return (code ? `<span class="qg-ch-code">${escapeHtml(code)}</span> ` : "") +
        `<span class="qg-ch-title">${escapeHtml(title)}</span>`;
    };
    grid.classList.toggle("is-op", isOp);
    grid.classList.toggle("has-games", chGames.size > 0);
    let html = "";
    for (const [dbName, book] of books) {
      const bookOn = dbVal === book.filterVal && chVal === "__all__";
      const bookAttrs = filterAttrs(book.filterVal, "__all__", bookOn,
        bookOn ? `${book.label}: click to show every ${isOp ? "side" : "book"} again` : `Show only ${book.label}`);
      const cellStyle = !isOp && bookCellW.has(dbName) ? ` style="--qg-cell:${bookCellW.get(dbName)}"` : "";
      html += `<div class="qg-book"${cellStyle}><div class="qg-book-head">` +
        `<span class="qg-book-name qg-filter${bookOn ? " on" : ""}" ${bookAttrs}>${escapeHtml(book.label)}</span>` +
        `<span class="qg-counts">${counts(book.items)}</span></div>`;
      for (const [ch, items] of book.chapters) {
        const tiles = isOp ? lineTiles(items) : exerciseTiles(items);
        // Clicking narrows one step (everything, then the family, then the chapter); clicking the
        // chapter in use widens one step back
        const famVal = isOp ? familyFilterValue(book.filterVal, familyKey(ch)) : null;
        const famN = famVal ? (familySize.get(famVal) || 0) : 0;
        const fam = famN > 1 ? familyKey(ch) : null; // a family of several chapters
        const whole = isOp ? "side" : "book";
        const back = `${ch}: click to show the whole ${whole} again`;
        let target;
        let title;
        let chOn = false;
        if (chVal === ch) {
          chOn = true;
          target = fam ? famVal : "__all__";
          title = fam ? `${ch}: click to show all of ${fam} again` : back;
        } else if (famVal && chVal === famVal) {
          chOn = true;
          target = fam ? ch : "__all__";
          title = fam ? `${ch}: show only this chapter` : back;
        } else {
          target = famVal || ch;
          title = fam ? `Show all of ${fam} (${famN} chapters)` : `${ch}: show only this chapter`;
        }
        const chAttrs = filterAttrs(book.filterVal, target, chOn, title);
        const nGames = gamesOf(items[0].db_name, ch);
        html += `<div class="qg-chapter">` +
          `<div class="qg-ch-name qg-filter${chOn ? " on" : ""}" ${chAttrs}>${nameHtml(ch)}</div>` +
          `<div class="qg-tiles">${tiles}</div>` +
          (nGames
            ? `<div class="qg-ch-games" title="Reached in ${nGames} of your Lichess games">` +
              `${nGames} game${nGames === 1 ? "" : "s"}</div>`
            : "") +
          `</div>`;
      }
      html += "</div>";
    }
    grid.innerHTML = html;
    const retiredKey = document.getElementById("ql-item-retired");
    if (retiredKey) retiredKey.classList.toggle("hidden", !seen.has("retired"));
  }

  _onQueueGridClick(e) {
    const filter = e.target.closest(".qg-filter");
    if (filter) {
      this._applyGridFilter(filter);
      return;
    }
    const tile = e.target.closest(".qg-tile");
    if (!tile) return;
    const ex = this.filtered.find((x) => x.id === tile.dataset.id);
    if (ex && ex.id !== this.currentRow?.id) this.loadExercise(ex,true);
  }

  _onQueueGridKeydown(e) {
    const filter = e.target.closest(".qg-filter");
    if (!filter || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    this._applyGridFilter(filter);
  }

  // A book or chapter name in the grid sets the Book and Chapter filters, the same as picking them
  // in the dropdowns. The data attributes hold the values to switch to: clicking the name that's
  // already the filter widens it again (a chapter back to its book, a book back to everything).
  _applyGridFilter(el) {
    if (!this.state) return;
    const isOp = this.isOpeningMode();
    const pressed = el.getAttribute("aria-pressed") === "true";
    const isBook = el.classList.contains("qg-book-name");
    const db = isBook && pressed ? "__all__" : el.dataset.filterDb;
    const ch = el.dataset.filterCh;
    document.getElementById("filter-db").value = db;
    this.state.settings[isOp ? "opening_filter_side" : "filter_db"] = db;
    this.state.settings[isOp ? "opening_filter_chapter" : "filter_chapter"] = ch;
    this.refreshChapterOptions();
    this._persistFilters();
    this.rebuildQueueAndSelect();
  }

  _onQueueGridContextMenu(e) {
    const tile = e.target.closest(".qg-tile");
    if (!tile) return;
    e.preventDefault();
    const ex = this.filtered.find((x) => x.id === tile.dataset.id);
    if (ex) this.openContextMenu(e.clientX, e.clientY, ex);
  }

  // Bring a tile into view when it isn't fully visible: centred, so the tiles around it show
  // too, and never left underneath its book's pinned name
  _scrollTileIntoView(tile) {
    const grid = document.getElementById("queue-grid");
    if (!grid.clientHeight) return; // the grid is hidden (list view)
    const g = grid.getBoundingClientRect();
    const t = tile.getBoundingClientRect();
    const head = tile.closest(".qg-book")?.querySelector(".qg-book-head");
    const top = g.top + (head?.offsetHeight || 0);
    if (t.top >= top && t.bottom <= g.bottom) return;
    const mid = (top + g.bottom) / 2;
    grid.scrollTop += (t.top + t.bottom) / 2 - mid;
  }

  _highlightQueueRow(exId) {
    document.querySelectorAll("#queue-grid .qg-tile").forEach((t) => {
      const on = t.dataset.id === exId;
      t.classList.toggle("active", on);
      if (on) this._scrollTileIntoView(t);
    });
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
    const isMissedCard = !isGame && !isOp && Boolean(ex.game_id);
    const isBlunderCard = !isGame && !isOp && Boolean(ex.blunder_kind);
    const hasGameHistory = isGame && (ex.attempts || 0) > 0;
    menu.innerHTML = (isGame ? (hasGameHistory ? `
      <button class="ctx-item" data-act="clear_history" title="Delete saved attempts for this game.">Clear attempt history</button>
      <div class="ctx-sep"></div>` : "") : `
      <button class="ctx-item" title="${isRetired ? "Return this card to active study." : "Exclude this card from active study while keeping its history."}" data-act="${isRetired ? "unretire" : "retire"}">${isRetired ? `Unretire ${noun}` : `Retire ${noun}`}</button>
      <button class="ctx-item" data-act="reset" title="Clear this card’s review progress so it starts as new.">Reset SRS progress</button>` +
      (isMissedCard ? `
      <button class="ctx-item" data-act="open_game" title="Open the source game in Guess the Move.">Open full game</button>
      <button class="ctx-item ctx-danger" data-act="remove" title="Remove this card from Game mistakes.">Remove card</button>` : "") +
      (isBlunderCard ? `
      <button class="ctx-item ctx-danger" data-act="remove" title="Remove this card from Game mistakes.">Remove card</button>` : "") + `
      <div class="ctx-sep"></div>`) + `
      ${isBlunderCard && ex.lichess_url
        ? `<button class="ctx-item" data-act="open_lichess_game" title="View the original game on Lichess.">Open game on Lichess</button>`
        : `<button class="ctx-item" data-act="open_lichess" title="Open this position on the Lichess analysis board.">Analyze on Lichess</button>`}
      ${isGame || ex.personal ? "" : `<button class="ctx-item" data-act="edit" title="Change its position, moves and notes in the book. Its review history stays.">Edit in the book</button>`}
      <button class="ctx-item" data-act="open_explorer" title="Look the position up in your reference database.">Open in Explorer</button>
      <button class="ctx-item" data-act="copy_fen" title="Copy the starting position in Forsyth–Edwards Notation.">Copy starting FEN</button>
      <button class="ctx-item" data-act="copy_pgn" title="Copy the moves as Portable Game Notation.">Copy PGN</button>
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
        const detail = () => apiGet(detailEp).catch((err) => void this.showToast(`Could not open that: ${err.message}`, "bad"));
        if (act === "open_game") {
          this._openGameFromStats(ex.game_id);
        } else if (act === "open_lichess_game") {
          try {
            if (ex.lichess_url) await openLichessUrl(ex.lichess_url);
          } catch (err) {
            this.showToast(`Could not open Lichess: ${err.message}`, "bad");
          }
        } else if (act === "open_lichess") {
          if (this.currentDetail && this.currentDetail.id === ex.id) {
            await this.openCurrentOnLichess();
          } else {
            const det = await detail();
            if (det) await this.openLichessForDetail(det);
          }
        } else if (act === "edit") {
          this.openBookEditor(isOp ? "repertoire" : "exercise", ex.db_name, { card: ex.id });
        } else if (act === "open_explorer") {
          const det = await detail();
          if (!det) return;
          // An exercise's moves are its answer, so only its position is shown
          this.openInExplorer(isOp || this.isGamesMode() ? this._mainlineMoves(det.tree) : [], isOp ? ex.branch_ply : 0, det.side, det.tree.fen);
        } else if (act === "copy_fen") {
          await this._copy(ex.fen, "Copied starting FEN.");
        } else if (act === "copy_pgn") {
          const det = await detail();
          if (det) await this._copy(det.pgn, "Copied PGN.");
        } else if (act === "clear_history") {
          const gName = ex.players || ex.event || `Game ${ex.game_index}`;
          const ok = window.confirm(
            `Clear all saved attempts for ${gName}?\n\nIts best score and attempt history will be deleted. This can't be undone.`
          );
          if (!ok) return;
          try {
            const st = await apiPost("/api/game/action", { game_id: ex.id, action: "clear_history" });
            this.applyServerState(st);
            this.rebuildQueueAndSelect();
            this.showToast(`Cleared attempt history for ${gName}.`, "info", 3000);
          } catch (err) {
            this.showToast(`Could not clear attempt history: ${err.message}`, "bad");
          }
        } else {
          const name = isOp ? `${ex.event} · ${ex.ref}` : `${ex.db_label} ${ex.ref}`;
          if (act === "reset") {
            const ok = window.confirm(
              `Reset progress for ${name}?\n\nIts review history is cleared and it becomes new again. ` +
              "This can't be undone."
            );
            if (!ok) return;
          } else if (act === "remove") {
            const msg = `Remove ${ex.players || ex.event} (${ex.ref}) from Game mistakes?\n\n` +
              "The card and its SRS history will be deleted" +
              (isBlunderCard ? ", and it won't come back." : ". This can't be undone.");
            const ok = window.confirm(msg);
            if (!ok) return;
          }
          try {
            const st = isOp
              ? await apiPost("/api/opening/action", { line_id: ex.id, action: act })
              : await apiPost("/api/exercise/action", { exercise_id: ex.id, action: act });
            this.applyServerState(st);
            this._refreshChapterKeepingPick(); // retiring/removing can empty a chapter, or unretiring refill one
            const onBoard = this.currentRow;
            this.rebuildQueueAndSelect();
            // Its attempt on the board belongs to the history that was cleared, so it starts again
            if (act === "reset" && !this._browsing && onBoard?.id === ex.id && this.currentRow?.id === ex.id) this.loadExercise(this.currentRow);
            if (act === "reset") this.showToast(`Progress reset for ${name}.`, "info", 3000);
            else if (act === "remove") this.showToast(`Removed ${ex.event} (${ex.ref}).`, "info", 3000);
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
