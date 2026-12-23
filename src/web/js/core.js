/**
 * SCID Drills: application core. Construction, DOM bindings, keyboard shortcuts, page
 * navigation and themes, sync and server state, toasts. Feature files add the rest.
 */

class ScidDrillsApp {
  constructor() {
    this.state = null;         // payload from /api/state
    this.filtered = [];        // filtered & ordered exercise or opening rows
    this.activePage = "drills";
    this.trainerMode = "exercises"; // "exercises" | "openings" | "games"
    this.statsScope = "all";        // "all" | "exercises" | "openings" | "games" | "lichess"
    this.statsChSide = "all";       // "all" | "White" | "Black"
    this.statsChStartedOnly = false;
    this.statsExpandedGroups = null; // Set<string> of expanded opening family keys

    // Active drill state
    this.currentRow = null;
    this.currentDetail = null; // full payload from /api/exercise/<id> or /api/opening/<id>
    this.nodeIndex = new Map();
    this.currentNode = null;
    // idle | loading | awaiting_first | playing_line | playing_opening | learning_opening | learned_opening |
    // game_setup | guessing | completed
    this.drillState = "idle";
    this.awaitingReply = false;
    this.drillRecorded = false;
    this.drillGrade = null;    // "pass" | "miss" once the drill's FSRS grade is saved
    this.drillHinted = false;
    this.openingMissed = false;
    this.openingStartPly = 0;
    this.canUndoSlip = false;
    this.freePlayStack = [];
    this.game = null;          // the guess-the-move attempt in progress (games.js)
    this._pausedGame = null;   // saved mid-game session when switching to Drills/Openings
    this._gamePrefs = null;    // side and start move chosen for the game on the board
    this._gameVarCollapsed = false; // session-only V toggle while actively guessing a game
    this.statsData = null;
    this._timers = [];
    this._drillToken = 0;
    this._pendingSave = null; // promise of the result save in flight, if any
    this._randomSeed = Math.floor(Math.random() * 1e9);
    // Per-mode "Keep going" override of the daily new-item cap, keyed by local date
    this._newCapOverride = { exercises: null, openings: null };
    // null | "cap" | "done" | "due" | "due_done" (the Due filter ran out) while the end-of-queue
    // panel is shown
    this._queuePanel = null;
    // Whether you have played, hinted, revealed or restarted the item on the board
    this._drillTouched = false;
    this._checkingChanges = false;

    this.sound = new window.SoundFX();
    this.board = new window.ChessBoardWidget(document.getElementById("chess-board"), {
      onMove: (uci, san) => this.onUserMove(uci, san),
      outerRanks: document.getElementById("outer-ranks"),
      outerFiles: document.getElementById("outer-files"),
    });
    this._initExplorer();
    this._initExplorerEngine();
    this._initViewer();

    this._bindControls();
    this._initToday();
    this._applySidebarCollapsed();
    this._initBoardResizer();
    this._dueTicker = setInterval(() => this.refreshLiveDueTimers(), 15000);
    this._starting = true;
    this._init();
  }

  _initBoardResizer() {
    const grid = document.querySelector(".drill-grid");
    if (!grid) return;
    const scheduleUpdate = () => {
      if (this._resizeRaf) cancelAnimationFrame(this._resizeRaf);
      this._resizeRaf = requestAnimationFrame(() => {
        this._updateBoardSize();
        this._fitActivityHeatmap?.();
        this._fitForecastLabels?.();
      });
    };
    if (typeof ResizeObserver !== "undefined") {
      this._ro = new ResizeObserver(scheduleUpdate);
      this._ro.observe(grid);
      const hmWrap = document.getElementById("stats-activity-heatmap");
      if (hmWrap) this._ro.observe(hmWrap);
      // The left Stats column changes height with the window and the Delayed recall fold
      const graphs = document.querySelector(".stats-graphs-pane");
      if (graphs) this._ro.observe(graphs);
    }
    const sidebar = document.querySelector(".sidebar");
    if (sidebar) {
      sidebar.addEventListener("transitionend", (e) => {
        if (e.propertyName === "width") scheduleUpdate();
      });
    }
    window.addEventListener("resize", scheduleUpdate);
    scheduleUpdate();
  }

  _updateBoardSize() {
    const grid = document.querySelector(".drill-grid");
    if (!grid || !this._onTrainerPage()) return;
    const rect = grid.getBoundingClientRect();
    if (rect.width <= 0) return;

    const stacked = window.innerWidth <= 900;
    const isZen = Boolean(document.querySelector(".app-shell.zen-focus"));
    const boardCol = document.querySelector(".board-column");
    const colCS = boardCol ? getComputedStyle(boardCol) : null;
    const colPadY = colCS ? (parseFloat(colCS.paddingTop) || 0) + (parseFloat(colCS.paddingBottom) || 0) : 0;
    const colPadX = colCS ? (parseFloat(colCS.paddingLeft) || 0) + (parseFloat(colCS.paddingRight) || 0) : 0;

    const boardFrame = document.querySelector(".board-frame");
    const frameCS = boardFrame ? getComputedStyle(boardFrame) : null;
    const frameChromeY = frameCS
      ? (parseFloat(frameCS.paddingTop) || 0) + (parseFloat(frameCS.paddingBottom) || 0)
        + (parseFloat(frameCS.borderTopWidth) || 0) + (parseFloat(frameCS.borderBottomWidth) || 0)
      : 2;
    const frameChromeX = frameCS
      ? (parseFloat(frameCS.paddingLeft) || 0) + (parseFloat(frameCS.paddingRight) || 0)
        + (parseFloat(frameCS.borderLeftWidth) || 0) + (parseFloat(frameCS.borderRightWidth) || 0)
      : 2;

    const outside = document.documentElement.dataset.coords === "outside";
    const outerFilesEl = outside ? document.querySelector(".outer-files") : null;
    const outerRanksEl = outside ? document.querySelector(".outer-ranks") : null;
    const outerExtraY = outside ? Math.max(20, outerFilesEl?.getBoundingClientRect().height || 0) : 0;
    const outerExtraX = outside ? Math.max(20, outerRanksEl?.getBoundingClientRect().width || 0) : 0;

    const footer = document.querySelector(".board-footer");
    let footerH = 44;
    if (footer) {
      const fCS = getComputedStyle(footer);
      const fMargins = (parseFloat(fCS.marginTop) || 0) + (parseFloat(fCS.marginBottom) || 0);
      footerH = Math.max(30, footer.getBoundingClientRect().height + fMargins);
    }

    // The evaluation graph after a game takes its height from the board while it's shown
    const graph = document.getElementById("eval-graph");
    let graphH = 0;
    if (graph && !graph.classList.contains("hidden")) {
      const gCS = getComputedStyle(graph);
      const gMargins = (parseFloat(gCS.marginTop) || 0) + (parseFloat(gCS.marginBottom) || 0);
      graphH = graph.getBoundingClientRect().height + gMargins;
    }

    // Sub-pixel / DPI safety cushion so the bottom rank never clips at 1080p or 125%/150% scaling
    const padY = colPadY + frameChromeY + outerExtraY + 4;
    const padX = colPadX + frameChromeX + outerExtraX + 4;

    let raw;
    if (stacked) {
      const maxW = rect.width - padX;
      const maxH = Math.max(300, window.innerHeight * 0.56);
      raw = Math.max(256, Math.min(maxW, maxH, 584));
    } else if (isZen) {
      const availH = Math.max(280, rect.height - footerH - graphH - padY);
      // The coach column has its own width (see .zen-focus .drill-grid); the board gets the rest
      const coachW = document.querySelector("#page-drills .coach-column")?.getBoundingClientRect().width || 400;
      const availW = Math.max(280, rect.width - coachW - 2 - padX);
      raw = Math.max(280, Math.min(availH, availW, 920));
    } else {
      const availH = Math.max(264, rect.height - footerH - graphH - padY);
      // Right pane (Coach + Solution + Queue) always gets at least half the space to the right of the sidebar
      const minCoachW = Math.max(350, rect.width * 0.5);
      const availW = Math.max(264, rect.width - minCoachW - padX);
      raw = Math.max(264, Math.min(availH, availW, 920));
    }

    // Snap to exact multiple of 8px so every square is crisp integer pixels
    const snapped = Math.floor(raw / 8) * 8;
    document.documentElement.style.setProperty("--board-size", `${snapped}px`);
  }

  async _init() {
    const launch = document.getElementById("launch");
    const status = document.getElementById("launch-status");
    try {
      const pieces = await apiGet("/api/pieces.json");
      this.board.setPieceSvgs(pieces);
      this.xpBoard.setPieceSvgs(pieces);
      this.gvBoard.setPieceSvgs(pieces);

      let initial = await apiGet("/api/state");
      // The app syncs once when it starts (on the server); a window that opens meanwhile waits for it
      if (initial.syncing) {
        status.textContent = "Syncing SCID databases…";
        initial = await this._waitForServerSync();
        this.applyServerState(initial);
        this._reportSync(initial.sync, true);
      } else {
        this.applyServerState(initial);
      }
      this._gvRestore();
      this.showPage("drills", false, true);
      this.loadRefDbs();  // an import may be running: its progress shows on Library

      document.querySelector(".app-shell").inert = false;
      launch.remove();
      this._starting = false;
      this._watchForOtherWindows();
      for (const warning of initial.warnings || []) this.showToast(warning, "bad", 15000);
    } catch (err) {
      launch.classList.add("failed");
      status.textContent = "Couldn’t open your library. " + err.message;
      const retry = document.getElementById("launch-retry");
      retry.classList.remove("hidden");
      retry.onclick = () => window.location.reload();
    }
  }

  // ------------------------------------------------------------- DOM bindings
  _bindControls() {
    // Sidebar navigation
    initHoverHud({
      card: (el) => this._cardHud(el),
      bookcard: (el) => this._bkCardHud(el),
      graph: () => (this.gv.open && this.gv.hover !== null ? this._gvEvalHud(this._gvLine()[this.gv.hover]) : null),
      game: (el) => this._gameHud((this.state?.games || []).find((g) => g.id === el.closest("[data-id]")?.dataset.id)),
    });
    document.querySelectorAll(".nav-item[data-page]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const page = btn.dataset.page;
        // Every trainer page opens in browse mode, except Guess the Move with a game paused mid-way
        const browse = page === "drills" || page === "openings" || (page === "games" && !this._pausedGame);
        this.showPage(page, false, browse);
      });
    });
    document.getElementById("btn-toggle-sidebar")?.addEventListener("click", () => {
      const sidebar = document.querySelector(".sidebar");
      const collapsed = !sidebar?.classList.contains("is-collapsed");
      if (this.state?.settings) this.state.settings.sidebar_collapsed = collapsed;
      try {
        localStorage.setItem("scid_sidebar_expanded", collapsed ? "0" : "1");
      } catch (_) {}
      this._applySidebarCollapsed();
      if (this.state) {
        apiPost("/api/settings", { sidebar_collapsed: collapsed }).catch(() => {});
      }
    });

    // Zen / Focus mode
    document.getElementById("btn-zen-mode")?.addEventListener("click", () => this.toggleZenMode());
    document.getElementById("btn-exit-zen")?.addEventListener("click", () => this.toggleZenMode(false));

    // Session daily-cap popover
    document.getElementById("btn-session-cap")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleSessionCapPopover();
    });
    const stepCap = (delta) => {
      const inp = document.getElementById("input-new-cap");
      if (!inp) return;
      const cur = parseInt(inp.value, 10);
      const next = Math.min(NEW_PER_DAY_MAX, Math.max(0, (Number.isNaN(cur) ? 0 : cur) + delta));
      inp.value = String(next);
      inp.dispatchEvent(new Event("change", { bubbles: true }));
    };
    document.getElementById("btn-cap-dec")?.addEventListener("click", () => stepCap(-1));
    document.getElementById("btn-cap-inc")?.addEventListener("click", () => stepCap(1));

    // Shortcuts '?' button (shown on narrower screens)
    // A collapsed chapter note expands on click
    document.getElementById("pre-prompt").addEventListener("click", (e) => {
      if (!document.querySelector(".coach-card.is-complete")) return;
      e.currentTarget.classList.toggle("expanded");
    });

    document.getElementById("btn-shortcuts-help")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleShortcutsPopover();
    });
    // Popovers close on a click anywhere else (Escape is handled in the key handler)
    document.addEventListener("click", (e) => {
      if (!e.target.closest("#shortcuts-popover")) this.toggleShortcutsPopover(false);
      if (!e.target.closest("#session-cap-popover") && !e.target.closest("#btn-session-cap")) {
        this.toggleSessionCapPopover(false);
      }
    });

    // A mouse click shouldn't leave a focus ring on the button (or leave Space bound to it);
    // keyboard focus (Tab) keeps its ring. e.detail is 0 for clicks made with the keyboard.
    // Capture phase, so a handler that stops propagation can't skip it.
    document.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (btn && e.detail > 0) setTimeout(() => btn.blur(), 0);
    }, true);

    // Mouse-wheel move stepping over the board (post-solve, live game, and opening learn step)
    const boardEl = document.getElementById("chess-board");
    let lastWheelAt = 0;
    boardEl?.addEventListener("wheel", (e) => {
      if (!this._onTrainerPage()) return;
      const canStep = this.drillState === "completed" || this.drillState === "guessing" || this._isLearning();
      if (!canStep) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (!e.deltaY) return;
      e.preventDefault();
      const nowMs = performance.now();
      if (nowMs - lastWheelAt < 55) return;
      lastWheelAt = nowMs;
      if (this._isLearning()) this.learnStep(e.deltaY > 0 ? 1 : -1);
      else if (e.deltaY > 0) this.varStepForward();
      else this.varStepBack();
    }, { passive: false });

    // Sound toggle & sidebar volume micro-slider
    document.getElementById("btn-toggle-sound").addEventListener("click", () => this.toggleSound());
    const sideVol = document.getElementById("sidebar-volume");
    if (sideVol) {
      sideVol.addEventListener("input", () => this.onSidebarVolumeInput(sideVol.value));
      sideVol.addEventListener("change", () => this.commitSidebarVolume(sideVol.value));
    }

    // Sync buttons
    document.getElementById("btn-sync-side").addEventListener("click", () => this.triggerSync(false, false));
    this._bindLibrary();

    // Filters (persisted to settings per mode so restart restores your exact set/filters)
    document.getElementById("filter-db").addEventListener("change", () => {
      const dbVal = document.getElementById("filter-db").value;
      if (this.isGamesMode()) {
        if (this.state) this.state.settings.game_filter_db = dbVal;
        this._refreshGameFilters(); // the Era choices follow the collection
      } else if (this.state) {
        const key = this.isOpeningMode() ? "opening_filter_side" : "filter_db";
        this.state.settings[key] = dbVal;
      }
      this.refreshChapterOptions();
      this._persistFilters();
      this.rebuildQueueAndSelect();
    });
    document.getElementById("filter-chapter").addEventListener("change", () => {
      this._persistFilters();
      this.rebuildQueueAndSelect();
    });
    document.getElementById("filter-status").addEventListener("change", e => {
      if (e.target.value === "leeches") document.getElementById("filter-order").value = "hardest";
      this._refreshChapterKeepingPick();
      this._persistFilters();
      this.rebuildQueueAndSelect();
    });
    document.getElementById("filter-order").addEventListener("change", () => {
      if (document.getElementById("filter-order").value === "random") {
        this._randomSeed = Math.floor(Math.random() * 1e9);
      }
      this._persistFilters();
      this.rebuildQueueAndSelect();
    });
    document.getElementById("filter-hide-retired").addEventListener("change", () => {
      this._refreshChapterKeepingPick();
      this._persistFilters();
      this.rebuildQueueAndSelect();
    });
    for (const id of ["filter-game-era", "filter-game-status", "filter-game-order"]) {
      const sel = document.getElementById(id);
      sel.addEventListener("change", () => {
        if (id === "filter-game-order" && sel.value === "random") this._randomSeed = Math.floor(Math.random() * 1e9);
        this._persistFilters();
        this.rebuildQueueAndSelect();
      });
    }

    // Queue: list or grid, and the grid's tiles
    document.querySelectorAll(".queue-view-btn").forEach((btn) => {
      btn.addEventListener("click", () => this.setQueueView(btn.dataset.queueView));
    });
    const grid = document.getElementById("queue-grid");
    grid.addEventListener("click", (e) => this._onQueueGridClick(e));
    grid.addEventListener("contextmenu", (e) => this._onQueueGridContextMenu(e));
    grid.addEventListener("keydown", (e) => this._onQueueGridKeydown(e));

    document.getElementById("btn-review-due").addEventListener("click", () => this.reviewDue());
    document.getElementById("btn-start-queue").addEventListener("click", () => this.startQueue());
    document.getElementById("btn-reset-filters").addEventListener("click", () => this.resetFilters());
    this._bindEvalGraph();

    // Queue search: narrows the list as you type; Enter opens the first match, Escape clears
    const search = document.getElementById("queue-search");
    search.addEventListener("input", () => this.onQueueSearch());
    search.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.clearQueueSearch();
        search.blur();
      } else if (e.key === "Enter") {
        e.preventDefault();
        const first = this.filtered[0];
        if (first && first.id !== this.currentRow?.id) this.loadExercise(first, this._browsing);
        search.blur();
      }
    });

    // New/day cap (separate for exercises vs openings)
    const capInput = document.getElementById("input-new-cap");
    capInput.addEventListener("change", async () => {
      const key = this.isOpeningMode() ? "opening_new_per_day" : "new_per_day";
      const saved = this.state?.settings?.[key] ?? 0;
      const typed = parseInt(capInput.value, 10);
      // An empty or non-numeric box is not a limit of 0: put the saved number back
      if (Number.isNaN(typed)) {
        capInput.value = saved;
        return;
      }
      const val = Math.min(NEW_PER_DAY_MAX, Math.max(0, typed));
      capInput.value = val;
      if (val === saved) return;
      try {
        const st = await apiPost("/api/settings", { [key]: val });
        this.applyServerState(st);
        // The limit decides which new rows the list puts near the top
        if (this._queuePanel) this.rebuildQueueAndSelect(false);
        else this._relistQueue();
      } catch (err) {
        capInput.value = saved;
        this.showToast(`Could not save the daily limit: ${err.message}`, "bad");
      }
    });

    // Drill actions
    document.getElementById("btn-hint").addEventListener("click", () => this.actionHint());
    document.getElementById("btn-restart").addEventListener("click", () => this.actionRestart());
    document.getElementById("btn-answer").addEventListener("click", () => this.actionShowAnswer());
    document.getElementById("btn-undo-slip").addEventListener("click", () => this.actionUndoSlip());
    document.getElementById("btn-reply").addEventListener("click", () => this.advanceOpponentReply());
    document.getElementById("btn-start-mode").addEventListener("click", () => this.toggleOpeningStartMode());
    document.getElementById("btn-reply-mode").addEventListener("click", () => this.toggleReplyMode());
    document.getElementById("btn-next").addEventListener("click", () => this.actionNext());
    document.getElementById("btn-drill-now").addEventListener("click", () => this.actionDrillNow());
    document.getElementById("btn-keep-going").addEventListener("click", () => this.actionKeepGoing());
    document.getElementById("btn-review-now").addEventListener("click", () => this.actionReviewNow());
    document.getElementById("btn-show-all-statuses").addEventListener("click", () => this.actionShowAllStatuses());
    document.getElementById("btn-review-other").addEventListener("click", () => this.actionReviewOther());
    document.getElementById("btn-flip").addEventListener("click", () => this.board.flip());

    // Variation stepping & free-play / Lichess
    document.getElementById("btn-var-toggle").addEventListener("click", () => this.toggleVariationCard());
    document.getElementById("btn-var-start").addEventListener("click", () => this.varGoStart());
    document.getElementById("btn-var-back").addEventListener("click", () => this.varStepBack());
    document.getElementById("btn-var-fwd").addEventListener("click", () => this.varStepForward());
    document.getElementById("btn-var-end").addEventListener("click", () => this.varGoEnd());
    document.getElementById("btn-var-return").addEventListener("click", () => this.exitFreePlay());
    document.getElementById("btn-open-game")?.addEventListener("click", () => {
      if (this.currentDetail?.game_id) this._openGameFromStats(this.currentDetail.game_id);
    });
    document.getElementById("btn-open-lichess-game")?.addEventListener("click", async () => {
      const url = this.currentDetail?.lichess_url;
      if (!url) return;
      try {
        await openLichessUrl(url);
      } catch (err) {
        this.showToast(`Could not open Lichess: ${err.message}`, "bad");
      }
    });
    document.getElementById("btn-open-lichess").addEventListener("click", () => this.openCurrentOnLichess());
    for (const id of ["btn-open-explorer", "btn-explore"]) {
      document.getElementById(id).addEventListener("click", () => this.openCurrentInExplorer());
    }
    document.getElementById("line-scope").addEventListener("click", () => {
      this._clearLineScope();
      this._relistQueue();
    });
    document.getElementById("btn-copy-fen").addEventListener("click", () => this.copyCurrentFen());
    document.getElementById("btn-copy-pgn").addEventListener("click", () => this.copyCurrentPgn());

    // Stats page controls
    document.getElementById("btn-drill-trouble").addEventListener("click", () =>
      this._drillRanked(this.statsTrouble === "leeches" ? "leeches" : "hardest"));
    document.getElementById("stats-trouble-sort").addEventListener("click", (e) => {
      const b = e.target.closest("[data-trouble]");
      if (b) this.setTroubleList(b.dataset.trouble);
    });
    document.querySelectorAll(".scope-btn[data-stats-scope]").forEach((btn) => {
      btn.addEventListener("click", () => this.setStatsScope(btn.dataset.statsScope));
    });
    document.querySelectorAll(".scope-btn[data-lc-side]").forEach((btn) => {
      btn.addEventListener("click", () => this.setLichessSide(btn.dataset.lcSide));
    });
    document.querySelectorAll(".scope-btn[data-lc-filter]").forEach((btn) => {
      btn.addEventListener("click", () => this.setLichessFilter(btn.dataset.lcFilter));
    });
    document.querySelectorAll(".stats-acc-toggle").forEach((btn) => {
      btn.addEventListener("click", () => this.toggleStatsSection(btn.dataset.accTarget));
    });

    // Settings modal & tabs
    document.querySelectorAll(".modal-tab[data-settings-tab]").forEach((tab) => {
      tab.addEventListener("click", () => this.setSettingsTab(tab.dataset.settingsTab));
      tab.addEventListener("keydown", e => {
        if (!["ArrowUp","ArrowDown"].includes(e.key)) return;
        e.preventDefault();
        const tabs = [...tab.parentElement.querySelectorAll("button")];
        const target = tabs[(tabs.indexOf(tab)+(e.key==="ArrowUp"?-1:1)+tabs.length)%tabs.length];
        target.click();
        target.focus();
      });
    });
    document.getElementById("limit-settings").onclick=()=>{
      this.toggleSessionCapPopover(false);
      this.openSettings();
    };
    document.getElementById("btn-open-settings").addEventListener("click", () => this.openSettings());
    document.getElementById("btn-close-settings").addEventListener("click", () => this.closeSettings());
    document.getElementById("btn-cancel-settings").addEventListener("click", () => this.closeSettings());
    document.getElementById("btn-save-settings").addEventListener("click", () => this.saveSettings());
    document.getElementById("btn-reset-marker").addEventListener("click", () => {
      document.getElementById("set-marker").value = DEFAULT_MARKER_PATTERN;
    });
    document.getElementById("btn-reset-fsrs").addEventListener("click", () => this.resetFsrsDefaults());
    document.getElementById("btn-browse-scid").addEventListener("click", () => this.browseFolder("set-scid-dir"));
    document.getElementById("btn-browse-ex").addEventListener("click", () => this.browseFolder("set-ex-dir"));
    document.getElementById("btn-browse-rep")?.addEventListener("click", () => this.browseFolder("set-rep-dir"));
    document.getElementById("btn-browse-games").addEventListener("click", () => this.browseFolder("set-games-dir"));
    document.getElementById("btn-browse-engine").addEventListener("click", () => this.browseFolder("set-engine-path"));
    document.getElementById("set-board-theme").addEventListener("change", (e) => {
      this._renderBoardSwatch(e.target.value);
    });
    const setVol = document.getElementById("set-sound-volume");
    const setSoundEn = document.getElementById("set-sound-enabled");
    if (setVol) {
      setVol.addEventListener("input", () => {
        const v = Math.max(0, Math.min(100, parseInt(setVol.value, 10) || 0));
        if (v > 0 && setSoundEn && !setSoundEn.checked) setSoundEn.checked = true;
        this._syncSettingsVolumeUi();
      });
    }
    if (setSoundEn) {
      setSoundEn.addEventListener("change", () => {
        if (setSoundEn.checked && setVol && (parseInt(setVol.value, 10) || 0) <= 0) {
          setVol.value = "50";
        }
        this._syncSettingsVolumeUi();
      });
    }
    document.getElementById("btn-test-sound")?.addEventListener("click", () => {
      const v = setVol ? (parseInt(setVol.value, 10) || 0) : this.sound.volume;
      this.sound.preview(v > 0 ? v : 50);
    });
    // Clicking the backdrop closes Settings, but only when the press also started there (a text
    // selection dragged out of a field shouldn't close it), and it asks first if anything changed.
    const settingsModal = document.getElementById("settings-modal");
    settingsModal.addEventListener("pointerdown", (e) => {
      this._backdropPressed = e.target === settingsModal;
    });
    settingsModal.addEventListener("click", (e) => {
      if (e.target === settingsModal && this._backdropPressed) this.requestCloseSettings();
    });

    // Global click closes context menu
    window.addEventListener("click", () => this.hideContextMenu());

    // Openings chapter progress controls (Side filter, Started toggle, Expand/Collapse)
    document.querySelectorAll("#stats-ch-side .scope-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.statsChSide = btn.dataset.chSide || "all";
        document.querySelectorAll("#stats-ch-side .scope-btn").forEach((b) => {
          b.classList.toggle("active", b.dataset.chSide === this.statsChSide);
        });
        if (this.state?.settings) {
          this.state.settings.stats_ch_side = this.statsChSide;
          apiPost("/api/settings", { stats_ch_side: this.statsChSide }).catch(() => {});
        }
        this.renderStats();
      });
    });
    document.getElementById("btn-ch-started")?.addEventListener("click", () => {
      this.statsChStartedOnly = !this.statsChStartedOnly;
      this._syncStartedOnly();
      if (this.state?.settings) {
        this.state.settings.stats_ch_started_only = this.statsChStartedOnly;
        apiPost("/api/settings", { stats_ch_started_only: this.statsChStartedOnly }).catch(() => {});
      }
      this.renderStats();
    });
    document.getElementById("btn-ch-expand")?.addEventListener("click", () => {
      this._toggleAllStatsGroups();
    });

    this._bindGameControls();

    // Keyboard shortcuts
    window.addEventListener("keydown", (e) => this._onKeyDown(e));
  }

  _onKeyDown(e) {
    if (this._starting || document.querySelector("dialog[open]")) return;
    if (e.key === "Escape" && !document.getElementById("shortcuts-popover")?.classList.contains("hidden")) {
      this.toggleShortcutsPopover(false);
      return;
    }
    if (e.key === "Escape" && !document.getElementById("session-cap-popover")?.classList.contains("hidden")) {
      this.toggleSessionCapPopover(false);
      return;
    }
    // Ctrl+/Ctrl-/Ctrl+0 fluid UI zoom works on every page
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      if (e.key === "=" || e.key === "+" || e.code === "NumpadAdd") {
        e.preventDefault();
        this.nudgeUiScale(0.05);
        return;
      }
      if (e.key === "-" || e.key === "_" || e.code === "NumpadSubtract") {
        e.preventDefault();
        this.nudgeUiScale(-0.05);
        return;
      }
      if (e.key === "0" || e.code === "Numpad0") {
        e.preventDefault();
        this.applyUiScale(1.0, true, true);
        return;
      }
      if (this._onViewer()) this._onViewerCtrlKey(e);
      else if (e.key.toLowerCase() === "f" && this._focusQueueSearch()) e.preventDefault();
      return;
    }

    if (!document.getElementById("settings-modal").classList.contains("hidden")) {
      if (e.key === "Escape") this.requestCloseSettings();
      else if (e.key === "Tab") this._trapSettingsFocus(e);
      return;
    }
    if (e.altKey) return;
    const tag = (e.target?.tagName || "").toLowerCase();
    if ((tag === "input" && !/^(xp|gv)-engine-on$/.test(e.target.id)) || tag === "select" || tag === "textarea") return;
    if (this._onViewer()) {
      this._onViewerKey(e);
      return;
    }
    if (this.activePage === "explorer") {
      if (e.key.toLowerCase() === "x" && this._xpBack) this._xpReturnToDrill();
      else this._onExplorerKey(e);
      return;
    }
    if (!this._onTrainerPage()) return;

    const k = e.key.toLowerCase();
    if (/^[1-4]$/.test(k) && this.drillState==="completed" && !this.isGamesMode()) return this.actionMarkEasy(Number(k));
    if (this._calc && e.key==="Enter") return this._checkCalculation();
    // A button reached with Tab keeps Space / Enter for itself (one clicked with the mouse does not)
    if ((k === " " || k === "enter") && e.target?.matches?.("button:focus-visible, a:focus-visible, summary:focus-visible")) return;
    if (e.key === "/" && this._focusQueueSearch()) {
      e.preventDefault();
      return;
    }
    if (k === "escape") {
      this.board._cancelPromotion();
      this.hideContextMenu();
      const returned = this.gameReturnToLive();
      if (!returned && document.querySelector(".app-shell.zen-focus")) {
        this.toggleZenMode(false);
      }
      return;
    }
    if (this.awaitingReply && (k === " " || k === "enter" || e.key === "ArrowRight")) {
      e.preventDefault();
      this.advanceOpponentReply();
      return;
    }
    // Learn step: ← / → / Home / End step through moves; Space / Enter advance or start the drill
    if (this._isLearning()) {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        this.learnStep(-1);
        return;
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        this.learnStep(1);
        return;
      }
      if (e.key === "Home" || e.key === "ArrowUp") {
        e.preventDefault();
        this.learnGoStart();
        return;
      }
      if (e.key === "End" || e.key === "ArrowDown") {
        e.preventDefault();
        this.learnGoEnd();
        return;
      }
      if (k === " " || k === "enter") {
        e.preventDefault();
        if (this.drillState === "learning_opening") this.learnPlayNext();
        else this.actionDrillNow();
        return;
      }
    }
    if (this.drillState === "game_setup" && (k === " " || k === "enter")) {
      e.preventDefault();
      this.gameStart();
      return;
    }
    const canHint = this.drillState === "awaiting_first" || this.drillState === "playing_line" || this.drillState === "playing_opening";
    if ((k === " " || k === "enter") && this._queuePanel === "due") {
      e.preventDefault();
      this.actionReviewNow();
    } else if ((k === " " || k === "enter") && this._queuePanel === "due_done") {
      e.preventDefault();
      this.actionShowAllStatuses();
    } else if ((k === " " || k === "enter") && this.drillState === "completed") {
      e.preventDefault();
      this.actionNext();
    } else if (k === "h" && !this.awaitingReply && canHint) {
      this.actionHint();
    } else if (k === "r" && this.currentRow) {
      this.actionRestart();
    } else if (k === "s" && this.currentRow && this.drillState !== "completed") {
      this.actionShowAnswer();
    } else if (k === "e" && this.drillState === "completed" && this.canMarkEasy && !this._easySaving) {
      this.actionMarkEasy();
    } else if (k === "x" && this.drillState === "completed") {
      this.openCurrentInExplorer();
    } else if (k === "f" && this.currentRow) {
      this.board.flip();
    } else if (k === "z") {
      this.toggleZenMode();
    } else if (k === "v" && !document.getElementById("variation-card").classList.contains("hidden")) {
      this.toggleVariationCard();
    } else if (this.drillState === "completed" || this.drillState === "guessing") {
      if (e.key === "ArrowLeft") { e.preventDefault(); this.varStepBack(); }
      else if (e.key === "ArrowRight") { e.preventDefault(); this.varStepForward(); }
      else if (e.key === "ArrowUp" && e.shiftKey) { e.preventDefault(); this.varCycleBranch(-1); }
      else if (e.key === "ArrowDown" && e.shiftKey) { e.preventDefault(); this.varCycleBranch(1); }
      else if (e.key === "Home" || e.key === "ArrowUp") { e.preventDefault(); this.varGoStart(); }
      else if (e.key === "End" || e.key === "ArrowDown") { e.preventDefault(); this.varGoEnd(); }
    }
  }

  // ------------------------------------------------------------- navigation & theme
  isOpeningMode() {
    return this.trainerMode === "openings";
  }

  _openingStartMode() {
    return this.state?.settings?.opening_start_mode || "branch";
  }

  _updateStartModeButton() {
    const btn = document.getElementById("btn-start-mode");
    if (!btn) return;
    const isOp = this.isOpeningMode();
    btn.classList.toggle("hidden", !isOp);
    if (!isOp) return;
    const fromBranch = this._openingStartMode() !== "start";
    const span = btn.querySelector("span");
    if (span) span.textContent = fromBranch ? "From branch" : "From move 1";
    btn.classList.toggle("manual", !fromBranch);
    btn.title = fromBranch
      ? "Starts at each line's branch point; main lines skip the first moves you know. Click for move 1."
      : "Starts every line at move 1. Click for the branch point.";
  }

  async toggleOpeningStartMode() {
    const next = this._openingStartMode() === "branch" ? "start" : "branch";
    if (this.state) this.state.settings.opening_start_mode = next;
    this._updateStartModeButton();
    if (this.isOpeningMode() && this.currentDetail) {
      if (this.study) this.study.full = false;
      this.renderQueueTable();
      this.actionRestart();
    }
    try {
      await apiPost("/api/settings", { opening_start_mode: next });
    } catch (_) {}
  }

  // The Drills, Openings and Guess the Move pages share the board and queue
  _onTrainerPage() {
    return this.activePage === "drills" || this.activePage === "openings" || this.activePage === "games";
  }

  // Focus the queue's search box (trainer pages, no dialog open)
  _focusQueueSearch() {
    if (!this._onTrainerPage()) return false;
    if (!document.getElementById("settings-modal").classList.contains("hidden")) return false;
    const inp = document.getElementById("queue-search");
    inp.focus();
    inp.select();
    return true;
  }

  _syncModeChrome() {
    const isOp = this.isOpeningMode();
    const games = this.isGamesMode();
    this._updateStartModeButton();
    this._setQueueHead(games);
    document.getElementById("page-drills").classList.toggle("mode-games", games);
    document.querySelector("#btn-answer span").textContent = games ? "Show move" : "Show answer";
    document.getElementById("btn-answer").title = games
      ? "Show the game move (S)"
      : "Reveal the solution. An unanswered graded position counts as missed (S).";
    document.getElementById("btn-restart").title = games ? "Restart the game (R)" : "Return to the start. Restarting keeps hints already used (R).";
    document.querySelector("#variation-card .var-title").textContent = games ? "Moves & annotations" : "Solution & variations";
    const scHint = document.getElementById("shortcuts-hint");
    if (scHint) {
      scHint.innerHTML = games
        ? "<kbd>R</kbd> Restart <kbd>S</kbd> Move <kbd>Space</kbd> Reply <kbd>Esc</kbd> Live <kbd>F</kbd> Flip <kbd>Ctrl ±</kbd> Zoom"
        : "<kbd>H</kbd> Hint <kbd>R</kbd> Restart <kbd>S</kbd> Answer <kbd>Space</kbd> Next <kbd>F</kbd> Flip <kbd>Ctrl ±</kbd> Zoom";
    }
    if (games) {
      document.getElementById("queue-search").placeholder = "Search games";
      document.getElementById("drills-page-title").textContent = "Guess the Move";
      document.getElementById("filter-db-label").textContent = "Collection";
      document.getElementById("queue-title").textContent = "Games";
      this.refreshBookOptions();
      return;
    }
    document.getElementById("queue-search").placeholder = isOp ? "Search lines" : "Search exercises";
    document.getElementById("drills-page-title").textContent = isOp ? "Opening repertoire" : "Exercise drills";
    document.getElementById("filter-db-label").textContent = isOp ? "Side" : "Book";
    document.getElementById("queue-title").textContent = isOp ? "Repertoire lines" : "Exercise queue";
    document.getElementById("th-book").textContent = isOp ? "Repertoire" : "Book";
    document.getElementById("th-ref").textContent = isOp ? "Line" : "#";
    const capLbl = document.getElementById("cap-control-label");
    if (capLbl) capLbl.textContent = isOp ? "New lines / day" : "New book cards";
    const capWrap = document.getElementById("cap-control-wrap");
    if (capWrap) {
      capWrap.title = isOp
        ? "New opening lines per day"
        : "New exercises per day";
    }
    const cfg = this.state?.settings || {};
    const capVal = isOp
      ? (cfg.opening_new_per_day ?? 15)
      : (cfg.new_per_day ?? 15);
    document.getElementById("input-new-cap").value = capVal;
    const capTxt = document.getElementById("session-cap-text");
    if (capTxt) capTxt.textContent = "Limits";
    this._updateStartModeButton();
    this._restoreModeFiltersFromSettings();
  }

  // Order by Most played: opening lines only, once a Lichess username is set
  _syncPlayedOrderOption() {
    // Taken out of the list rather than hidden: some dropdowns still list a hidden option
    this._playedOption ||= document.getElementById("order-played");
    const played = this._playedOption;
    const show = this.isOpeningMode() && Boolean(this.state?.lichess?.enabled);
    const orderSel = document.getElementById("filter-order");
    if (!show && orderSel.value === "played") orderSel.value = "review";
    played.hidden = !show;
    played.disabled = !show;
    if (show && !played.isConnected) orderSel.insertBefore(played, orderSel.querySelector('option[value="random"]'));
    else if (!show && played.isConnected) played.remove();
  }

  _restoreModeFiltersFromSettings() {
    const cfg = this.state?.settings || {};
    const isOp = this.isOpeningMode();
    const statusKey = isOp ? "opening_filter_status" : "filter_status";
    const orderKey = isOp ? "opening_filter_order" : "filter_order";
    const hideKey = isOp ? "opening_filter_hide_retired" : "filter_hide_retired";

    const statusSel = document.getElementById("filter-status");
    const sv = cfg[statusKey] || "all";
    statusSel.value = [...statusSel.options].some((o) => o.value === sv) ? sv : "all";

    const orderSel = document.getElementById("filter-order");
    this._syncPlayedOrderOption();
    // Orders that were merged away: Most lapses into Hardest first, Smart review and Newly added
    // first into Review
    const ov = ({ lapses: "hardest", smart: "review", newest_added: "review" })[cfg[orderKey]] || cfg[orderKey] || "review";
    orderSel.value = [...orderSel.options].some((o) => o.value === ov && !o.disabled) ? ov : "review";

    document.getElementById("filter-hide-retired").checked = cfg[hideKey] !== false;
    this.refreshBookOptions();
  }

  // `resume`: back to the drill you left for the Explorer, with everything as it was
  showPage(page, skipRebuild = false, browse = false, resume = false) {
    if (!skipRebuild) this._statsReturn = false;
    this.activePage = page;
    document.querySelectorAll(".toast.has-undo").forEach((el) => el.remove());
    // No engine left thinking behind another page, and no note left unsaved
    this.xpEngine.sync();
    this._gvLeave();
    const sectionId = (page === "openings" || page === "games") ? "page-drills" : page === "book" ? "page-viewer" : `page-${page}`;
    const navPage = page === "book" ? "databases" : page;
    document.querySelectorAll(".page").forEach((s) => s.classList.toggle("active", s.id === sectionId));
    document.querySelectorAll(".nav-item[data-page]").forEach((b) => b.classList.toggle("active", b.dataset.page === navPage));

    if (this._onTrainerPage()) {
      if (!resume) this._clearLineScope();
      this._xpBack = null;
      const nextMode = page === "openings" ? "openings" : page === "games" ? "games" : "exercises";
      const modeChanged = nextMode !== this.trainerMode;
      // Preserve an in-progress guess-the-move game when switching away to Drills/Openings
      if (modeChanged && this.trainerMode === "games" && this.drillState === "guessing" && this.game) {
        this._pauseActiveGame();
      }
      this.trainerMode = nextMode;
      this._setBrowsing(browse);
      if (modeChanged) {
        this._dueRun = false;
        // A search belongs to the list it was typed in
        document.getElementById("queue-search").value = "";
        this._syncModeChrome();
        this._updateReplyModeButton();
      } else {
        this._updateStartModeButton();
      }
      if (browse) {
        this.toggleZenMode(false);
        this._calc = null;
        this.study = null;
        this.showEmptyState();
        this.rebuildQueueAndSelect(false);
      } else if (modeChanged && !skipRebuild) {
        if (nextMode === "games" && this._pausedGame) this._resumePausedGame();
        else this.rebuildQueueAndSelect(false);
      }
      requestAnimationFrame(() => this._updateBoardSize());
    } else if (page === "databases") {
      this.toggleZenMode(false);
      this.renderDatabases();
      this.loadRefDbs();
    } else if (page === "viewer") {
      this.toggleZenMode(false);
      this.loadViewer();
    } else if (page === "book") {
      this.toggleZenMode(false);
      this._gvTurnTo("book");
      this._bkResume();
    } else if (page === "explorer") {
      this.toggleZenMode(false);
      document.getElementById("xp-return").classList.toggle("hidden", !this._xpBack);
      this.loadExplorer();
    } else if (page === "stats") {
      this.toggleZenMode(false);
      this.loadStats();
    }
  }

  _applySidebarCollapsed() {
    const sidebar = document.querySelector(".sidebar");
    if (!sidebar) return;
    let collapsed = true;
    if (typeof this.state?.settings?.sidebar_collapsed === "boolean") {
      collapsed = this.state.settings.sidebar_collapsed;
      try {
        localStorage.setItem("scid_sidebar_expanded", collapsed ? "0" : "1");
      } catch (_) {}
    } else {
      try {
        collapsed = localStorage.getItem("scid_sidebar_expanded") !== "1";
      } catch (_) {}
    }
    const expanded = !collapsed;
    sidebar.classList.toggle("is-collapsed", collapsed);
    const btn = document.getElementById("btn-toggle-sidebar");
    if (btn) {
      btn.setAttribute("aria-expanded", expanded ? "true" : "false");
      btn.title = collapsed ? "Expand sidebar" : "Collapse sidebar";
      const lbl = btn.querySelector(".btn-label");
      if (lbl) lbl.textContent = collapsed ? "Expand" : "Collapse";
    }
    requestAnimationFrame(() => this._updateBoardSize());
  }

  toggleZenMode(force) {
    const shell = document.querySelector(".app-shell");
    if (!shell) return;
    const next = typeof force === "boolean" ? force : !shell.classList.contains("zen-focus");
    if (next && (!this._onTrainerPage() || this._browsing)) {
      if (typeof force !== "boolean") this.showToast("Focus mode is for drilling: start a review or pick an item first.", "info", 3000);
      return;
    }
    shell.classList.toggle("zen-focus", next);
    const btn = document.getElementById("btn-zen-mode");
    if (btn) btn.setAttribute("aria-pressed", next ? "true" : "false");
    if (next) {
      this.toggleSessionCapPopover(false);
      this.toggleShortcutsPopover(false);
    }
    requestAnimationFrame(() => this._updateBoardSize());
  }

  toggleSessionCapPopover(show) {
    const pop = document.getElementById("session-cap-popover");
    const btn = document.getElementById("btn-session-cap");
    if (!pop || !btn) return;
    const open = show ?? pop.classList.contains("hidden");
    if (open) {
      const r = btn.getBoundingClientRect();
      pop.style.top = `${Math.round(r.bottom + 6)}px`;
      pop.style.right = `${Math.max(8, Math.round(window.innerWidth - r.right))}px`;
    }
    pop.classList.toggle("hidden", !open);
    btn.setAttribute("aria-expanded", open ? "true" : "false");
  }

  async applyUiScale(scale, persist = false, notify = false) {
    const clamped = Math.round(Math.max(0.75, Math.min(1.50, Number(scale) || 1.0)) * 100) / 100;
    this._uiScale = clamped;
    document.documentElement.style.setProperty("--ui-scale", String(clamped));
    requestAnimationFrame(() => this._updateBoardSize());
    if (notify) {
      const pct = Math.round(clamped * 100);
      this.showToast(`UI Scale: ${pct}%${clamped === 1 ? " (Auto)" : " (Ctrl+0 to reset)"}`, "info", 1800);
    }
    if (persist && this.state) {
      this.state.settings.ui_scale = clamped;
      // On another device the zoom is kept in this browser, so the laptop's zoom isn't the PC's
      if (SCID_REMOTE) {
        localUiScale(clamped);
        return;
      }
      try {
        await apiPost("/api/settings", { ui_scale: clamped });
      } catch (_) {}
    }
  }

  nudgeUiScale(delta) {
    const cur = this._uiScale ?? this.state?.settings?.ui_scale ?? 1.0;
    this.applyUiScale(cur + delta, true, true);
  }

  toggleShortcutsPopover(show) {
    const pop = document.getElementById("shortcuts-popover");
    const btn = document.getElementById("btn-shortcuts-help");
    if (!pop || !btn) return;
    const open = show ?? pop.classList.contains("hidden");
    if (open) {
      // Fixed position under the button, right-aligned with it
      const r = btn.getBoundingClientRect();
      pop.style.top = `${Math.round(r.bottom + 6)}px`;
      pop.style.right = `${Math.max(8, Math.round(window.innerWidth - r.right))}px`;
    }
    pop.classList.toggle("hidden", !open);
    btn.setAttribute("aria-expanded", open ? "true" : "false");
  }

  async toggleSound() {
    this.sound.enabled = !this.sound.enabled;
    const payload = { sound_enabled: this.sound.enabled };
    if (this.sound.enabled && this.sound.volume <= 0) {
      this.sound.setVolume(50);
      payload.sound_volume = 50;
    }
    this._updateSoundButton();
    if (this.state) {
      this.state.settings.sound_enabled = this.sound.enabled;
      if (payload.sound_volume !== undefined) this.state.settings.sound_volume = payload.sound_volume;
      try {
        await apiPost("/api/settings", payload);
      } catch (_) {}
    }
  }

  onSidebarVolumeInput(rawVal) {
    const v = Math.max(0, Math.min(100, parseInt(rawVal, 10) || 0));
    this.sound.setVolume(v);
    this.sound.enabled = v > 0;
    this._updateSoundButton();
  }

  async commitSidebarVolume(rawVal) {
    const v = Math.max(0, Math.min(100, parseInt(rawVal, 10) || 0));
    this.sound.setVolume(v);
    this.sound.enabled = v > 0;
    this._updateSoundButton();
    if (v > 0) this.sound.move();
    if (this.state) {
      this.state.settings.sound_volume = v;
      this.state.settings.sound_enabled = this.sound.enabled;
      try {
        await apiPost("/api/settings", { sound_volume: v, sound_enabled: this.sound.enabled });
      } catch (_) {}
    }
  }

  _updateSoundButton() {
    const btn = document.getElementById("btn-toggle-sound");
    const row = document.getElementById("sidebar-volume-row");
    const slider = document.getElementById("sidebar-volume");
    const valEl = document.getElementById("sidebar-volume-val");
    const vol = this.sound.volume ?? 50;
    const audible = this.sound.enabled && vol > 0;
    btn.innerHTML = audible ? ICONS.soundOn : ICONS.soundOff;
    btn.title = audible ? `Board sounds: ON (${vol}%) — click to mute` : "Board sounds: OFF — click to unmute";
    if (row) row.classList.toggle("is-muted", !audible);
    if (slider) {
      slider.value = String(vol);
      slider.style.setProperty("--vol-pct", `${vol}%`);
      slider.title = `Board sound volume: ${vol}%`;
    }
    if (valEl) valEl.textContent = `${vol}%`;
  }

  _syncSettingsVolumeUi() {
    const setVol = document.getElementById("set-sound-volume");
    const setSoundEn = document.getElementById("set-sound-enabled");
    const valEl = document.getElementById("set-sound-volume-val");
    const ctrl = document.getElementById("settings-volume-ctrl");
    if (!setVol) return;
    const v = Math.max(0, Math.min(100, parseInt(setVol.value, 10) || 0));
    const muted = (setSoundEn && !setSoundEn.checked) || v <= 0;
    setVol.style.setProperty("--vol-pct", `${v}%`);
    if (valEl) valEl.textContent = `${v}%`;
    if (ctrl) ctrl.classList.toggle("is-muted", muted);
  }

  // Guess the move has its own setting, Manual unless you turn it on, so there's time to read
  // the note on your move before the opponent replies
  _autoReplyKey() {
    return this.isGamesMode() ? "game_auto_reply" : "auto_play_reply";
  }

  _isAutoReply() {
    const val = this.state?.settings?.[this._autoReplyKey()];
    return this.isGamesMode() ? val === true : val !== false;
  }

  _updateReplyModeButton() {
    const btn = document.getElementById("btn-reply-mode");
    if (!btn) return;
    const auto = this._isAutoReply();
    btn.innerHTML = auto
      ? `${ICONS.autoReply}<span>Auto replies</span>`
      : `${ICONS.manualReply}<span>Manual replies</span>`;
    btn.classList.toggle("manual", !auto);
    const delay = this.state?.settings?.opponent_delay_ms ?? 800;
    btn.title = auto
      ? `Opponent replies after ${delay} ms. Click for Manual.`
      : "You play the opponent's reply (Space). Click for Auto.";
  }

  async toggleReplyMode() {
    const nextVal = !this._isAutoReply();
    const key = this._autoReplyKey();
    if (this.state) this.state.settings[key] = nextVal;
    this._updateReplyModeButton();
    if (this.awaitingReply) {
      if (nextVal) {
        this.advanceOpponentReply();
      } else {
        this._clearTimers();
        this.setFeedback(
          "good",
          `✓ ${this.currentNode?.move_label || "Good"}`,
          ""
        );
        this._updateActionButtons();
      }
    }
    try {
      await apiPost("/api/settings", { [key]: nextVal });
    } catch (_) {}
  }

  _updateSidebarDueBadges() {
    if (!this.state) return;
    const dueBadge = document.getElementById("badge-due");
    if (this.state.summary?.due > 0) {
      dueBadge.textContent = this.state.summary.due;
      dueBadge.classList.remove("hidden");
    } else {
      dueBadge.classList.add("hidden");
    }
    const opBadge = document.getElementById("badge-openings-due");
    const opDue = this.state.opening_summary?.due || 0;
    if (opBadge) {
      if (opDue > 0) {
        opBadge.textContent = opDue;
        opBadge.title = `${opDue} due`;
        opBadge.classList.remove("hidden");
      } else {
        opBadge.classList.add("hidden");
      }
    }
  }

  refreshLiveDueTimers() {
    if (!this.state) return;
    const nowSec = Date.now() / 1000;
    let changed = false;

    const refreshList = (arr, summ) => {
      let dueCnt = 0;
      let nextDue = null;
      for (const item of arr || []) {
        if (item.state === "retired" || item.due === null || item.due === undefined) continue;
        const nextState = item.due <= nowSec ? "due" : "later";
        const nextText = formatDueLive(item.due, nowSec);
        if (item.state !== nextState || item.due_text !== nextText) {
          item.state = nextState;
          item.due_text = nextText;
          changed = true;
        }
        if (nextState === "due") {
          dueCnt++;
        } else if (nextDue === null || item.due < nextDue) {
          nextDue = item.due;
        }
      }
      if (summ) {
        const nextTxt = nextDue !== null ? formatDueLive(nextDue, nowSec) : "";
        if (summ.due !== dueCnt || summ.next_due_text !== nextTxt) {
          summ.due = dueCnt;
          summ.next_due = nextDue;
          summ.next_due_text = nextTxt;
          changed = true;
        }
      }
    };

    refreshList(this.state.exercises, this.state.summary);
    refreshList(this.state.openings, this.state.opening_summary);
    if (!changed) return;
    if (this._queuePanel) {
      // Never swap an exercise onto the board unprompted: refresh the end screen so it can
      // announce newly-due reviews, and let the user choose when to start them.
      this._updateSidebarDueBadges();
      this.filtered = this._computeFilteredQueue();
      this.renderSummary();
      this.renderQueueTable();
      const pick = this._pickReviewItem();
      this.showQueueDonePanel(pick.row ? { dueNow: true, prev: this._queuePanel } : pick);
      return;
    }

    this._updateSidebarDueBadges();
    if (!this.isGamesMode()) this._refreshFiltered();
    this.renderSummary();
    this.renderQueueTable();
    this._updateBoardFooter();
  }

  // ------------------------------------------------------------- sync & state
  setSyncBusy(busy) {
    const icon = document.getElementById("sync-icon-side");
    icon.classList.toggle("spinning", busy);
    document.getElementById("btn-sync-side").setAttribute("aria-label", busy ? "Syncing…" : "Sync now");
    for (const id of ["btn-sync-side", "btn-sync-dbs"]) {
      document.getElementById(id).disabled = busy;
    }
  }

  async triggerSync(force = false, startup = false) {
    this.setSyncBusy(true);
    try {
      const st = await apiPost("/api/sync", { force });
      this.applyServerState(st);
      // Startup selects the landing page after sync. Today needs no active exercise.
      if (!startup) this.rebuildQueueAndSelect();
      this._reportSync(st.sync, startup);
    } catch (err) {
      this.showToast(`Sync failed: ${err.message}`, "bad", 6000);
    } finally {
      this.setSyncBusy(false);
    }
  }

  async _waitForServerSync() {
    for (;;) {
      await new Promise((r) => setTimeout(r, 400));
      const { syncing } = await apiGet("/api/revision");
      if (!syncing) return apiGet("/api/state");
    }
  }

  // Toasts for a finished sync: problems always, news (new databases, exercises, lines) always,
  // and an "all up to date" note only for a sync you asked for
  _reportSync(sync, startup) {
    if (!sync) return;
    if (sync.parse_issues && sync.parse_issues.length) {
      const detail = sync.parse_issues
        .map((p) => `${p.db}: ${p.count} game${p.count === 1 ? "" : "s"}`)
        .join(", ");
      this.showToast(`Some games had unreadable moves and were partly skipped (${detail}). Details on the Library page.`, "bad", 9000);
    }
    if (sync.errors && sync.errors.length) {
      const msg = sync.errors.map((e) => `${e.db}: ${e.error}`).join("; ");
      this.showToast(`Sync warning: ${msg}`, "bad", 7000);
    } else if ((sync.new_dbs && sync.new_dbs.length > 0) || sync.new_count > 0 || (sync.new_opening_count || 0) > 0 || (sync.migrated_opening_count || 0) > 0) {
      const parts = [`Synced ${sync.db_count} databases`];
      if (sync.new_dbs && sync.new_dbs.length > 0) {
        parts.push(`+${sync.new_dbs.length} new DB (${sync.new_dbs.join(", ")})`);
      }
      if (sync.new_count > 0) {
        parts.push(`+${sync.new_count} new exercise${sync.new_count === 1 ? "" : "s"}`);
      }
      if ((sync.new_opening_count || 0) > 0) {
        parts.push(`+${sync.new_opening_count} new opening line${sync.new_opening_count === 1 ? "" : "s"}`);
      }
      const migrated = sync.migrated_opening_count || 0;
      if (migrated > 0) {
        parts.push(`${migrated} edited opening line${migrated === 1 ? "" : "s"} kept ${migrated === 1 ? "its" : "their"} progress`);
      }
      this.showToast(parts.join(" · "), "good", 6000);
    } else if (!startup) {
      const note = sync.exported_dbs.length ? `${sync.exported_dbs.length} updated` : "all up to date";
      const opPart = sync.opening_count ? ` · ${sync.opening_count} opening lines` : "";
      const gamePart = sync.game_count ? ` · ${sync.game_count} master game${sync.game_count === 1 ? "" : "s"}` : "";
      this.showToast(`Synced ${sync.db_count} databases · ${sync.exercise_count} exercises${opPart}${gamePart} (${note})`, "info", 3800);
    }
  }

  async triggerLichessFetch() {
    if (!this.state?.lichess?.enabled) {
      this.openSettings("lichess");
      return;
    }
    try {
      const res = await apiPost("/api/lichess/fetch");
      if (res.lichess && this.state) {
        Object.assign(this.state.lichess, res.lichess);
      }
      this._renderLichessHint();
      if (this.activePage === "databases") this.renderDatabases();
      if (this.activePage === "stats" && this.statsScope === "lichess") this._renderLichessStats();
      if (res.started) {
        this._manualLichessFetch = true;
        this.showToast("Fetching new Lichess games…", "info", 2500);
      }
      if (res.lichess?.state === "fetching") {
        this._watchLichessFetch();
      } else if (res.started) {
        this._manualLichessFetch = false;
        const n = res.lichess?.fetched || 0;
        await this._refreshLichessCounts();
        this.showToast(
          n > 0 ? `Fetched ${n} new Lichess game${n === 1 ? "" : "s"}.` : "Lichess games are up to date.",
          n > 0 ? "good" : "info",
          3000
        );
      }
    } catch (err) {
      this.showToast(`Could not start Lichess fetch: ${err.message}`, "bad");
    }
  }

  async triggerBlunderScan() {
    if (!this.state?.lichess?.enabled) {
      this.openSettings("lichess");
      return;
    }
    try {
      const res = await apiPost("/api/lichess/blunders/scan");
      if (res.lichess && this.state) {
        Object.assign(this.state.lichess, res.lichess);
      }
      this._renderLichessHint();
      if (this.activePage === "databases") this.renderDatabases();
      if (this.activePage === "stats" && this.statsScope === "lichess") this._renderLichessStats();
      this._watchLichessFetch();
      if (res.started) {
        this.showToast("Scanning unanalyzed Lichess games with Stockfish…", "info", 3000);
      } else if (res.lichess?.blunders?.state === "error") {
        this.showToast(res.lichess.blunders.error, "bad", 6000);
      }
    } catch (err) {
      this.showToast(`Could not start blunder scan: ${err.message}`, "bad");
    }
  }

  async stopBlunderScan() {
    try {
      const res = await apiPost("/api/lichess/blunders/stop");
      if (res.lichess && this.state) {
        Object.assign(this.state.lichess, res.lichess);
      }
      await this._refreshLichessCounts();
      this.showToast("Stopped blunder scan. Scanned games were saved.", "info", 3000);
    } catch (err) {
      this.showToast(`Could not stop blunder scan: ${err.message}`, "bad");
    }
  }

  async drillGameMistakes(phase = "__all__", searchQuery = "") {
    if (!this.state) return;
    const have = (this.state.exercises || []).filter((e) => e.blunder_kind).length;
    if (!have || have !== (this.state.lichess?.blunders?.cards ?? have)) await this._refreshLichessCounts();
    const chVal = phase || "__all__";
    this.state.settings.filter_db = MISTAKES_LABEL;
    this.state.settings.filter_chapter = chVal;
    this.state.settings.filter_status = "all";
    this.showPage("drills");
    this.refreshBookOptions();
    document.getElementById("filter-db").value = MISTAKES_LABEL;
    this.refreshChapterOptions(chVal);
    const chSel = document.getElementById("filter-chapter");
    if ([...chSel.options].some((o) => o.value === chVal)) {
      chSel.value = chVal;
    } else {
      chSel.value = "__all__";
      this.state.settings.filter_chapter = "__all__";
    }
    document.getElementById("filter-status").value = "all";
    const searchInp = document.getElementById("queue-search");
    if (searchInp) searchInp.value = searchQuery || "";
    this._persistFilters();
    this.filtered = this._computeFilteredQueue();
    if (this._usesDailyQueue() && !this._pickReviewItem().row) {
      // Nothing due and today's new cards are done: show the list to pick from
      this._setBrowsing(true);
      this.showEmptyState();
    }
    this.rebuildQueueAndSelect(false);
  }

  // How many Game mistakes cards you can drill now: the due ones, then new ones within their limit
  _mistakesToDrill() {
    const rows = (this.state?.exercises || []).filter((e) => e.personal);
    const due = rows.filter((e) => e.state === "due").length;
    const waiting = rows.filter((e) => e.state === "new").length;
    const fresh = this._newCapOverride.exercises === this._todayKey() ? waiting : Math.min(waiting, this._left("personal"));
    return { due, fresh };
  }

  // Your Lichess games (and any local Stockfish blunder scan) run in the background. While either
  // is running, check on it every 2 s; when new games or blunders land, refresh counts & cards.
  _watchLichessFetch() {
    const lc = this.state?.lichess;
    const working = (st) => st?.state === "fetching" || ["scanning", "checking"].includes(st?.blunders?.state);
    const busy = working(lc);
    if (this._lichessTimer || !lc?.enabled || !busy) return;
    let lastCards = lc.blunders?.cards ?? 0;
    const tick = async () => {
      const st = await apiGet("/api/lichess/status").catch(() => null);
      const stillBusy = working(st);
      if (stillBusy) {
        Object.assign(this.state.lichess, st);
        const nowCards = st.blunders?.cards ?? 0;
        if (nowCards !== lastCards) {
          lastCards = nowCards;
          await this._refreshLichessCounts();
        } else {
          this._renderLichessHint();
          this._renderCheckNote();
          if (this.activePage === "databases") this.renderDatabases();
          if (this.activePage === "stats" && this.statsScope === "lichess") this._renderLichessStats();
        }
        this._lichessTimer = setTimeout(tick, 2000);
        return;
      }
      this._lichessTimer = null;
      if (!st) return;
      const manual = Boolean(this._manualLichessFetch);
      this._manualLichessFetch = false;
      if (st.state === "error") this.showToast(`Lichess: ${st.error}`, "bad", 7000);
      else if (manual) {
        const n = st.fetched || 0;
        this.showToast(
          n > 0 ? `Fetched ${n} new Lichess game${n === 1 ? "" : "s"}.` : "Lichess games are up to date.",
          n > 0 ? "good" : "info",
          3000
        );
      }
      if (st.blunders?.state === "error") this.showToast(`Blunder scan: ${st.blunders.error}`, "bad", 7000);
      await this._refreshLichessCounts();
    };
    this._lichessTimer = setTimeout(tick, 1500);
  }

  // New Lichess counts and blunder cards without disturbing the item on the board
  async _refreshLichessCounts() {
    let fresh;
    try {
      fresh = await apiGet("/api/state");
    } catch {
      return;
    }
    if (!this.state) return;
    this.state.lichess = fresh.lichess;
    this.state.training = fresh.training;
    this.state.revision = fresh.revision;
    if (Array.isArray(fresh.exercises)) {
      this.state.exercises = fresh.exercises;
      this.state.summary = fresh.summary;
    }
    const byId = new Map((fresh.openings || []).map((r) => [r.id, r]));
    for (const row of this.state.openings || []) {
      const f = byId.get(row.id);
      if (f) Object.assign(row, { played: f.played, played_last: f.played_last });
    }
    this._renderLichessHint();
    if (this.activePage === "databases") this.renderDatabases();
    if (this._onTrainerPage() && !this.isGamesMode()) {
      this.refreshBookOptions();
      this.filtered = this._computeFilteredQueue();
      this.renderSummary();
      this.renderQueueTable();
      if (this.currentRow) this._highlightQueueRow(this.currentRow.id);
    }
    if (this.activePage === "stats" && this.statsScope === "lichess") this.loadStats();
  }

  // ------------------------------------------------------------- other windows
  // Drills done in another window (the laptop over Tailscale, or a second window here) are saved on
  // this PC, but each window keeps the copy of the state it loaded. So check for news when you come
  // back to the window, and every 20 s while it shows: one small request, and the whole state only
  // when something changed.
  _watchForOtherWindows() {
    const check = () => {
      if (!document.hidden) this._checkForChanges();
    };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    this._changesTicker = setInterval(check, 20000);
  }

  async _checkForChanges() {
    if (!this.state || this._checkingChanges) return;
    this._checkingChanges = true;
    try {
      // Let a result being saved here land first; if you save another while this checks, skip it
      // (the next check sees that save too)
      const save = this._pendingSave;
      await save?.catch(() => {});
      const { revision, study_day } = await apiGet("/api/revision");
      if (revision === this.state.revision && study_day === this.state.study_day) return;
      const fresh = await apiGet("/api/state");
      if (this.state && this._pendingSave === save && this.drillState !== "loading") this._takeFreshState(fresh);
    } catch {
      // The PC is out of reach for a moment: try again next time
    } finally {
      this._checkingChanges = false;
    }
  }

  // Take in state another window changed. An item on the board stays, unless it was done
  // elsewhere and you haven't touched it here: then go on to the next one, as after drilling it.
  _takeFreshState(fresh) {
    const row = this.currentRow;
    const freshRow = row
      ? [...(fresh.exercises || []), ...(fresh.openings || []), ...(fresh.games || [])]
        .find((r) => r.kind === row.kind && r.id === row.id)
      : null;
    const doneElsewhere = Boolean(freshRow) && freshRow.attempts !== row.attempts;
    // Each window keeps its own zoom
    fresh.settings.ui_scale = this.state.settings.ui_scale;
    this.applyServerState(fresh);
    if (this.activePage === "stats") this.loadStats();
    else if (this.activePage === "viewer") this.loadViewer();
    else if (this.activePage === "book") this._bkResume();

    const moveOn = !this.isGamesMode() &&
      (this.drillState === "idle" || (doneElsewhere && !this._drillTouched));
    if (moveOn) {
      this.rebuildQueueAndSelect(false);
      return;
    }
    if (freshRow) this.currentRow = freshRow;
    this._refreshFiltered();
    this.renderSummary();
    this.renderQueueTable();
    if (this.currentRow) this._highlightQueueRow(this.currentRow.id);
    this._updateBoardFooter();
  }

  // The filters on screen, which can differ from the saved ones (the Review button, Drill these on
  // Stats). Games has none of those.
  _shownFilters() {
    if (!this.state || !this._onTrainerPage() || this.isGamesMode()) return null;
    const values = ["filter-db", "filter-chapter", "filter-status", "filter-order"]
      .map((id) => [id, document.getElementById(id).value]);
    return { values, hideRetired: document.getElementById("filter-hide-retired").checked };
  }

  // Put them back after a reload of the state; one whose option is gone keeps the saved value
  _keepShownFilters(shown) {
    if (!shown) return;
    document.getElementById("filter-hide-retired").checked = shown.hideRetired;
    for (const [id, value] of shown.values) {
      const sel = document.getElementById(id);
      if (id === "filter-chapter") this.refreshChapterOptions(value);
      if ([...sel.options].some((o) => o.value === value && !o.disabled)) sel.value = value;
    }
  }

  applyServerState(st) {
    const shown = this._shownFilters();
    const relink = this.state && this.state.links_version !== st.links_version;
    this.state = st;
    if (relink) this._xpLinksChanged();
    this._watchLichessFetch();  // this window may have opened, or caught up, while one is running
    const cfg = st.settings;

    // Theme, board palette, coordinates, UI scale, reply mode & sound
    document.documentElement.dataset.theme = "slate";
    document.documentElement.dataset.board = cfg.board_theme || "encroissant";
    document.documentElement.dataset.coords = cfg.board_coords || "inside";
    if (SCID_REMOTE) cfg.ui_scale = localUiScale() ?? 1.0;
    this.applyUiScale(cfg.ui_scale ?? 1.0, false, false);
    this.sound.enabled = cfg.sound_enabled !== false;
    this.sound.setVolume(cfg.sound_volume ?? 50);
    this.statsChSide = ["all", "White", "Black"].includes(cfg.stats_ch_side) ? cfg.stats_ch_side : "all";
    this.statsChStartedOnly = Boolean(cfg.stats_ch_started_only);
    document.querySelectorAll("#stats-ch-side .scope-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.chSide === this.statsChSide);
    });
    this._syncStartedOnly();
    this._applySidebarCollapsed();
    this._applyStatsCollapsed?.();
    this._applyVarCollapsed();
    this._syncPlayedOrderOption();
    this._updateSoundButton();
    this._updateReplyModeButton();
    const capVal = this.isOpeningMode()
      ? (cfg.opening_new_per_day ?? 15)
      : (cfg.new_per_day ?? 15);
    document.getElementById("input-new-cap").value = capVal;
    const capTxt = document.getElementById("session-cap-text");
    if (capTxt) capTxt.textContent = "Limits";

    // Badges
    const dueBadge = document.getElementById("badge-due");
    if (st.summary.due > 0) {
      dueBadge.textContent = st.summary.due;
      dueBadge.title = `${st.summary.due} due`;
      dueBadge.classList.remove("hidden");
    } else {
      dueBadge.classList.add("hidden");
    }

    const opDue = st.opening_summary?.due || 0;
    const opBadge = document.getElementById("badge-openings-due");
    if (opBadge) {
      if (opDue > 0) {
        opBadge.textContent = opDue;
        opBadge.title = `${opDue} due`;
        opBadge.classList.remove("hidden");
      } else {
        opBadge.classList.add("hidden");
      }
    }

    this._renderImportBadge();

    this._syncModeChrome();
    this._keepShownFilters(shown);
    this.renderDatabases();
  }

  async _persistFilters() {
    if (!this.state) return;
    this._dueRun = false; // you picked filters of your own
    const payload = this.isGamesMode()
      ? {
          game_filter_db: document.getElementById("filter-db").value || "__all__",
          game_filter_era: document.getElementById("filter-game-era").value || "__all__",
          game_filter_status: document.getElementById("filter-game-status").value || "all",
          game_filter_order: document.getElementById("filter-game-order").value || "collection",
        }
      : this.isOpeningMode()
      ? {
          opening_filter_side: document.getElementById("filter-db").value || "__all__",
          opening_filter_chapter: document.getElementById("filter-chapter").value || "__all__",
          opening_filter_status: document.getElementById("filter-status").value || "all",
          opening_filter_order: document.getElementById("filter-order").value || "review",
          opening_filter_hide_retired: document.getElementById("filter-hide-retired").checked,
        }
      : {
          filter_db: document.getElementById("filter-db").value || "__all__",
          filter_chapter: document.getElementById("filter-chapter").value || "__all__",
          filter_status: document.getElementById("filter-status").value || "all",
          filter_order: document.getElementById("filter-order").value || "review",
          filter_hide_retired: document.getElementById("filter-hide-retired").checked,
        };
    Object.assign(this.state.settings, payload);
    try {
      await apiPost("/api/settings", payload);
    } catch (_) {}
  }

  refreshBookOptions() {
    const sel = document.getElementById("filter-db");
    if (this.isGamesMode()) {
      const desired = this.state?.settings?.game_filter_db || "__all__";
      const labels = [...new Set((this.state?.games || []).map((g) => g.db_label))].sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "base" })
      );
      const mine = new Set((this.state?.games || []).filter((g) => g.mine).map((g) => g.db_label));
      const options = (list) => list.map((l) => `<option value="${escapeHtml(l)}">${escapeHtml(l)}</option>`).join("");
      sel.innerHTML = `<option value="__all__">All master games</option>` + options(labels.filter((l) => !mine.has(l))) +
        (mine.size ? `<optgroup label="My games">${options(labels.filter((l) => mine.has(l)))}</optgroup>` : "");
      sel.value = labels.includes(desired) ? desired : "__all__";
      this._refreshGameFilters();
      return;
    }
    if (this.isOpeningMode()) {
      const desired = this.state?.settings?.opening_filter_side || sel.value || "__all__";
      sel.innerHTML = `<option value="__all__">All sides</option>` +
        `<option value="White">White Repertoire</option>` +
        `<option value="Black">Black Repertoire</option>`;
      sel.value = (desired === "White" || desired === "Black") ? desired : "__all__";
      this.refreshChapterOptions();
      return;
    }
    const desired = this.state?.settings?.filter_db || sel.value || "__all__";
    const labels = [...new Set((this.state?.exercises || []).map((e) => e.db_label))].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: "base" })
    );
    sel.innerHTML = `<option value="__all__">All books</option>` +
      labels.map((l) => `<option value="${escapeHtml(l)}">${escapeHtml(l)}</option>`).join("");
    sel.value = labels.includes(desired) ? desired : "__all__";
    this.refreshChapterOptions();
  }

  // Rebuild the Chapter list (which chapters show can change) without losing the current pick
  _refreshChapterKeepingPick() {
    this.refreshChapterOptions(document.getElementById("filter-chapter").value);
  }

  // `wanted` picks the chapter (or family) to select; by default the saved one
  refreshChapterOptions(wanted = null) {
    if (this.isGamesMode()) return;
    const dbVal = document.getElementById("filter-db").value;
    const sel = document.getElementById("filter-chapter");
    const isOp = this.isOpeningMode();
    const desired = wanted ||
      (isOp ? this.state?.settings?.opening_filter_chapter : this.state?.settings?.filter_chapter) || sel.value || "__all__";
    // With "Hide retired" ticked, chapters that are all retired are left out, unless picked
    const hideRetired = document.getElementById("filter-hide-retired").checked &&
      document.getElementById("filter-status").value !== "retired";
    const listed = (item) => !hideRetired || item.state !== "retired" ||
      (desired !== "__all__" && itemInChapterFilter(item, desired));
    if (isOp) {
      this._refreshFamilyOptions(sel, dbVal, desired, listed);
      return;
    }
    // Exercises: chapters under their book, in source order
    const books = new Map();
    for (const item of this.state?.exercises || []) {
      if (dbVal !== "__all__" && item.db_label !== dbVal) continue;
      if (!listed(item)) continue;
      const label = item.db_label || "(No book)";
      if (!books.has(label)) books.set(label, new Set());
      books.get(label).add(item.event || "(No chapter)");
    }
    const values = new Set(["__all__"]);
    let html = `<option value="__all__">All chapters</option>`;
    for (const [label, chapters] of books) {
      html += `<optgroup label="${escapeHtml(label)}">`;
      for (const ch of chapters) {
        values.add(ch);
        html += `<option value="${escapeHtml(ch)}">${escapeHtml(ch)}</option>`;
      }
      html += `</optgroup>`;
    }
    sel.innerHTML = html;
    sel.value = values.has(desired) ? desired : "__all__";
  }

  // The Openings Chapter list: opening families grouped by side (White, then Black), in chapter
  // order. A family of several chapters reads "Ruy Lopez (3 chapters)"; one of a single chapter
  // shows that chapter's name without its code. One chapter picked in the grid or on the Stats
  // page is listed under its family while it's the filter, so the list can show it.
  _refreshFamilyOptions(sel, sideVal, desired, listed) {
    const sides = new Map([["White", new Map()], ["Black", new Map()]]);
    for (const item of this.state?.openings || []) {
      if (sideVal !== "__all__" && item.side !== sideVal) continue;
      if (!listed(item)) continue;
      if (!sides.has(item.side)) sides.set(item.side, new Map());
      const ch = item.event || "(No chapter)";
      const families = sides.get(item.side);
      const key = familyKey(ch);
      if (!families.has(key)) families.set(key, []);
      if (!families.get(key).includes(ch)) families.get(key).push(ch);
    }
    const values = new Set(["__all__"]);
    let html = `<option value="__all__">All chapters</option>`;
    for (const [side, families] of sides) {
      if (!families.size) continue;
      html += `<optgroup label="${escapeHtml(side)}">`;
      for (const [key, chapters] of families) {
        const value = familyFilterValue(side, key);
        values.add(value);
        const label = chapters.length > 1 ? `${key} (${chapters.length} chapters)` : chapterTitle(chapters[0]);
        html += `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`;
        if (chapters.length > 1 && chapters.includes(desired)) {
          values.add(desired);
          html += `<option value="${escapeHtml(desired)}">↳ ${escapeHtml(chapterTitle(desired))}</option>`;
        }
      }
      html += `</optgroup>`;
    }
    sel.innerHTML = html;
    // A lone chapter picked by name is its own family's entry
    let value = desired;
    if (!values.has(value) && !parseFamilyFilter(value)) {
      for (const [side, families] of sides) {
        const fam = families.get(familyKey(value));
        if (fam && fam.length === 1 && fam[0] === value) value = familyFilterValue(side, familyKey(value));
      }
    }
    sel.value = values.has(value) ? value : "__all__";
  }

  // ------------------------------------------------------------- toasts
  // `undo`: takes back what the message is about. Its button goes with the page it was made on.
  showToast(message, kind = "info", durationMs = 4000, undo = null) {
    const stack = document.getElementById("toast-stack");
    const div = document.createElement("div");
    div.className = `toast ${kind}`;
    div.textContent = message;
    div.title = "Click to dismiss";
    if (undo) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-secondary btn-xs";
      btn.textContent = "Undo";
      btn.title = "";
      btn.addEventListener("click", undo);
      div.classList.add("has-undo");
      div.append(btn);
    }
    stack.appendChild(div);
    // Errors stay longer; any toast waits while the pointer is on it and goes on a click
    const ms = kind === "bad" ? Math.max(durationMs, 8000) : durationMs;
    let timer = null;
    const dismiss = () => {
      clearTimeout(timer);
      div.style.opacity = "0";
      div.style.transition = "opacity 220ms ease";
      setTimeout(() => div.remove(), 240);
    };
    const arm = () => { timer = setTimeout(dismiss, ms); };
    div.addEventListener("mouseenter", () => clearTimeout(timer));
    div.addEventListener("mouseleave", arm);
    div.addEventListener("click", dismiss);
    arm();
  }
}
