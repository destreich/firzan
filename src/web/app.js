/**
 * SCID Drills — Frontend Application Controller
 *
 * State machine:
 * - awaiting_first: Waiting for move 1. First attempt (or Show Answer) grades spaced repetition.
 * - playing_line:   Move 1 succeeded! Opponent auto-replies along the mainline; user plays moves 2+
 *                   without affecting the move-1 SRS grade.
 * - completed:      Mainline finished or revealed. Interactive Variation & Comments Explorer unlocks!
 */

const API_TOKEN = document.querySelector('meta[name="scid-token"]')?.content || "";
const DEFAULT_MARKER_PATTERN = String.raw`\b(?:DIAGRAM|EVALUATION|EXERCISE|TEST|PUZZLE)\s+POSITION\b`;

const ICONS = {
  soundOn: `<svg class="icon" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`,
  soundOff: `<svg class="icon" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`,
  autoReply: `<svg class="icon icon-sm" viewBox="0 0 24 24"><polygon points="13 19 22 12 13 5 13 19"/><polygon points="2 19 11 12 2 5 2 19"/></svg>`,
  manualReply: `<svg class="icon icon-sm" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><line x1="10" y1="9" x2="10" y2="15"/><line x1="14" y1="9" x2="14" y2="15"/></svg>`,
  resGood: `<svg class="icon-res res-good" viewBox="0 0 16 16" aria-label="Solved"><polyline points="3.2 8.4 6.5 11.6 12.8 4.8"/></svg>`,
  resBad: `<svg class="icon-res res-bad" viewBox="0 0 16 16" aria-label="Missed"><line x1="4.2" y1="4.2" x2="11.8" y2="11.8"/><line x1="11.8" y1="4.2" x2="4.2" y2="11.8"/></svg>`,
};

const BOARD_PALETTES = {
  encroissant: ["#eaebef", "#868f98"],
  winter: ["#aabec7", "#646f82"],
  science: ["#fcf6d8", "#8ea27c"],
  classic: ["#e7decb", "#7a98a8"],
};

async function apiGet(path) {
  const res = await fetch(path, { cache: "no-store" });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function apiPost(path, body = {}) {
  const res = await fetch(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-SCID-Token": API_TOKEN,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function formatDueLive(dueTs, nowSec) {
  if (dueTs === null || dueTs === undefined) return "new";
  const delta = dueTs - nowSec;
  if (delta <= 0) return "due";
  if (delta < 3600) return `${Math.max(1, Math.round(delta / 60))} min`;
  if (delta < 86400) return `${Math.max(1, Math.round(delta / 3600))} h`;
  return `${Math.max(1, Math.round(delta / 86400))} d`;
}

function parseIssueTitle(count, samples) {
  const lines = [`${count} game${count === 1 ? "" : "s"} had moves SCID Drills couldn't read; the rest of those lines was skipped.`];
  for (const s of samples || []) {
    lines.push(`• Game ${s.game}${s.label ? ` (${s.label})` : ""}: ${s.error}`);
  }
  if (count > (samples || []).length) lines.push(`…and ${count - samples.length} more.`);
  lines.push("Fix the moves in SCID, then sync again.");
  return lines.join("\n");
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTimestamp(ts) {
  if (!ts) return "Never";
  const d = new Date(ts * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function getMainlineChild(node) {
  if (node && node.children && node.children.length > 0 && node.children[0].is_mainline) {
    return node.children[0];
  }
  return null;
}

function getSidelines(node) {
  if (!node || !node.children) return [];
  return node.children.filter((c) => !c.is_mainline);
}

function classifySideline(node) {
  const nags = node?.nags || [];
  if (nags.some((n) => n === 1 || n === 3 || n === 5)) return "good";
  if (nags.some((n) => n === 2 || n === 4 || n === 6)) return "bad";
  return "unmarked";
}

function getNodeAtPly(root, targetPly) {
  let cur = root;
  let ply = 0;
  while (cur && ply < targetPly) {
    const nxt = getMainlineChild(cur);
    if (!nxt) break;
    cur = nxt;
    ply++;
  }
  return cur;
}

function extractTrapNote(trapNode) {
  if (!trapNode) return "";
  if (trapNode.comment) return trapNode.comment;
  let cur = trapNode.children?.[0] || null;
  const seq = [];
  while (cur) {
    seq.push(`${cur.move_label || cur.san}`);
    if (cur.comment) {
      return `${seq.join(" ")}: ${cur.comment}`;
    }
    cur = cur.children?.[0] || null;
  }
  return seq.length ? `Refuted by ${seq.join(" ")}.` : "Annotated mistake in your repertoire.";
}

function indexTree(root) {
  const byNid = new Map();
  function walk(node, parent) {
    node._parent = parent;
    byNid.set(node.nid, node);
    for (const c of node.children || []) {
      walk(c, node);
    }
  }
  walk(root, null);
  return byNid;
}

class ScidDrillsApp {
  constructor() {
    this.state = null;         // payload from /api/state
    this.filtered = [];        // filtered & ordered exercise or opening rows
    this.activePage = "drills";
    this.trainerMode = "exercises"; // "exercises" | "openings"
    this.statsScope = "all";        // "all" | "exercises" | "openings"
    this.statsChSide = "all";       // "all" | "White" | "Black"
    this.statsChStartedOnly = false;
    this.statsExpandedGroups = null; // Set<string> of expanded opening family keys

    // Active drill state
    this.currentRow = null;
    this.currentDetail = null; // full payload from /api/exercise/<id> or /api/opening/<id>
    this.nodeIndex = new Map();
    this.currentNode = null;
    this.drillState = "idle";  // idle | awaiting_first | playing_line | playing_opening | completed
    this.awaitingReply = false;
    this.drillRecorded = false;
    this.drillHinted = false;
    this.openingMissed = false;
    this.openingStartPly = 0;
    this.canUndoSlip = false;
    this.freePlayStack = [];
    this.statsData = null;
    this._timers = [];
    this._drillToken = 0;
    this._randomSeed = Math.floor(Math.random() * 1e9);
    // Per-mode "Keep going" override of the daily new-item cap, keyed by local date
    this._newCapOverride = { exercises: null, openings: null };
    this._queuePanel = null; // null | "cap" | "done" | "due" while the end-of-queue panel is shown

    this.sound = new window.SoundFX();
    this.board = new window.ChessBoardWidget(document.getElementById("chess-board"), {
      onMove: (uci, san) => this.onUserMove(uci, san),
    });

    this._bindControls();
    this._initBoardResizer();
    this._dueTicker = setInterval(() => this.refreshLiveDueTimers(), 15000);
    this._init();
  }

  _initBoardResizer() {
    const grid = document.querySelector(".drill-grid");
    if (!grid) return;
    const scheduleUpdate = () => {
      if (this._resizeRaf) cancelAnimationFrame(this._resizeRaf);
      this._resizeRaf = requestAnimationFrame(() => this._updateBoardSize());
    };
    if (typeof ResizeObserver !== "undefined") {
      this._ro = new ResizeObserver(scheduleUpdate);
      this._ro.observe(grid);
    }
    window.addEventListener("resize", scheduleUpdate);
    scheduleUpdate();
  }

  _updateBoardSize() {
    const grid = document.querySelector(".drill-grid");
    if (!grid || (this.activePage !== "drills" && this.activePage !== "openings")) return;
    const rect = grid.getBoundingClientRect();
    if (rect.width <= 0) return;

    const stacked = window.innerWidth <= 900;
    const footer = document.querySelector(".board-footer");
    const footerH = footer ? Math.max(30, footer.getBoundingClientRect().height + 12) : 44;
    const outerExtra = document.documentElement.dataset.coords === "outside" ? 22 : 0;
    const framePad = 14 + outerExtra;

    let raw;
    if (stacked) {
      const maxW = rect.width - framePad;
      const maxH = Math.max(300, window.innerHeight * 0.56);
      raw = Math.max(256, Math.min(maxW, maxH, 584));
    } else {
      const availH = Math.max(264, rect.height - footerH - framePad);
      // Keep generous breathing room for the right column while letting the board dominate large screens
      const minCoachW = Math.max(350, Math.min(620, rect.width * 0.43));
      const availW = Math.max(264, rect.width - minCoachW - 22 - framePad);
      raw = Math.max(264, Math.min(availH, availW, 920));
    }

    // Snap to exact multiple of 8px so every square is crisp integer pixels
    const snapped = Math.floor(raw / 8) * 8;
    document.documentElement.style.setProperty("--board-size", `${snapped}px`);
  }

  async _init() {
    try {
      const pieces = await apiGet("/api/pieces.json");
      this.board.setPieceSvgs(pieces);

      const initial = await apiGet("/api/state");
      this.applyServerState(initial);
      for (const warning of initial.warnings || []) {
        this.showToast(warning, "bad", 15000);
      }

      if (initial.settings.auto_sync_on_startup) {
        await this.triggerSync(false, true);
      } else {
        this.rebuildQueueAndSelect();
      }
    } catch (err) {
      this.showToast(`Startup error: ${err.message}`, "bad");
    }
  }

  // ------------------------------------------------------------- DOM bindings
  _bindControls() {
    // Sidebar navigation
    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => this.showPage(btn.dataset.page));
    });

    // Theme pills
    document.querySelectorAll(".theme-pill").forEach((pill) => {
      pill.addEventListener("click", () => this.setTheme(pill.dataset.themeChoice));
    });

    // Shortcuts '?' button (shown on narrower screens)
    document.getElementById("btn-shortcuts-help")?.addEventListener("click", () => {
      this.showToast("H hint · R restart · S answer · Space next · F flip · ←/→/Scroll step · ↑/↓ sidelines · Right-click arrows · Ctrl +/−/0 zoom", "info", 6500);
    });

    // Mouse-wheel move stepping over the board (post-solve)
    const boardEl = document.getElementById("chess-board");
    let lastWheelAt = 0;
    boardEl?.addEventListener("wheel", (e) => {
      if ((this.activePage !== "drills" && this.activePage !== "openings") || this.drillState !== "completed") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (!e.deltaY) return;
      e.preventDefault();
      const nowMs = performance.now();
      if (nowMs - lastWheelAt < 55) return;
      lastWheelAt = nowMs;
      if (e.deltaY > 0) this.varStepForward();
      else this.varStepBack();
    }, { passive: false });

    // Sound toggle
    document.getElementById("btn-toggle-sound").addEventListener("click", () => this.toggleSound());

    // Sync buttons
    document.getElementById("btn-sync-side").addEventListener("click", () => this.triggerSync(false, false));
    document.getElementById("btn-sync-dbs").addEventListener("click", () => this.triggerSync(false, false));
    document.getElementById("btn-force-sync").addEventListener("click", () => this.triggerSync(true, false));
    document.getElementById("btn-open-cache").addEventListener("click", () => apiPost("/api/open-cache"));

    // Databases toolbar
    document.getElementById("btn-db-select-all").addEventListener("click", () => this.updateDatabases({ action: "select_all" }));
    document.getElementById("btn-db-select-none").addEventListener("click", () => this.updateDatabases({ action: "select_none" }));
    document.getElementById("btn-db-add-ext").addEventListener("click", () => this.addExternalDb());

    // Filters (persisted to settings per mode so restart restores your exact set/filters)
    document.getElementById("filter-db").addEventListener("change", () => {
      if (this.state) {
        const key = this.isOpeningMode() ? "opening_filter_side" : "filter_db";
        this.state.settings[key] = document.getElementById("filter-db").value;
      }
      this.refreshChapterOptions();
      this._persistFilters();
      this.rebuildQueueAndSelect();
    });
    document.getElementById("filter-chapter").addEventListener("change", () => {
      this._persistFilters();
      this.rebuildQueueAndSelect();
    });
    document.getElementById("filter-status").addEventListener("change", () => {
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
      this._persistFilters();
      this.rebuildQueueAndSelect();
    });

    // New/day cap (separate for exercises vs openings)
    const capInput = document.getElementById("input-new-cap");
    capInput.addEventListener("change", async () => {
      const val = Math.max(0, parseInt(capInput.value, 10) || 0);
      capInput.value = val;
      const key = this.isOpeningMode() ? "opening_new_per_day" : "new_per_day";
      const st = await apiPost("/api/settings", { [key]: val });
      this.applyServerState(st);
      this.renderSummary();
      if (this._queuePanel) this.rebuildQueueAndSelect(false);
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
    document.getElementById("btn-keep-going").addEventListener("click", () => this.actionKeepGoing());
    document.getElementById("btn-review-now").addEventListener("click", () => this.actionReviewNow());
    document.getElementById("btn-flip").addEventListener("click", () => this.board.flip());

    // Variation stepping & free-play / Lichess
    document.getElementById("btn-var-start").addEventListener("click", () => this.varGoStart());
    document.getElementById("btn-var-back").addEventListener("click", () => this.varStepBack());
    document.getElementById("btn-var-fwd").addEventListener("click", () => this.varStepForward());
    document.getElementById("btn-var-end").addEventListener("click", () => this.varGoEnd());
    document.getElementById("btn-var-return").addEventListener("click", () => this.exitFreePlay());
    document.getElementById("btn-open-lichess").addEventListener("click", () => this.openCurrentOnLichess());
    document.getElementById("btn-copy-fen").addEventListener("click", () => this.copyCurrentFen());
    document.getElementById("btn-copy-pgn").addEventListener("click", () => this.copyCurrentPgn());

    // Stats page controls
    document.getElementById("btn-refresh-stats")?.addEventListener("click", () => this.loadStats(true));
    document.getElementById("btn-drill-hardest")?.addEventListener("click", () => this.jumpToHardestDrills());
    document.querySelectorAll(".scope-btn[data-stats-scope]").forEach((btn) => {
      btn.addEventListener("click", () => this.setStatsScope(btn.dataset.statsScope));
    });

    // Settings modal & tabs
    document.querySelectorAll(".modal-tab[data-settings-tab]").forEach((tab) => {
      tab.addEventListener("click", () => this.setSettingsTab(tab.dataset.settingsTab));
    });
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
    document.getElementById("set-board-theme").addEventListener("change", (e) => {
      this._renderBoardSwatch(e.target.value);
    });
    document.getElementById("settings-modal").addEventListener("click", (e) => {
      if (e.target.id === "settings-modal") this.closeSettings();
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
        this.renderStats();
      });
    });
    document.getElementById("btn-ch-started")?.addEventListener("click", () => {
      this.statsChStartedOnly = !this.statsChStartedOnly;
      document.getElementById("btn-ch-started")?.classList.toggle("active", this.statsChStartedOnly);
      this.renderStats();
    });
    document.getElementById("btn-ch-expand")?.addEventListener("click", () => {
      this._toggleAllStatsGroups();
    });

    // Keyboard shortcuts
    window.addEventListener("keydown", (e) => this._onKeyDown(e));
  }

  _onKeyDown(e) {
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
      return;
    }

    if (!document.getElementById("settings-modal").classList.contains("hidden")) {
      if (e.key === "Escape") this.closeSettings();
      return;
    }
    if (this.activePage !== "drills" && this.activePage !== "openings") return;
    if (e.altKey) return;
    const tag = (e.target?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "select" || tag === "textarea") return;

    const k = e.key.toLowerCase();
    if (k === "escape") {
      this.board._cancelPromotion();
      this.hideContextMenu();
      return;
    }
    if (this.awaitingReply && (k === " " || k === "enter" || e.key === "ArrowRight")) {
      e.preventDefault();
      this.advanceOpponentReply();
      return;
    }
    const canHint = this.drillState === "awaiting_first" || this.drillState === "playing_line" || this.drillState === "playing_opening";
    if ((k === " " || k === "enter") && this._queuePanel === "due") {
      e.preventDefault();
      this.actionReviewNow();
    } else if ((k === " " || k === "enter") && this.drillState === "completed") {
      e.preventDefault();
      this.actionNext();
    } else if (k === "h" && !this.awaitingReply && canHint) {
      this.actionHint();
    } else if (k === "r" && this.currentRow) {
      this.actionRestart();
    } else if (k === "s" && this.currentRow && this.drillState !== "completed") {
      this.actionShowAnswer();
    } else if (k === "f" && this.currentRow) {
      this.board.flip();
    } else if (this.drillState === "completed") {
      if (e.key === "ArrowLeft") { e.preventDefault(); this.varStepBack(); }
      else if (e.key === "ArrowRight") { e.preventDefault(); this.varStepForward(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); this.varCycleBranch(-1); }
      else if (e.key === "ArrowDown") { e.preventDefault(); this.varCycleBranch(1); }
      else if (e.key === "Home") { e.preventDefault(); this.varGoStart(); }
      else if (e.key === "End") { e.preventDefault(); this.varGoEnd(); }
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
      ? "Starts at each line's branch point (click to play from move 1)"
      : "Playing every line from move 1 (click to start from branch point)";
  }

  async toggleOpeningStartMode() {
    const next = this._openingStartMode() === "branch" ? "start" : "branch";
    if (this.state) this.state.settings.opening_start_mode = next;
    this._updateStartModeButton();
    if (this.isOpeningMode() && this.currentDetail) {
      this.renderQueueTable();
      this.startFreshDrill();
    }
    try {
      await apiPost("/api/settings", { opening_start_mode: next });
    } catch (_) {}
  }

  _syncModeChrome() {
    const isOp = this.isOpeningMode();
    document.getElementById("drills-page-title").textContent = isOp ? "Opening Repertoire" : "Exercise Drills";
    document.getElementById("filter-db-label").textContent = isOp ? "Side" : "Book";
    document.getElementById("queue-title").textContent = isOp ? "Repertoire Lines" : "Exercise Queue";
    document.getElementById("th-book").textContent = isOp ? "Repertoire" : "Book";
    document.getElementById("th-ref").textContent = isOp ? "Line" : "#";
    const capLbl = document.getElementById("cap-control-label");
    if (capLbl) capLbl.textContent = isOp ? "New lines / day" : "New ex / day";
    const capWrap = document.getElementById("cap-control-wrap");
    if (capWrap) {
      capWrap.title = isOp
        ? "Daily cap of new opening lines (independent of exercises)"
        : "Daily cap of new exercises (independent of openings)";
    }
    const cfg = this.state?.settings || {};
    document.getElementById("input-new-cap").value = isOp
      ? (cfg.opening_new_per_day ?? 15)
      : (cfg.new_per_day ?? 15);
    this._updateStartModeButton();
    this._restoreModeFiltersFromSettings();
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
    const ov = cfg[orderKey] || "review";
    orderSel.value = [...orderSel.options].some((o) => o.value === ov) ? ov : "review";

    document.getElementById("filter-hide-retired").checked = cfg[hideKey] !== false;
    this.refreshBookOptions();
  }

  showPage(page, skipRebuild = false) {
    this.activePage = page;
    const sectionId = (page === "openings") ? "page-drills" : `page-${page}`;
    document.querySelectorAll(".page").forEach((s) => s.classList.toggle("active", s.id === sectionId));
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.page === page));

    if (page === "drills" || page === "openings") {
      const nextMode = page === "openings" ? "openings" : "exercises";
      const modeChanged = nextMode !== this.trainerMode;
      this.trainerMode = nextMode;
      if (modeChanged) {
        this._syncModeChrome();
        if (!skipRebuild) this.rebuildQueueAndSelect(false);
      } else {
        this._updateStartModeButton();
      }
      requestAnimationFrame(() => this._updateBoardSize());
    } else if (page === "databases") {
      this.renderDatabases();
    } else if (page === "stats") {
      this.loadStats(false);
    }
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
      try {
        await apiPost("/api/settings", { ui_scale: clamped });
      } catch (_) {}
    }
  }

  nudgeUiScale(delta) {
    const cur = this._uiScale ?? this.state?.settings?.ui_scale ?? 1.0;
    this.applyUiScale(cur + delta, true, true);
  }

  async setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    document.querySelectorAll(".theme-pill").forEach((p) => {
      p.classList.toggle("active", p.dataset.themeChoice === theme);
    });
    if (this.state) {
      this.state.settings.theme = theme;
      try {
        await apiPost("/api/settings", { theme });
      } catch (_) {}
    }
  }

  async toggleSound() {
    this.sound.enabled = !this.sound.enabled;
    this._updateSoundButton();
    if (this.state) {
      this.state.settings.sound_enabled = this.sound.enabled;
      try {
        await apiPost("/api/settings", { sound_enabled: this.sound.enabled });
      } catch (_) {}
    }
  }

  _updateSoundButton() {
    const btn = document.getElementById("btn-toggle-sound");
    btn.innerHTML = this.sound.enabled ? ICONS.soundOn : ICONS.soundOff;
    btn.title = this.sound.enabled ? "Board sounds: ON" : "Board sounds: OFF";
  }

  _isAutoReply() {
    return this.state?.settings?.auto_play_reply !== false;
  }

  _updateReplyModeButton() {
    const btn = document.getElementById("btn-reply-mode");
    if (!btn) return;
    const auto = this._isAutoReply();
    btn.innerHTML = auto
      ? `${ICONS.autoReply}<span>Auto</span>`
      : `${ICONS.manualReply}<span>Manual</span>`;
    btn.classList.toggle("manual", !auto);
    const delay = this.state?.settings?.opponent_delay_ms ?? 800;
    btn.title = auto
      ? `Opponent replies automatically after ${delay} ms (click to switch to Manual)`
      : "Manual mode: press Space / Enter or click Reply to play opponent's move (click to switch to Auto)";
  }

  async toggleReplyMode() {
    const nextVal = !this._isAutoReply();
    if (this.state) this.state.settings.auto_play_reply = nextVal;
    this._updateReplyModeButton();
    if (this.awaitingReply) {
      if (nextVal) {
        this.advanceOpponentReply();
      } else {
        this._clearTimers();
        this.setFeedback(
          "good",
          `✓ ${this.currentNode?.move_label || "Good"} — Manual reply mode.`,
          "Press Space / Enter / → or click Reply ▶ for opponent's move."
        );
        this._updateActionButtons();
      }
    }
    try {
      await apiPost("/api/settings", { auto_play_reply: nextVal });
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
    this.renderSummary();
    this.renderQueueTable();
    this._updateBoardFooter();
  }

  // ------------------------------------------------------------- sync & state
  setSyncBusy(busy) {
    const icon = document.getElementById("sync-icon-side");
    const label = document.getElementById("sync-label-side");
    icon.classList.toggle("spinning", busy);
    label.textContent = busy ? "Syncing…" : "Sync SCID";
    for (const id of ["btn-sync-side", "btn-sync-dbs", "btn-force-sync"]) {
      document.getElementById(id).disabled = busy;
    }
  }

  async triggerSync(force = false, startup = false) {
    this.setSyncBusy(true);
    try {
      const st = await apiPost("/api/sync", { force });
      this.applyServerState(st);
      this.rebuildQueueAndSelect();

      const sync = st.sync;
      if (sync) {
        if (sync.parse_issues && sync.parse_issues.length) {
          const detail = sync.parse_issues
            .map((p) => `${p.db}: ${p.count} game${p.count === 1 ? "" : "s"}`)
            .join(", ");
          this.showToast(`Some games had unreadable moves and were partly skipped (${detail}). See Databases for details.`, "bad", 9000);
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
          this.showToast(`Synced ${sync.db_count} databases · ${sync.exercise_count} exercises${opPart} (${note})`, "info", 3800);
        }
      }
    } catch (err) {
      this.showToast(`Sync failed: ${err.message}`, "bad", 6000);
    } finally {
      this.setSyncBusy(false);
    }
  }

  applyServerState(st) {
    this.state = st;
    const cfg = st.settings;

    // Theme, board palette, coordinates, UI scale, reply mode & sound
    const theme = cfg.theme || "slate";
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.board = cfg.board_theme || "encroissant";
    document.documentElement.dataset.coords = cfg.board_coords || "inside";
    document.querySelectorAll(".theme-pill").forEach((p) => {
      p.classList.toggle("active", p.dataset.themeChoice === theme);
    });
    this.applyUiScale(cfg.ui_scale ?? 1.0, false, false);
    this.sound.enabled = cfg.sound_enabled !== false;
    this._updateSoundButton();
    this._updateReplyModeButton();
    document.getElementById("input-new-cap").value = this.isOpeningMode()
      ? (cfg.opening_new_per_day ?? 15)
      : (cfg.new_per_day ?? 15);

    // Badges
    const dueBadge = document.getElementById("badge-due");
    if (st.summary.due > 0) {
      dueBadge.textContent = st.summary.due;
      dueBadge.classList.remove("hidden");
    } else {
      dueBadge.classList.add("hidden");
    }

    const opDue = st.opening_summary?.due || 0;
    const opBadge = document.getElementById("badge-openings-due");
    if (opBadge) {
      if (opDue > 0) {
        opBadge.textContent = opDue;
        opBadge.classList.remove("hidden");
      } else {
        opBadge.classList.add("hidden");
      }
    }

    const selCount = st.databases.filter((d) => d.selected).length;
    const dbBadge = document.getElementById("badge-dbs");
    if (st.databases.length > 0) {
      dbBadge.textContent = selCount;
      dbBadge.classList.remove("hidden");
    } else {
      dbBadge.classList.add("hidden");
    }

    this._syncModeChrome();
    this.renderDatabases();
  }

  async _persistFilters() {
    if (!this.state) return;
    const payload = this.isOpeningMode()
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

  refreshChapterOptions() {
    const dbVal = document.getElementById("filter-db").value;
    const sel = document.getElementById("filter-chapter");
    const isOp = this.isOpeningMode();
    const desired = (isOp ? this.state?.settings?.opening_filter_chapter : this.state?.settings?.filter_chapter) || sel.value || "__all__";
    const source = isOp ? (this.state?.openings || []) : (this.state?.exercises || []);
    const seen = new Set();
    const chapters = [];
    for (const item of source) {
      if (isOp) {
        if (dbVal !== "__all__" && item.side !== dbVal) continue;
      } else {
        if (dbVal !== "__all__" && item.db_label !== dbVal) continue;
      }
      const ch = item.event || "(No chapter)";
      if (!seen.has(ch)) {
        seen.add(ch);
        chapters.push(ch);
      }
    }
    sel.innerHTML = `<option value="__all__">All chapters</option>` +
      chapters.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
    sel.value = chapters.includes(desired) ? desired : "__all__";
  }

  // ------------------------------------------------------------- filtering & queue
  _computeFilteredQueue() {
    const isOp = this.isOpeningMode();
    const all = isOp ? (this.state?.openings || []) : (this.state?.exercises || []);
    const dbVal = document.getElementById("filter-db").value;
    const chVal = document.getElementById("filter-chapter").value;
    const statusVal = document.getElementById("filter-status").value;
    const orderVal = document.getElementById("filter-order").value;
    const hideRetired = document.getElementById("filter-hide-retired").checked;

    const list = all.filter((ex) => {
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
      let s = this._randomSeed;
      const rand = () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 4294967296;
      };
      for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
      }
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
    const order = document.getElementById("filter-order").value;
    const status = document.getElementById("filter-status").value;
    return order === "review" && ["all", "due_new", "due", "new", "added"].includes(status);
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
        "Press Review now (or Space / Enter) when you're ready."
      );
      document.getElementById("btn-review-now").classList.remove("hidden");
    } else if (pick.capReached) {
      document.getElementById("coach-title").textContent = "Daily new limit reached";
      const strong = pick.cap === 0
        ? `✓ New ${noun} are paused (daily limit is 0).`
        : `✓ You've started ${pick.newToday} new ${noun} today, your daily limit of ${pick.cap}.`;
      this.setFeedback(
        "good",
        strong,
        [
          `${pick.newRemaining} more new ${noun} are waiting. Keep going to study past today's limit, or come back tomorrow.`,
          nextDue,
        ].filter(Boolean).join(" ")
      );
      document.getElementById("btn-keep-going").classList.remove("hidden");
    } else {
      document.getElementById("coach-title").textContent = "All done for today";
      this.setFeedback(
        "good",
        `✓ Nothing is due right now.`,
        [nextDue, `Click any item in the queue to practise ahead.`].filter(Boolean).join(" ")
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
    const qTable = document.getElementById("queue-table");
    if (qTable) {
      qTable.classList.toggle("hide-book", isOp);
      qTable.classList.toggle("hide-book-filtered", !isOp && dbVal !== "__all__");
      qTable.classList.toggle("hide-ch-filtered", chVal !== "__all__");
      qTable.classList.toggle("hide-side-filtered", isOp && dbVal !== "__all__");
    }

    tbody.innerHTML = this.filtered.map((ex) => {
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
      const stabCls = !hasStab ? "is-dim" : (ex.mastered ? "good" : "");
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
    tbody.querySelectorAll("tr").forEach((tr) => {
      const on = tr.dataset.id === exId;
      tr.classList.toggle("active", on);
      if (on) tr.scrollIntoView({ block: "nearest" });
    });
  }

  // ------------------------------------------------------------- active drill
  _clearTimers() {
    for (const t of this._timers) clearTimeout(t);
    this._timers = [];
  }

  _schedule(ms, fn) {
    const tok = this._drillToken;
    const tid = setTimeout(() => {
      if (tok !== this._drillToken) return;
      fn();
    }, ms);
    this._timers.push(tid);
  }

  showEmptyState() {
    this._clearTimers();
    this._drillToken++;
    this._queuePanel = null;
    document.getElementById("btn-keep-going").classList.add("hidden");
    document.getElementById("btn-review-now").classList.add("hidden");
    this.currentRow = null;
    this.currentDetail = null;
    this.currentNode = null;
    this.drillState = "idle";
    this.awaitingReply = false;
    this.canUndoSlip = false;
    this.freePlayStack = [];

    this.board.show({ fen: "8/8/8/8/8/8/8/8 w - - 0 1", interactive: false });
    document.getElementById("coach-breadcrumb").textContent = "SCID Drills";
    document.getElementById("side-pill").classList.add("hidden");
    document.getElementById("pre-prompt").classList.add("hidden");
    document.getElementById("variation-card").classList.add("hidden");
    document.getElementById("move-dots").innerHTML = "";
    document.getElementById("srs-pill").textContent = "SRS: —";

    const isOp = this.isOpeningMode();
    let title = isOp ? "No opening lines available" : "No exercises available";
    let body = isOp
      ? `No repertoire .si5 files found in ${this.state?.settings?.repertoire_dir || "(unset)"}. Check Settings → SCID & Sync.`
      : "Click 'Sync SCID' in the sidebar or select databases in the Databases tab.";
    const totalLoaded = isOp ? (this.state?.openings || []).length : (this.state?.exercises || []).length;
    if (totalLoaded > 0) {
      title = isOp ? "No opening lines match these filters" : "No exercises match these filters";
      body = "Try widening the Side, Chapter, or Status filter above.";
    } else if (!isOp && (this.state?.databases || []).length === 0) {
      title = "No SCID databases found";
      body = `No .si5 files were found in ${this.state?.settings?.exercises_dir || "(unset)"}. Check Settings.`;
    }
    document.getElementById("coach-title").textContent = title;
    this.setFeedback("neutral", body);
    this._updateActionButtons();
  }

  async loadExercise(row) {
    this._clearTimers();
    const tok = ++this._drillToken;
    this._queuePanel = null;
    document.getElementById("btn-keep-going").classList.add("hidden");
    document.getElementById("btn-review-now").classList.add("hidden");
    this.currentRow = row;
    this._highlightQueueRow(row.id);
    const isOp = row.kind === "opening" || this.isOpeningMode();
    const endpoint = isOp
      ? `/api/opening/${encodeURIComponent(row.id)}`
      : `/api/exercise/${encodeURIComponent(row.id)}`;

    try {
      const detail = await apiGet(endpoint);
      if (tok !== this._drillToken) return;
      this.currentDetail = detail;
      this.nodeIndex = indexTree(detail.tree);
      this.startFreshDrill();
    } catch (err) {
      this.showToast(`Could not load item: ${err.message}`, "bad");
    }
  }

  startFreshDrill() {
    this._clearTimers();
    this._drillToken++;
    const d = this.currentDetail;
    if (!d) return;

    if (d.kind === "opening" || this.isOpeningMode()) {
      this._startFreshOpeningDrill(d);
      return;
    }

    this.currentNode = d.tree;
    this.drillState = "awaiting_first";
    this.awaitingReply = false;
    this.drillRecorded = false;
    this.drillHinted = false;
    this.openingMissed = false;
    this.openingStartPly = 0;
    this.canUndoSlip = false;
    this.freePlayStack = [];

    // Hide variations & comments until solved/revealed
    document.getElementById("variation-card").classList.add("hidden");

    // Breadcrumb + Side pill
    const crumb = document.getElementById("coach-breadcrumb");
    crumb.innerHTML = (d.is_new ? `<span class="new-chip">NEW</span>` : "") +
      `<span>${escapeHtml(d.db_label)}</span>` +
      (d.event ? `<span>/</span><span>${escapeHtml(d.event)}</span>` : "") +
      `<span>/</span><span>${escapeHtml(d.ref)}</span>`;

    const sidePill = document.getElementById("side-pill");
    sidePill.classList.remove("hidden");
    const sw = document.getElementById("side-swatch");
    sw.className = `side-swatch ${d.side === "White" ? "white" : "black"}`;
    document.getElementById("side-label").textContent = `${d.side} to move`;

    document.getElementById("coach-title").textContent = d.players
      ? `${d.players}${d.date ? ` (${d.date})` : ""}`
      : `${d.event || d.db_label} — ${d.ref}`;

    // Pre-move prompt comment (only if present; move comments stay hidden)
    const preEl = document.getElementById("pre-prompt");
    if (d.prompt) {
      preEl.textContent = d.prompt;
      preEl.classList.remove("hidden");
    } else {
      preEl.classList.add("hidden");
    }

    const mvWord = d.solver_moves === 1 ? "move" : "moves";
    this.setFeedback(
      "neutral",
      `Find the best first move for ${d.side}.`,
      `Mainline length: ${d.solver_moves} ${mvWord} · Move 1 grades spaced repetition.`
    );

    this._renderBoardForNode(this.currentNode, { interactive: true, clearDrawings: true });
    this._updateBoardFooter();
    this._updateActionButtons();
  }

  _startFreshOpeningDrill(d) {
    this.drillState = "playing_opening";
    this.awaitingReply = false;
    this.drillRecorded = false;
    this.drillHinted = false;
    this.openingMissed = false;
    this.canUndoSlip = false;
    this.freePlayStack = [];
    this._lastMoveComment = "";

    document.getElementById("variation-card").classList.add("hidden");

    const fromBranch = this._openingStartMode() !== "start";
    let startPly = fromBranch ? (d.branch_ply || 0) : (d.side === "Black" ? 1 : 0);
    const startNode = getNodeAtPly(d.tree, startPly);
    if (!startNode || !getMainlineChild(startNode)) {
      startPly = 0;
    }
    this.openingStartPly = startPly;
    this.currentNode = getNodeAtPly(d.tree, startPly) || d.tree;

    const crumb = document.getElementById("coach-breadcrumb");
    crumb.innerHTML = (d.is_new ? `<span class="new-chip">NEW</span>` : "") +
      `<span>${escapeHtml(d.db_label)}</span>` +
      `<span>/</span><span>${escapeHtml(d.ref)}</span>`;

    const sidePill = document.getElementById("side-pill");
    sidePill.classList.remove("hidden");
    const sw = document.getElementById("side-swatch");
    sw.className = `side-swatch ${d.side === "White" ? "white" : "black"}`;
    document.getElementById("side-label").textContent = `${d.side} to move`;

    document.getElementById("coach-title").textContent = d.chapter || d.db_label;

    const preEl = document.getElementById("pre-prompt");
    if (d.intro_comment) {
      preEl.textContent = d.intro_comment;
      preEl.classList.remove("hidden");
    } else {
      preEl.classList.add("hidden");
    }

    const totalMoves = fromBranch ? d.player_moves_branch : d.player_moves_full;
    const mvWord = totalMoves === 1 ? "move" : "moves";
    if (startPly > 0 && this.currentNode.uci) {
      const animateFrom = { from: this.currentNode.uci.slice(0, 2), to: this.currentNode.uci.slice(2, 4) };
      this._renderBoardForNode(this.currentNode, { interactive: true, animateFrom, clearDrawings: true });
      const oppNote = (this.currentNode.comment || "").trim();
      this.setFeedback(
        "neutral",
        `Opponent played ${this.currentNode.move_label}.`,
        `Play your repertoire response (${totalMoves} ${mvWord} · full line grades FSRS).`,
        oppNote
      );
    } else {
      this._renderBoardForNode(this.currentNode, { interactive: true, clearDrawings: true });
      this.setFeedback(
        "neutral",
        `Play your opening line for ${d.side}.`,
        `${totalMoves} ${mvWord} · Full line grades FSRS.`
      );
    }

    this._updateBoardFooter();
    this._updateActionButtons();
  }

  _badgeForNode(node) {
    const d = this.currentDetail;
    if (!d || !node || node.nid === d.tree.nid || !node.uci) return null;
    const resolved = window.resolveNagBadge(node.nags);
    if (!resolved) return null;
    return { sq: node.uci.slice(2, 4), sym: resolved.sym, color: resolved.color };
  }

  _renderBoardForNode(node, { interactive = false, arrows = [], animateFrom = null, clearDrawings = false, showBadge = true } = {}) {
    const d = this.currentDetail;
    if (!d || !node) return;
    const isRoot = node.nid === d.tree.nid;
    this.board.show({
      fen: node.fen,
      flipped: d.side === "Black",
      interactive,
      legal: interactive ? (node.legal || {}) : {},
      lastMove: isRoot ? d.last_move : node.uci,
      checkSq: node.check_sq,
      hintSq: null,
      arrows,
      nagBadge: showBadge ? this._badgeForNode(node) : null,
      animateFrom,
      clearDrawings,
    });
  }

  _updateBoardFooter() {
    const d = this.currentDetail;
    const row = this.currentRow;
    if (!d || !row) return;

    const isOp = d.kind === "opening" || this.isOpeningMode();
    let total;
    let done;
    if (isOp) {
      const fromBranch = this._openingStartMode() !== "start";
      total = fromBranch ? d.player_moves_branch : d.player_moves_full;
      const relPly = Math.max(0, (this.currentNode ? this.currentNode.ply : 0) - this.openingStartPly);
      done = Math.min(total, Math.floor((relPly + 1) / 2));
    } else {
      total = d.solver_moves;
      const ply = this.currentNode ? this.currentNode.ply : 0;
      done = Math.min(total, Math.floor((ply + 1) / 2));
    }

    const dotsEl = document.getElementById("move-dots");
    const maxDots = Math.min(total, 14);
    let html = "";
    for (let i = 0; i < maxDots; i++) {
      const cls = i < done ? "done" : (i === done && this.drillState !== "completed" ? "current" : "");
      html += `<span class="move-dot ${cls}"></span>`;
    }
    html += `<span class="move-dot-label">Move ${done}/${total}</span>`;
    dotsEl.innerHTML = html;

    const srsEl = document.getElementById("srs-pill");
    const duePart = row.due_text === "due" ? "Due now" : `Next in ${row.due_text}`;
    if (row.stability === null || row.stability === undefined) {
      srsEl.textContent = "FSRS: New";
      srsEl.title = "New card — complete to initialize FSRS stability and difficulty";
    } else if (row.status === "failed") {
      srsEl.textContent = `FSRS: Relearn · ${duePart}`;
      srsEl.title = `Stability: ${row.stability}d · Difficulty: ${row.difficulty}/10 · Lapses: ${row.lapses}`;
    } else {
      const dTxt = row.difficulty !== null && row.difficulty !== undefined ? row.difficulty.toFixed(1) : "—";
      const rPct = row.retrievability !== null && row.retrievability !== undefined
        ? `${Math.round(row.retrievability * 100)}%`
        : "—";
      srsEl.textContent = `FSRS: S ${row.stability_text} · D ${dTxt} · ${duePart}`;
      srsEl.title = `Stability: ${row.stability} days · Difficulty: ${dTxt}/10 · Recall prob: ${rPct} · Lapses: ${row.lapses}`;
    }
  }

  setFeedback(kind, strongText, subText = "", noteText = "") {
    const box = document.getElementById("feedback-box");
    box.className = `feedback-box ${kind}`;
    let text = String(strongText || "");
    let iconHtml = "";
    if (text.startsWith("✓ ")) {
      text = text.slice(2);
      iconHtml = ICONS.resGood;
    } else if (text.startsWith("✗ ")) {
      text = text.slice(2);
      iconHtml = ICONS.resBad;
    }
    box.innerHTML = `<span class="fb-strong">${iconHtml}<span>${escapeHtml(text)}</span></span>` +
      (noteText ? `<span class="fb-note">${escapeHtml(noteText)}</span>` : "") +
      (subText ? `<span class="fb-sub">${escapeHtml(subText)}</span>` : "");
  }

  _updateActionButtons() {
    const have = Boolean(this.currentDetail);
    const active = (
      this.drillState === "awaiting_first" ||
      this.drillState === "playing_line" ||
      this.drillState === "playing_opening"
    ) && !this.awaitingReply;
    const order = document.getElementById("filter-order").value;
    let more;
    if (order !== "review") more = this._neighbour(1) !== null;
    else if (this._usesDailyQueue()) more = Boolean(this.currentRow); // leads to next item or end-of-queue panel
    else more = this.filtered.length > 1;

    document.getElementById("btn-hint").disabled = !active;
    document.getElementById("btn-restart").disabled = !have;
    document.getElementById("btn-answer").disabled = !have || this.drillState === "completed";
    document.getElementById("btn-next").disabled = !more;
    document.getElementById("btn-flip").disabled = !have;

    const replyBtn = document.getElementById("btn-reply");
    const showManualReply = this.awaitingReply && !this._isAutoReply();
    replyBtn.classList.toggle("hidden", !showManualReply);
    replyBtn.disabled = !this.awaitingReply;

    const undoBtn = document.getElementById("btn-undo-slip");
    if (undoBtn) {
      const undoPhase = this.drillState === "awaiting_first" || this.drillState === "playing_opening";
      const showUndo = this.canUndoSlip && undoPhase && !this.awaitingReply;
      undoBtn.classList.toggle("hidden", !showUndo);
      undoBtn.disabled = !showUndo;
    }
  }

  _patchExerciseFromServer(item, summary, isOpening = false) {
    if (!this.state || !item) return;
    const listKey = isOpening ? "openings" : "exercises";
    if (summary) {
      if (isOpening) this.state.opening_summary = summary;
      else this.state.summary = summary;
    }
    const arr = this.state[listKey] || [];
    const idx = arr.findIndex((e) => e.id === item.id);
    if (idx >= 0) arr[idx] = item;
    const fidx = this.filtered.findIndex((e) => e.id === item.id);
    if (fidx >= 0) this.filtered[fidx] = item;
    if (this.currentRow && this.currentRow.id === item.id) {
      this.currentRow = item;
    }
    this.renderSummary();
    this.renderQueueTable();
    this._updateBoardFooter();

    if (summary) {
      const badgeId = isOpening ? "badge-openings-due" : "badge-due";
      const dueBadge = document.getElementById(badgeId);
      if (dueBadge) {
        if (summary.due > 0) {
          dueBadge.textContent = summary.due;
          dueBadge.classList.remove("hidden");
        } else {
          dueBadge.classList.add("hidden");
        }
      }
    }
  }

  async _recordOpening(solved) {
    if (this.drillRecorded || !this.currentRow) return null;
    this.drillRecorded = true;
    try {
      const res = await apiPost("/api/opening/record", {
        line_id: this.currentRow.id,
        solved,
        hinted: this.drillHinted,
      });
      this._patchExerciseFromServer(res.opening, res.summary, true);
      return res;
    } catch (err) {
      this.showToast(`Could not save opening progress: ${err.message}`, "bad");
      return null;
    }
  }

  async actionUndoSlip() {
    if (!this.canUndoSlip || !this.currentRow) return;
    const isOp = this.currentRow.kind === "opening" || this.isOpeningMode();
    try {
      const res = isOp
        ? await apiPost("/api/opening/record/undo", { line_id: this.currentRow.id })
        : await apiPost("/api/record/undo", { exercise_id: this.currentRow.id });
      this._clearTimers();
      this.drillRecorded = false;
      this.openingMissed = false;
      this.canUndoSlip = false;
      this._patchExerciseFromServer(isOp ? res.opening : res.exercise, res.summary, isOp);
      this._renderBoardForNode(this.currentNode, { interactive: true });
      this.setFeedback(
        "neutral",
        "Slip undone — FSRS state restored.",
        isOp
          ? "Continue playing your repertoire move."
          : `Find the best first move for ${this.currentDetail?.side || "the side to move"}.`
      );
      this._updateActionButtons();
      this.showToast("Mouse slip undone — prior FSRS schedule restored.", "info", 2400);
    } catch (err) {
      this.showToast(`Could not undo slip: ${err.message}`, "bad");
    }
  }

  async _recordMove1(solved) {
    if (this.drillRecorded || !this.currentRow) return null;
    this.drillRecorded = true;
    try {
      const res = await apiPost("/api/record", {
        exercise_id: this.currentRow.id,
        solved,
        hinted: this.drillHinted,
      });
      this._patchExerciseFromServer(res.exercise, res.summary);
      return res;
    } catch (err) {
      this.showToast(`Could not save progress: ${err.message}`, "bad");
      return null;
    }
  }

  _playMoveSound(san, node) {
    if (node?.check_sq || (san && (san.includes("+") || san.includes("#")))) {
      this.sound.check();
    } else if (san && san.includes("x")) {
      this.sound.capture();
    } else {
      this.sound.move();
    }
  }

  _queueOpponentReply(strongText, srsPrefix = "", noteText = "") {
    this.awaitingReply = true;
    const auto = this._isAutoReply();
    if (auto) {
      const sub = `${srsPrefix}Playing opponent's reply…`;
      this.setFeedback("good", strongText, sub, noteText);
      this._updateActionButtons();
      const delay = this.state?.settings?.opponent_delay_ms ?? 800;
      this._schedule(delay, () => this._playOpponentReply());
    } else {
      const sub = `${srsPrefix}Press Space / Enter / → or click "Reply ▶" for opponent's move.`;
      this.setFeedback("good", strongText, sub, noteText);
      this._updateActionButtons();
    }
  }

  advanceOpponentReply() {
    if (!this.awaitingReply) return;
    this._clearTimers();
    this._playOpponentReply();
  }

  async onUserMove(uci, san) {
    if (!this.currentDetail || !this.currentNode || this.awaitingReply) return;

    if (this.drillState === "completed") {
      await this._handleFreePlayMove(uci, san);
      return;
    }
    if (this.drillState === "playing_opening") {
      await this._handleOpeningMove(uci, san);
      return;
    }
    if (this.drillState !== "awaiting_first" && this.drillState !== "playing_line") return;

    const expected = getMainlineChild(this.currentNode);
    if (!expected) return;

    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const sideline = (this.currentNode.children || []).find((c) => c.uci === uci && !c.is_mainline);

    if (this.drillState === "awaiting_first") {
      if (uci === expected.uci) {
        this.canUndoSlip = false;
        const rec = await this._recordMove1(true);
        this.currentNode = expected;
        const dueTxt = rec ? rec.due_text : this.currentRow.due_text;

        if (!getMainlineChild(this.currentNode)) {
          this.sound.complete();
          this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
          this._enterCompleted(
            "good",
            `✓ ${expected.move_label} — Correct! Variation complete.`,
            `Next review in ${dueTxt}. Explore sidelines, drag free-play moves, or press Space for Next.`,
            this.currentNode
          );
        } else {
          this.sound.correct();
          this.drillState = "playing_line";
          this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
          this._updateBoardFooter();
          this._queueOpponentReply(
            `✓ ${expected.move_label} — Correct first move!`,
            `SRS updated (next review in ${dueTxt}). `
          );
        }
      } else {
        // Smart book sideline handling:
        // - Good (!, !!, !?): always free retry
        // - Bad (?, ??, ?! ): always miss (FSRS lapse)
        // - Unmarked: follows settings.unmarked_sideline_mode ("retry" default | "miss")
        const slKind = sideline ? classifySideline(sideline) : null;
        const unmarkedMode = this.state?.settings?.unmarked_sideline_mode || "retry";
        const freeRetry = Boolean(sideline) && (
          slKind === "good" || (slKind === "unmarked" && unmarkedMode === "retry")
        );

        if (freeRetry) {
          this.sound.move();
          const slLabel = `${sideline.san}${sideline.nag_text || ""}`;
          this._renderBoardForNode(this.currentNode, {
            interactive: false,
            arrows: [{ from, to, kind: slKind === "good" ? "info" : "warn" }],
          });
          if (slKind === "good") {
            this.setFeedback(
              "warn",
              `Good book alternative (${slLabel}) — try the mainline.`,
              "No SRS penalty. Find the book's primary move, or press S to view all variations."
            );
          } else {
            this.setFeedback(
              "warn",
              `Book sideline (${slLabel}) — not the mainline.`,
              "No SRS penalty. Try the book's mainline, press H for a hint, or S to show the answer."
            );
          }
          this._updateActionButtons();
          this._schedule(650, () => {
            if (this.drillState === "awaiting_first") {
              this._renderBoardForNode(this.currentNode, { interactive: true });
            }
          });
          return;
        }

        this.sound.wrong();
        const wasUnrecorded = !this.drillRecorded;
        await this._recordMove1(false);
        if (wasUnrecorded) this.canUndoSlip = true;

        this._renderBoardForNode(this.currentNode, {
          interactive: false,
          arrows: [{ from, to, kind: "wrong" }],
        });
        let headline = `✗ ${san || uci} isn't the book move.`;
        if (sideline) {
          const slLabel = `${sideline.san}${sideline.nag_text || ""}`;
          headline = slKind === "bad"
            ? `✗ ${slLabel} is an inferior book sideline.`
            : `✗ ${slLabel} is a book sideline — not the mainline.`;
        }
        const undoHint = this.canUndoSlip ? ", or click Undo slip if accidental" : "";
        this.setFeedback(
          "bad",
          headline,
          `Try again, press H for a hint, S to show the answer${undoHint}.`
        );
        this._updateActionButtons();
        this._schedule(650, () => {
          if (this.drillState === "awaiting_first") {
            this._renderBoardForNode(this.currentNode, { interactive: true });
          }
        });
      }
      return;
    }

    // playing_line (moves 2+: does NOT affect SRS grade!)
    if (uci === expected.uci) {
      this.currentNode = expected;
      if (!getMainlineChild(this.currentNode)) {
        this.sound.complete();
        this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
        this._enterCompleted(
          "good",
          `✓ ${expected.move_label} — Variation complete!`,
          "Explore sidelines, drag free-play moves on the board, or press Space for Next.",
          this.currentNode
        );
      } else {
        this._playMoveSound(expected.san, expected);
        this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
        this._updateBoardFooter();
        this._queueOpponentReply(`✓ ${expected.move_label} — Good!`);
      }
    } else {
      const slKind = sideline ? classifySideline(sideline) : null;
      this.sound.wrong();
      this._renderBoardForNode(this.currentNode, {
        interactive: false,
        arrows: [{ from, to, kind: slKind === "good" ? "info" : "wrong" }],
      });
      let headline = `✗ ${san || uci} isn't the mainline continuation.`;
      if (sideline) {
        const slLabel = `${sideline.san}${sideline.nag_text || ""}`;
        headline = slKind === "good"
          ? `Good alternative (${slLabel}) — try the book's mainline continuation.`
          : `Book sideline (${slLabel}) — try the book's mainline continuation.`;
      }
      this.setFeedback(
        "warn",
        headline,
        "Your move-1 SRS grade is unchanged. Try again, press H for a hint, or S to reveal the rest."
      );
      this._schedule(650, () => {
        if (this.drillState === "playing_line") {
          this._renderBoardForNode(this.currentNode, { interactive: true });
        }
      });
    }
  }

  async _handleOpeningMove(uci, san) {
    const expected = getMainlineChild(this.currentNode);
    if (!expected) return;

    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);

    if (uci === expected.uci) {
      this.canUndoSlip = false;
      this.currentNode = expected;
      const moveNote = (expected.comment || "").trim();
      this._lastMoveComment = moveNote ? `${expected.move_label}: ${moveNote}` : "";
      if (!getMainlineChild(this.currentNode)) {
        await this._finishOpeningLine(from, to);
      } else {
        this._playMoveSound(expected.san, expected);
        this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
        this._updateBoardFooter();
        this._queueOpponentReply(`✓ ${expected.move_label} — Good!`, "", moveNote);
      }
      return;
    }

    // Wrong move in opening line -> check if it's an annotated SCID trap!
    const trap = (this.currentNode.children || []).find((c) => c.uci === uci && !c.is_mainline);
    this.sound.wrong();
    this.openingMissed = true;
    const wasUnrecorded = !this.drillRecorded;
    if (!this.drillRecorded) {
      await this._recordOpening(false);
    }
    if (wasUnrecorded) this.canUndoSlip = true;

    this._renderBoardForNode(this.currentNode, {
      interactive: false,
      arrows: [{ from, to, kind: "wrong" }],
    });

    const undoHint = this.canUndoSlip ? ", or click Undo slip if accidental" : "";
    if (trap) {
      const trapLabel = `${trap.san}${trap.nag_text || ""}`;
      const trapNote = extractTrapNote(trap);
      this.setFeedback(
        "bad",
        `✗ Trap: ${trapLabel} — not your repertoire move.`,
        `Try again, press H for a hint, S to reveal${undoHint}.`,
        trapNote
      );
    } else {
      this.setFeedback(
        "bad",
        `✗ ${san || uci} isn't your repertoire move.`,
        `Try again, press H for a hint, S to reveal${undoHint}.`
      );
    }
    this._updateActionButtons();
    this._schedule(650, () => {
      if (this.drillState === "playing_opening") {
        this._renderBoardForNode(this.currentNode, { interactive: true });
      }
    });
  }

  async _finishOpeningLine(from = null, to = null, oppMoveLabel = null) {
    let rec = null;
    if (!this.drillRecorded) {
      rec = await this._recordOpening(!this.openingMissed);
    }
    this.sound.complete();
    const anim = from && to ? { from, to } : null;
    this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: anim });
    const dueTxt = rec ? rec.due_text : (this.currentRow?.due_text || "—");
    const plan = this.currentDetail?.leaf_comment || "";
    const head = oppMoveLabel
      ? `✓ Opponent played ${oppMoveLabel} — Line complete!`
      : `✓ ${this.currentNode?.move_label || "Line"} — Line complete!`;
    const sub = plan
      ? `Next review in ${dueTxt}. Explore traps & variations below, or press Space for Next.`
      : `Next review in ${dueTxt}. Explore traps & variations below, or press Space for Next.`;
    this._enterCompleted(this.openingMissed ? "warn" : "good", head, sub, this.currentNode, plan);
  }

  async _playOpponentReply() {
    this.awaitingReply = false;
    const isOp = this.drillState === "playing_opening";
    if ((this.drillState !== "playing_line" && !isOp) || !this.currentNode) return;
    const opp = getMainlineChild(this.currentNode);
    if (!opp) {
      if (isOp) {
        await this._finishOpeningLine();
      } else {
        this._enterCompleted(
          "good",
          "✓ Variation complete!",
          "Explore sidelines & book comments below, or press Space for Next.",
          this.currentNode
        );
      }
      return;
    }
    const from = opp.uci.slice(0, 2);
    const to = opp.uci.slice(2, 4);
    this.currentNode = opp;
    this._playMoveSound(opp.san, opp);

    if (!getMainlineChild(this.currentNode)) {
      if (isOp) {
        await this._finishOpeningLine(from, to, opp.move_label);
      } else {
        this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
        this._enterCompleted(
          "good",
          `Opponent played ${opp.move_label} — Variation complete!`,
          "Explore sidelines & book comments below, or press Space for Next.",
          this.currentNode
        );
      }
      return;
    }

    this._renderBoardForNode(this.currentNode, { interactive: true, animateFrom: { from, to } });
    this._updateBoardFooter();
    if (isOp) {
      const fromBranch = this._openingStartMode() !== "start";
      const total = fromBranch ? this.currentDetail.player_moves_branch : this.currentDetail.player_moves_full;
      const relPly = Math.max(0, this.currentNode.ply - this.openingStartPly);
      const nextNum = Math.floor(relPly / 2) + 1;
      const oppNote = (opp.comment || "").trim();
      const contextNote = oppNote || this._lastMoveComment || "";
      this._lastMoveComment = "";
      this.setFeedback(
        "neutral",
        `Opponent played ${opp.move_label}.`,
        `Find your next repertoire move (${nextNum} of ${total}).`,
        contextNote
      );
    } else {
      const nextNum = Math.floor(this.currentNode.ply / 2) + 1;
      this.setFeedback(
        "neutral",
        `Opponent played ${opp.move_label}.`,
        `Find your next move (${nextNum} of ${this.currentDetail.solver_moves}).`
      );
    }
    this._updateActionButtons();
  }

  _enterCompleted(kind, strongText, subText, selectNode, noteText = "") {
    this._clearTimers();
    this.awaitingReply = false;
    this.canUndoSlip = false;
    this.freePlayStack = [];
    this.drillState = "completed";
    this.setFeedback(kind, strongText, subText, noteText);
    this.renderVariationTree();
    document.getElementById("variation-card").classList.remove("hidden");
    this.selectVariationNode(selectNode || this.currentDetail.tree, false);
    this._updateBoardFooter();
    this._updateActionButtons();
  }

  // ------------------------------------------------------------- actions
  actionHint() {
    if (this.drillState !== "awaiting_first" && this.drillState !== "playing_line" && this.drillState !== "playing_opening") return;
    const expected = getMainlineChild(this.currentNode);
    if (!expected) return;
    if (this.drillState === "awaiting_first" || this.drillState === "playing_opening") this.drillHinted = true;
    const fromSq = expected.uci.slice(0, 2);
    this._clearTimers();
    this._renderBoardForNode(this.currentNode, { interactive: true });
    this.board.setHint(fromSq);
    let sub;
    if (this.drillState === "playing_opening") {
      sub = (this.drillRecorded || this.openingMissed)
        ? "Line already graded as FSRS Again — finish playing through to practice."
        : "Hint used — finishing cleanly grades this line as FSRS Hard.";
    } else if (this.drillState === "awaiting_first") {
      sub = this.drillRecorded
        ? "Exercise already graded as FSRS Again — play through to practice."
        : "Hint on move 1 grades as FSRS Hard.";
    } else {
      sub = "Continue playing through the variation (hints on moves 2+ do not affect FSRS).";
    }
    this.setFeedback("neutral", `Hint: move the piece on ${fromSq}.`, sub);
  }

  actionRestart() {
    if (this.currentDetail) this.startFreshDrill();
  }

  async actionShowAnswer() {
    if (!this.currentDetail || this.drillState === "completed") return;
    this.canUndoSlip = false;
    const isOp = this.currentDetail.kind === "opening" || this.isOpeningMode();
    let note = "";
    if (!this.drillRecorded) {
      if (isOp) await this._recordOpening(false);
      else await this._recordMove1(false);
      const mins = this.state?.settings?.fsrs_relearn_minutes ?? 10;
      note = `Marked for relearning (${mins} min). `;
    }
    const anchor = this.currentNode || this.currentDetail.tree;
    const plan = isOp && this.currentDetail.leaf_comment ? `${this.currentDetail.leaf_comment} · ` : "";
    this._enterCompleted(
      "neutral",
      isOp ? "Repertoire line revealed." : "Book solution revealed.",
      `${note}${plan}Click any move below, use ← / →, or drag moves on the board to explore.`,
      anchor
    );
  }

  _neighbour(step) {
    if (!this.currentRow) return null;
    const idx = this.filtered.findIndex((e) => e.id === this.currentRow.id);
    if (idx < 0) return null;
    const nxt = idx + step;
    return nxt >= 0 && nxt < this.filtered.length ? this.filtered[nxt] : null;
  }

  actionNext() {
    if (!this.currentRow) return;
    const order = document.getElementById("filter-order").value;
    let nxt = null;
    if (order === "review") {
      const curId = this.currentRow.id;
      this.filtered = this._computeFilteredQueue();
      this.renderQueueTable();
      if (this._usesDailyQueue()) {
        this._loadPickOrPanel(this._pickReviewItem(curId));
        return;
      }
      nxt = this.filtered.find((e) => e.id !== curId) || null;
    } else {
      nxt = this._neighbour(1);
    }
    if (nxt) this.loadExercise(nxt);
  }

  // ------------------------------------------------------------- variation explorer
  renderVariationTree() {
    const container = document.getElementById("var-tree");
    const root = this.currentDetail?.tree;
    if (!root) {
      container.innerHTML = "";
      return;
    }

    const renderMoveSpan = (node, forceNum, isMain) => {
      const parent = node._parent;
      let numHtml = "";
      if (parent.turn === "w") numHtml = `<span class="mv-num">${parent.fullmove}.</span>`;
      else if (forceNum) numHtml = `<span class="mv-num">${parent.fullmove}…</span>`;
      const nag = node.nag_text ? ` ${node.nag_text}` : "";
      const badge = window.resolveNagBadge(node.nags);
      const qCls = (badge && badge.isQuality) ? ` ${badge.cls}` : "";
      let html = `<span class="mv-btn ${isMain ? "main" : "side"}${qCls}" data-nid="${node.nid}">${numHtml}${escapeHtml(node.san + nag)}</span>`;
      if (node.comment) {
        html += `<span class="mv-comment">${escapeHtml(node.comment)}</span>`;
      }
      return html;
    };

    const renderSeq = (startNode, isMain, depth) => {
      let html = "";
      let cur = startNode;
      let first = true;
      while (cur) {
        const primary = isMain ? getMainlineChild(cur) : (cur.children?.[0] || null);
        const alts = isMain ? getSidelines(cur) : (cur.children?.slice(1) || []);

        if (!primary) {
          if (alts.length) {
            for (const alt of alts) {
              const cls = isMain && depth === 0 ? "sideline-block" : "sideline-inline";
              html += `<span class="${cls}">( ${renderMoveSpan(alt, true, false)}${renderSeq(alt, false, depth + 1)} )</span>`;
            }
          }
          break;
        }

        html += renderMoveSpan(primary, first, isMain);
        first = false;

        if (alts.length) {
          for (const alt of alts) {
            const cls = isMain && depth === 0 ? "sideline-block" : "sideline-inline";
            html += `<span class="${cls}">( ${renderMoveSpan(alt, true, false)}${renderSeq(alt, false, depth + 1)} )</span>`;
          }
          first = true;
        }
        cur = primary;
      }
      return html;
    };

    container.innerHTML = renderSeq(root, true, 0);
    container.querySelectorAll(".mv-btn").forEach((el) => {
      el.addEventListener("click", () => {
        const nid = parseInt(el.dataset.nid, 10);
        const node = this.nodeIndex.get(nid);
        if (node) this.selectVariationNode(node, true);
      });
    });
  }

  _activePosition() {
    if (this.freePlayStack.length > 0) {
      return this.freePlayStack[this.freePlayStack.length - 1];
    }
    return this.currentNode;
  }

  _updateFreePlayIndicator() {
    const posLbl = document.getElementById("var-pos-label");
    const retBtn = document.getElementById("btn-var-return");
    if (this.freePlayStack.length > 0) {
      const top = this.freePlayStack[this.freePlayStack.length - 1];
      const suffix = top.is_checkmate ? " · Checkmate" : top.is_stalemate ? " · Stalemate" : "";
      posLbl.textContent = `Free play: ${top.move_label}${suffix}`;
      posLbl.classList.add("free-play");
      retBtn?.classList.remove("hidden");
    } else {
      posLbl.classList.remove("free-play");
      retBtn?.classList.add("hidden");
      if (!this.currentNode || !this.currentDetail || this.currentNode.nid === this.currentDetail.tree.nid) {
        posLbl.textContent = "Start position";
      } else {
        posLbl.textContent = `${this.currentNode.move_label}${this.currentNode.is_mainline ? "" : " (sideline)"}`;
      }
    }
  }

  async _handleFreePlayMove(uci, _san) {
    const active = this._activePosition();
    if (!active || !this.currentDetail) return;

    // If on a book node and the user plays an existing book child (mainline or sideline), jump into the book tree!
    if (this.freePlayStack.length === 0 && this.currentNode) {
      const bookMatch = (this.currentNode.children || []).find((c) => c.uci === uci);
      if (bookMatch) {
        this.selectVariationNode(bookMatch, true);
        return;
      }
    }

    try {
      const step = await apiPost("/api/board/step", { fen: active.fen, uci });
      this.freePlayStack.push(step);
      this._playMoveSound(step.san, step);
      this.board.show({
        fen: step.fen,
        flipped: null,
        interactive: Object.keys(step.legal || {}).length > 0,
        legal: step.legal || {},
        lastMove: step.uci,
        checkSq: step.check_sq,
        hintSq: null,
        arrows: [],
        nagBadge: null,
        animateFrom: { from: uci.slice(0, 2), to: uci.slice(2, 4) },
        clearDrawings: false,
      });
      this._updateFreePlayIndicator();
    } catch (err) {
      this.showToast(`Free-play move error: ${err.message}`, "bad");
    }
  }

  exitFreePlay() {
    if (!this.currentNode) return;
    this.freePlayStack = [];
    this.selectVariationNode(this.currentNode, false);
  }

  selectVariationNode(node, playSound = false) {
    if (!node || !this.currentDetail) return;
    const prev = this.freePlayStack.length === 0 ? this.currentNode : null;
    this.freePlayStack = [];
    this.currentNode = node;

    const treeEl = document.getElementById("var-tree");
    treeEl.querySelectorAll(".mv-btn.active").forEach((el) => el.classList.remove("active"));
    const activeEl = treeEl.querySelector(`.mv-btn[data-nid="${node.nid}"]`);
    if (activeEl) {
      activeEl.classList.add("active");
      activeEl.scrollIntoView({ block: "nearest" });
    }

    this._updateFreePlayIndicator();

    const animateFrom = (prev && node._parent === prev && node.uci)
      ? { from: node.uci.slice(0, 2), to: node.uci.slice(2, 4) }
      : null;

    if (playSound && node.uci) this._playMoveSound(node.san, node);
    this._renderBoardForNode(node, { interactive: true, arrows: [], animateFrom });
  }

  varGoStart() {
    if (this.currentDetail) this.selectVariationNode(this.currentDetail.tree, false);
  }
  varStepBack() {
    if (this.freePlayStack.length > 0) {
      this.freePlayStack.pop();
      if (this.freePlayStack.length === 0) {
        this.selectVariationNode(this.currentNode, false);
      } else {
        const top = this.freePlayStack[this.freePlayStack.length - 1];
        this.board.show({
          fen: top.fen,
          flipped: null,
          interactive: Object.keys(top.legal || {}).length > 0,
          legal: top.legal || {},
          lastMove: top.uci,
          checkSq: top.check_sq,
          hintSq: null,
          arrows: [],
          nagBadge: null,
          clearDrawings: false,
        });
        this._updateFreePlayIndicator();
      }
      return;
    }
    if (this.currentNode?._parent) this.selectVariationNode(this.currentNode._parent, false);
  }
  varStepForward() {
    if (this.freePlayStack.length > 0) return;
    if (!this.currentNode) return;
    const nxt = getMainlineChild(this.currentNode) || (this.currentNode.children?.[0] || null);
    if (nxt) this.selectVariationNode(nxt, true);
  }
  varGoEnd() {
    if (!this.currentNode) return;
    this.freePlayStack = [];
    let cur = this.currentNode;
    while (true) {
      const nxt = getMainlineChild(cur) || (cur.children?.[0] || null);
      if (!nxt) break;
      cur = nxt;
    }
    this.selectVariationNode(cur, false);
  }
  varCycleBranch(delta) {
    if (this.freePlayStack.length > 0 || !this.currentNode) return;
    const node = this.currentNode;
    // 1. If current node has siblings under its immediate parent, switch among them
    if (node._parent && (node._parent.children?.length || 0) > 1) {
      const sibs = node._parent.children;
      const idx = sibs.indexOf(node);
      const nxtIdx = idx + delta;
      if (nxtIdx >= 0 && nxtIdx < sibs.length) {
        this.selectVariationNode(sibs[nxtIdx], true);
        return;
      }
    }
    // 2. If current node itself is a branch point (e.g. root or move before sidelines), enter mainline (up) or first sideline (down)
    if ((node.children?.length || 0) > 1) {
      const target = delta > 0 ? node.children[1] : node.children[0];
      if (target) {
        this.selectVariationNode(target, true);
        return;
      }
    }
    // 3. Otherwise walk up to the nearest ancestor that has a sibling in `delta` direction
    let cur = node._parent;
    while (cur && cur._parent) {
      const sibs = cur._parent.children || [];
      if (sibs.length > 1) {
        const idx = sibs.indexOf(cur);
        const nxtIdx = idx + delta;
        if (nxtIdx >= 0 && nxtIdx < sibs.length) {
          this.selectVariationNode(sibs[nxtIdx], true);
          return;
        }
      }
      cur = cur._parent;
    }
  }

  async copyCurrentFen() {
    const pos = this._activePosition();
    if (!pos) return;
    await navigator.clipboard.writeText(pos.fen);
    this.showToast("Copied position FEN to clipboard.", "info", 2200);
  }

  async copyCurrentPgn() {
    if (!this.currentDetail) return;
    await navigator.clipboard.writeText(this.currentDetail.pgn);
    this.showToast("Copied exercise PGN to clipboard.", "info", 2200);
  }

  _isStandardStartFen(fen) {
    const parts = String(fen || "").trim().split(/\s+/);
    return (
      parts.slice(0, 4).join(" ") === "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -" &&
      (parts.length < 6 || parts[5] === "1")
    );
  }

  _formatPgnMove(parentTurn, parentFullmove, san, forceNum) {
    if (parentTurn === "w") return `${parentFullmove}. ${san}`;
    if (forceNum) return `${parentFullmove}... ${san}`;
    return san;
  }

  _formatFreePlayPgn(baseNode, stack, forceFirstNum = true) {
    const tokens = [];
    let turn = baseNode.turn;
    let fullmove = baseNode.fullmove;
    for (let i = 0; i < stack.length; i++) {
      const step = stack[i];
      tokens.push(this._formatPgnMove(turn, fullmove, step.san, forceFirstNum && i === 0));
      turn = step.turn;
      fullmove = step.fullmove;
    }
    return tokens.join(" ");
  }

  _serializeTreeToPgn(root, activeNode = null, freePlayStack = [], mainlineOnly = false) {
    if (!root) return "";
    const activeNid = activeNode ? activeNode.nid : null;
    const fp = Array.isArray(freePlayStack) ? freePlayStack : [];

    const serializeSeq = (startNode, isMain) => {
      const tokens = [];
      let cur = startNode;
      let first = true;
      while (cur) {
        const children = cur.children || [];
        let primary = isMain ? getMainlineChild(cur) : (children[0] || null);
        let alts = isMain ? getSidelines(cur) : children.slice(1);
        if (!primary && alts.length > 0) {
          primary = alts[0];
          alts = alts.slice(1);
        }
        if (mainlineOnly) alts = [];

        if (!primary) {
          if (cur.nid === activeNid && fp.length > 0) {
            tokens.push(this._formatFreePlayPgn(cur, fp, first));
          }
          break;
        }

        tokens.push(this._formatPgnMove(cur.turn, cur.fullmove, primary.san, first));
        first = false;

        let emittedVar = false;
        for (const alt of alts) {
          const altHead = this._formatPgnMove(cur.turn, cur.fullmove, alt.san, true);
          const altTail = serializeSeq(alt, false);
          tokens.push(`(${altTail ? `${altHead} ${altTail}` : altHead})`);
          emittedVar = true;
        }

        if (cur.nid === activeNid && fp.length > 0) {
          tokens.push(`(${this._formatFreePlayPgn(cur, fp, true)})`);
          emittedVar = true;
        }

        if (emittedVar) first = true;
        cur = primary;
      }
      return tokens.join(" ");
    };

    const moves = serializeSeq(root, true).trim();
    if (!moves) return "";
    if (this._isStandardStartFen(root.fen)) {
      return moves;
    }
    return `[SetUp "1"]\n[FEN "${root.fen.trim()}"]\n\n${moves}`;
  }

  _serializeActiveLineToPgn(root, activeNode = null, freePlayStack = []) {
    if (!root) return "";
    const fp = Array.isArray(freePlayStack) ? freePlayStack : [];
    const path = [];
    if (activeNode && activeNode.nid !== root.nid) {
      let cur = activeNode;
      while (cur && cur._parent) {
        path.push(cur);
        cur = cur._parent;
      }
      path.reverse();
    }
    let tail = path.length > 0 ? path[path.length - 1] : root;
    if (fp.length === 0) {
      while (true) {
        const nxt = getMainlineChild(tail) || (tail.children?.[0] || null);
        if (!nxt) break;
        path.push(nxt);
        tail = nxt;
      }
    }

    const tokens = [];
    let parent = root;
    for (let i = 0; i < path.length; i++) {
      const node = path[i];
      tokens.push(this._formatPgnMove(parent.turn, parent.fullmove, node.san, i === 0));
      parent = node;
    }
    if (fp.length > 0) {
      tokens.push(this._formatFreePlayPgn(parent, fp, tokens.length === 0));
    }
    const moves = tokens.join(" ").trim();
    if (!moves) return "";
    if (this._isStandardStartFen(root.fen)) return moves;
    return `[SetUp "1"]\n[FEN "${root.fen.trim()}"]\n\n${moves}`;
  }

  _isNodeOnMainline(root, node) {
    if (!root || !node) return false;
    if (node.nid === root.nid) return true;
    let cur = node;
    while (cur && cur.nid !== root.nid) {
      if (!cur.is_mainline) return false;
      cur = cur._parent;
    }
    return cur?.nid === root.nid;
  }

  _buildLichessUrlForDetail(detail, activeNode = null, freePlayStack = []) {
    const root = detail?.tree;
    const side = detail?.side || "White";
    const colorQ = side === "Black" ? "?color=black" : "";
    const fp = Array.isArray(freePlayStack) ? freePlayStack : [];

    if (root && ((root.children && root.children.length > 0) || fp.length > 0)) {
      const buildPgnUrl = (pgnText, hash = "") => {
        const encodedPgn = encodeURIComponent(pgnText).replace(/%20/g, "_");
        return `https://lichess.org/analysis/pgn/${encodedPgn}${colorQ}${hash}`;
      };

      const basePly = ((root.fullmove || 1) - 1) * 2 + (root.turn === "b" ? 1 : 0);
      let hash = "";
      if (activeNode && this._isNodeOnMainline(root, activeNode)) {
        const isLeaf = !activeNode.children || activeNode.children.length === 0;
        if (fp.length === 0 && activeNode.ply > 0) {
          hash = `#${basePly + activeNode.ply}`;
        } else if (fp.length > 0 && isLeaf) {
          hash = `#${basePly + activeNode.ply + fp.length}`;
        }
      }

      const fullPgn = this._serializeTreeToPgn(root, activeNode, fp, false);
      if (fullPgn) {
        const fullUrl = buildPgnUrl(fullPgn, hash);
        // Keep well below Windows ShellExecute ~2048-char URL limit
        if (fullUrl.length <= 1900) return fullUrl;
      }

      const linePgn = this._serializeActiveLineToPgn(root, activeNode, fp);
      if (linePgn) {
        const lineHash = activeNode && (activeNode.ply > 0 || fp.length > 0)
          ? `#${basePly + activeNode.ply + fp.length}`
          : "";
        const lineUrl = buildPgnUrl(linePgn, lineHash);
        if (lineUrl.length <= 1900) return lineUrl;
      }
    }

    // Fallback for zero-move positions or exceptionally long lines
    const fen = (fp.length > 0 ? fp[fp.length - 1].fen : null) || activeNode?.fen || root?.fen || detail?.fen;
    if (!fen) return null;
    const encoded = encodeURIComponent(fen.trim()).replace(/%20/g, "_").replace(/%2F/gi, "/");
    return `https://lichess.org/analysis/${encoded}${colorQ}`;
  }

  async openLichessForDetail(detail, activeNode = null, freePlayStack = []) {
    const url = this._buildLichessUrlForDetail(detail, activeNode, freePlayStack);
    if (!url) return;
    try {
      await apiPost("/api/open-url", { url });
    } catch (err) {
      this.showToast(`Could not open Lichess: ${err.message}`, "bad");
    }
  }

  async openCurrentOnLichess(fenOverride = null, sideOverride = null) {
    if (!fenOverride && this.currentDetail?.tree) {
      await this.openLichessForDetail(this.currentDetail, this.currentNode, this.freePlayStack);
      return;
    }
    const fen = fenOverride || this._activePosition()?.fen;
    if (!fen) return;
    const side = sideOverride || this.currentDetail?.side || "White";
    const encoded = encodeURIComponent(fen.trim()).replace(/%20/g, "_").replace(/%2F/gi, "/");
    const colorQ = side === "Black" ? "?color=black" : "";
    const url = `https://lichess.org/analysis/${encoded}${colorQ}`;
    try {
      await apiPost("/api/open-url", { url });
    } catch (err) {
      this.showToast(`Could not open Lichess: ${err.message}`, "bad");
    }
  }

  // ------------------------------------------------------------- context menu
  openContextMenu(x, y, ex) {
    const menu = document.getElementById("context-menu");
    const isRetired = ex.state === "retired";
    const isOp = ex.kind === "opening" || this.isOpeningMode();
    const noun = isOp ? "line" : "exercise";
    menu.innerHTML = `
      <button class="ctx-item" data-act="${isRetired ? "unretire" : "retire"}">${isRetired ? `Unretire ${noun}` : `Retire ${noun}`}</button>
      <button class="ctx-item" data-act="reset">Reset SRS progress</button>
      <div class="ctx-sep"></div>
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
            const ep = isOp ? `/api/opening/${encodeURIComponent(ex.id)}` : `/api/exercise/${encodeURIComponent(ex.id)}`;
            const det = await apiGet(ep);
            await this.openLichessForDetail(det);
          }
        } else if (act === "copy_fen") {
          await navigator.clipboard.writeText(ex.fen);
          this.showToast("Copied starting FEN.", "info", 2000);
        } else if (act === "copy_pgn") {
          const ep = isOp ? `/api/opening/${encodeURIComponent(ex.id)}` : `/api/exercise/${encodeURIComponent(ex.id)}`;
          const det = await apiGet(ep);
          await navigator.clipboard.writeText(det.pgn);
          this.showToast("Copied PGN.", "info", 2000);
        } else {
          const st = isOp
            ? await apiPost("/api/opening/action", { line_id: ex.id, action: act })
            : await apiPost("/api/exercise/action", { exercise_id: ex.id, action: act });
          this.applyServerState(st);
          this.rebuildQueueAndSelect();
        }
      });
    });
  }

  hideContextMenu() {
    document.getElementById("context-menu").classList.add("hidden");
  }

  // ------------------------------------------------------------- stats page
  setStatsScope(scope) {
    if (!["all", "exercises", "openings"].includes(scope)) return;
    this.statsScope = scope;
    document.querySelectorAll(".scope-btn[data-stats-scope]").forEach((b) => {
      b.classList.toggle("active", b.dataset.statsScope === scope);
    });
    this.loadStats(false);
  }

  async loadStats(notify = false) {
    try {
      const data = await apiGet(`/api/stats?scope=${encodeURIComponent(this.statsScope)}`);
      this.statsData = data;
      this.renderStats();
      if (notify) this.showToast("Stats refreshed.", "info", 1600);
    } catch (err) {
      this.showToast(`Could not load stats: ${err.message}`, "bad");
    }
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

  renderStats() {
    const st = this.statsData;
    if (!st) return;
    const scope = st.scope || this.statsScope || "all";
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
    const retCls = !hasRet ? "is-dim" : (retVal >= targetRet - 2 ? "good" : (retVal < targetRet - 10 ? "warn" : ""));
    const pass7d = act.recent_7d_pass_rate;
    const accLife = st.overall_accuracy;
    const retSub = pass7d !== null && pass7d !== undefined
      ? `target ${targetRet}% · 7d pass ${Math.round(pass7d)}%`
      : (accLife !== null && accLife !== undefined
        ? `target ${targetRet}% · ${Math.round(accLife)}% pass`
        : `target ${targetRet}% · no reviews yet`);
    const retTip = hasRet
      ? `Estimated FSRS recall across studied items right now · Lifetime pass rate: ${accLife != null ? Math.round(accLife) + "%" : "—"} (${st.total_passed || 0}/${st.total_attempts || 0})`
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

    // 5. Momentum (Streak + Today + 7d Avg Pace)
    const momTip = `${act.studied_today ? "Reviewed today — streak active" : "Complete a drill today to extend your streak"} · Best streak: ${bestStreak}d · ${activeDays} active day${activeDays === 1 ? "" : "s"}`;

    document.getElementById("stats-kpi-grid").innerHTML = `
      <div class="kpi-card" title="${escapeHtml(retTip)}">
        <div class="kpi-label">Est. Recall</div>
        <div class="kpi-value ${retCls}">${retTxt}</div>
        <div class="kpi-sub">${escapeHtml(retSub)}</div>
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
      <div class="kpi-card" title="${dueCnt} due now · ${next7d} scheduled in the next 7 days · ${st.total_lapses || 0} total lapses">
        <div class="kpi-label">Workload</div>
        <div class="kpi-value ${dueCnt > 0 ? "warn" : "is-dim"}">${dueCnt} <span class="kpi-unit">due</span></div>
        <div class="kpi-sub">${next7d} next 7d · ${leechHtml}</div>
      </div>
      <div class="kpi-card" title="${escapeHtml(momTip)}">
        <div class="kpi-label">Momentum</div>
        <div class="kpi-value ${curStreak > 0 ? "good" : "is-dim"}">${curStreak}d</div>
        <div class="kpi-sub">${todayCnt} today · 7d avg ${avg7dTxt}</div>
      </div>
    `;

    // Study Activity Calendar (Anki-style discrete calendar month blocks)
    const actMeta = document.getElementById("stats-activity-meta");
    if (actMeta) {
      actMeta.textContent = `${activeDays} active day${activeDays === 1 ? "" : "s"} · best ${bestStreak}d`;
    }
    const actFoot = document.getElementById("stats-activity-foot-meta");
    if (actFoot) {
      const todaySplit = (scope === "all" && (act.today_ex || act.today_op))
        ? ` (${act.today_ex || 0} ex · ${act.today_op || 0} op)`
        : "";
      actFoot.textContent = `${todayCnt} today${todaySplit}`;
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
              const split = (scope === "all" && day.count > 0)
                ? ` (${day.ex_count || 0} ex, ${day.op_count || 0} op)`
                : "";
              title = `${day.date}: ${day.count} review${day.count === 1 ? "" : "s"}${split}`;
            }
            const cls = [
              "hm-cell",
              `lv-${day.level || 0}`,
              day.today ? "today" : "",
              day.future ? "future" : "",
            ].filter(Boolean).join(" ");
            html += `<span class="${cls}" title="${escapeHtml(title)}"></span>`;
          }
        }
        html += `</div></div>`;
      }
      html += `</div>`;
      hmEl.innerHTML = html;
    }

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
          <div class="forecast-seg ${d.day_offset === 0 ? "today" : "ex"}" style="height:${exFrac}%"></div>
        </div>`;
      } else {
        const cls = d.day_offset === 0
          ? "today"
          : (scope === "openings" || (scope === "all" && d.op_count > 0 && !d.ex_count))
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
        const hPct = b.val > 0 ? Math.max(12, Math.round((b.val / dMax) * 100)) : 0;
        const barEl = b.val > 0
          ? `<div class="diff-bar ${b.key}" style="height:${hPct}%"></div>`
          : `<div class="diff-bar empty"></div>`;
        return `<div class="diff-col ${b.clickable && b.val > 0 ? "clickable" : ""}" ${b.clickable && b.val > 0 ? 'data-jump-hardest="1"' : ""} title="${b.label} (${b.range}): ${b.val}">
          <span class="diff-val ${b.val > 0 ? b.key : "is-dim"}">${b.val > 0 ? b.val : "·"}</span>
          <div class="diff-bar-wrap">${barEl}</div>
          <span class="diff-lbl">${b.label}</span>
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
        const accCls = !hasAccB ? "is-dim" : (b.accuracy >= 80 ? "good" : (b.accuracy < 50 ? "warn" : ""));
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
          <td class="num ${b.mastered > 0 ? "good" : "is-dim"}">${b.mastered > 0 ? b.mastered : "·"}</td>
          <td class="num ${b.due > 0 ? "warn" : "is-dim"}">${b.due > 0 ? b.due : "·"}</td>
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
        const isOp = item.kind === "opening";
        const sub = [item.event, item.ref].filter(Boolean).join(" · ");
        const dot = scope === "all"
          ? `<span class="kind-dot ${isOp ? "op" : "ex"}" title="${isOp ? "Opening" : "Exercise"}"></span>`
          : "";
        const sideChar = (item.side || (/black/i.test(item.db_label) ? "Black" : "White"))[0];
        const posHtml = isOp
          ? `${dot}<span class="hard-side">${sideChar}</span><span class="src-name">${escapeHtml(item.event || item.db_label)}</span>${item.ref ? ` <span class="stats-row-sub">· ${escapeHtml(item.ref)}</span>` : ""}`
          : `${dot}<span class="src-name">${escapeHtml(item.db_label)}</span> <span class="stats-row-sub">${escapeHtml(sub)}</span>`;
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
          <td class="num ${dueSoon ? "warn" : (dueTxt === "·" ? "is-dim" : "")}">${escapeHtml(dueTxt)}</td>
        </tr>`;
      }).join("");
      hardBody.querySelectorAll("[data-hard-idx]").forEach((tr) => {
        tr.addEventListener("click", () => {
          const item = hardest[parseInt(tr.dataset.hardIdx, 10)];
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
        });
      });
    }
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
    const htmlParts = [];

    for (const g of groups) {
      const open = this.statsChStartedOnly || this.statsExpandedGroups.has(g.key);
      const hasAccG = g.attempts > 0;
      const accNum = hasAccG ? Math.round((100 * g.passed) / g.attempts) : null;
      const acc = hasAccG ? `${accNum}%` : "·";
      const accCls = !hasAccG ? "is-dim" : (accNum >= 80 ? "good" : (accNum < 50 ? "warn" : ""));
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
          <td class="num ${g.mastered > 0 ? "good" : "is-dim"}">${g.mastered > 0 ? g.mastered : "·"}</td>
          <td class="num ${g.due > 0 ? "warn" : "is-dim"}">${g.due > 0 ? g.due : "·"}</td>
          <td class="num ${accCls}">${acc}</td>
          <td class="num ${hasStabG ? "" : "is-dim"}">${avgS}</td>
        </tr>
      `);
      if (open) {
        for (const b of g.items) {
          const idx = chapterLookup.length;
          chapterLookup.push(b);
          const hasAccB = b.accuracy !== null && b.accuracy !== undefined;
          const bAcc = hasAccB ? `${b.accuracy.toFixed(0)}%` : "·";
          const bAccCls = !hasAccB ? "is-dim" : (b.accuracy >= 80 ? "good" : (b.accuracy < 50 ? "warn" : ""));
          const hasStabB = b.avg_stability_text && b.avg_stability_text !== "—";
          const untouched = !(b.tried > 0 || b.due > 0);
          htmlParts.push(`
            <tr class="clickable-row stats-ch-row ${untouched ? "is-untouched" : ""}" data-ch-idx="${idx}">
              <td title="${escapeHtml(b.db_label + " / " + b.chapter)}">${escapeHtml(b.chapter)}</td>
              <td class="num ${b.tried > 0 ? "" : "is-dim"}">${b.tried}/${b.total}</td>
              <td class="num ${b.mastered > 0 ? "good" : "is-dim"}">${b.mastered > 0 ? b.mastered : "·"}</td>
              <td class="num ${b.due > 0 ? "warn" : "is-dim"}">${b.due > 0 ? b.due : "·"}</td>
              <td class="num ${bAccCls}">${bAcc}</td>
              <td class="num ${hasStabB ? "" : "is-dim"}">${hasStabB ? escapeHtml(b.avg_stability_text) : "·"}</td>
            </tr>
          `);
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
        if (!b) return;
        this.showPage("openings", true);
        document.getElementById("filter-db").value = b.side;
        this.refreshChapterOptions();
        document.getElementById("filter-chapter").value = b.chapter;
        document.getElementById("filter-status").value = "all";
        this._persistFilters();
        this.rebuildQueueAndSelect(false);
      });
    });
  }

  // ------------------------------------------------------------- databases page
  renderDatabases() {
    const container = document.getElementById("db-cards-grid");
    const cfg = this.state?.settings || {};
    document.getElementById("db-paths-summary").textContent =
      `${cfg.exercises_dir || "(unset)"}`;

    const dbs = this.state?.databases || [];
    const reps = this.state?.repertoires || [];
    const selectedDbs = dbs.filter((d) => d.selected);
    const totalEx = selectedDbs.reduce((acc, d) => acc + (d.exercise_count || 0), 0);

    let exSectionHtml;
    if (!dbs.length) {
      exSectionHtml = `<div class="db-empty">No <code>.si5</code> databases found in <code>${escapeHtml(cfg.exercises_dir || "")}</code>. Check Settings or add an external database.</div>`;
    } else {
      const rowsHtml = dbs.map((db) => {
        const total = Math.max(0, db.exercise_count || 0);
        const solved = db.solved || 0;
        const pct = total > 0 ? Math.min(100, Math.round((solved / total) * 100)) : 0;
        const progHtml = db.selected
          ? `<span class="prog-track"><span class="prog-fill ex" style="width:${pct}%"></span></span><span class="${solved > 0 ? "val-strong" : "is-dim"}">${solved}/${total}</span>`
          : `<span class="is-dim">·/${total}</span>`;
        const deltaHtml = (db.added_count > 0
          ? `<span class="db-delta">+${db.added_count} new</span>`
          : "") + (db.parse_issue_count > 0
          ? `<span class="db-issues" title="${escapeHtml(parseIssueTitle(db.parse_issue_count, db.parse_issues))}">⚠ ${db.parse_issue_count} unreadable</span>`
          : "");
        return `<tr class="db-row ${db.selected ? "" : "is-unselected"}">
          <td class="db-col-toggle">
            <label class="switch" title="Include this database in startup sync &amp; drills">
              <input type="checkbox" data-db-toggle="${escapeHtml(db.name)}" ${db.selected ? "checked" : ""}>
              <span class="switch-slider"></span>
            </label>
          </td>
          <td title="${escapeHtml(db.si5_path || db.display_name)}">
            <span class="kind-dot ex"></span><span class="src-name">${escapeHtml(db.display_name)}</span>${deltaHtml}
          </td>
          <td class="num">${progHtml}</td>
          <td class="num ${db.selected && db.due > 0 ? "warn" : "is-dim"}">${db.selected && db.due > 0 ? db.due : "·"}</td>
          <td class="num ${db.selected && db.new > 0 ? "due-new" : "is-dim"}">${db.selected && db.new > 0 ? db.new : "·"}</td>
          <td class="num ${db.selected && db.mastered > 0 ? "good" : "is-dim"}">${db.selected && db.mastered > 0 ? db.mastered : "·"}</td>
          <td class="num is-muted">${escapeHtml(formatTimestamp(db.last_synced))}</td>
        </tr>`;
      }).join("");

      exSectionHtml = `
        <section class="stats-sheet-section">
          <div class="stats-sheet-head">
            <span class="stats-sheet-title">Exercise Databases</span>
            <span class="stats-sheet-meta">${selectedDbs.length} of ${dbs.length} active · ${totalEx} exercises</span>
          </div>
          <div class="stats-table-wrap db-table-wrap">
            <table class="stats-table db-table">
              <thead>
                <tr>
                  <th class="db-col-toggle">Sync</th>
                  <th>Database</th>
                  <th class="num">Solved</th>
                  <th class="num">Due</th>
                  <th class="num">New</th>
                  <th class="num">Mast</th>
                  <th class="num">Last Synced</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </section>
      `;
    }

    let repSectionHtml = "";
    if (reps.length) {
      const openings = this.state?.openings || [];
      const totalLines = openings.length;
      const repRows = reps.map((r) => {
        const lines = openings.filter((o) => o.db_name === r.name);
        const total = lines.length || r.line_count || 0;
        const solved = lines.filter((o) => o.status === "solved").length;
        const due = lines.filter((o) => o.state === "due").length;
        const nw = lines.filter((o) => o.state === "new").length;
        const mastered = lines.filter((o) => o.mastered).length;
        const pct = total > 0 ? Math.min(100, Math.round((solved / total) * 100)) : 0;
        const label = r.display_name || String(r.name || "").replace(/_/g, " ");
        return `<tr class="db-row">
          <td class="db-col-toggle"><span class="db-auto-tag">auto</span></td>
          <td title="${escapeHtml(r.si5_path || label)}">
            <span class="kind-dot op"></span><span class="src-name">${escapeHtml(label)}</span>${r.parse_issue_count > 0
              ? `<span class="db-issues" title="${escapeHtml(parseIssueTitle(r.parse_issue_count, r.parse_issues))}">⚠ ${r.parse_issue_count} unreadable</span>`
              : ""}
          </td>
          <td class="num"><span class="prog-track"><span class="prog-fill op" style="width:${pct}%"></span></span><span class="${solved > 0 ? "val-strong" : "is-dim"}">${solved}/${total}</span></td>
          <td class="num ${due > 0 ? "warn" : "is-dim"}">${due > 0 ? due : "·"}</td>
          <td class="num ${nw > 0 ? "due-new" : "is-dim"}">${nw > 0 ? nw : "·"}</td>
          <td class="num ${mastered > 0 ? "good" : "is-dim"}">${mastered > 0 ? mastered : "·"}</td>
          <td class="num is-muted">${escapeHtml(formatTimestamp(r.last_synced))}</td>
        </tr>`;
      }).join("");

      repSectionHtml = `
        <section class="stats-sheet-section db-rep-section">
          <div class="stats-sheet-head">
            <span class="stats-sheet-title">Opening Repertoires</span>
            <span class="stats-sheet-meta">${reps.length} synced · ${totalLines} lines · ${escapeHtml(cfg.repertoire_dir || "")}</span>
          </div>
          <div class="stats-table-wrap db-table-wrap">
            <table class="stats-table db-table">
              <thead>
                <tr>
                  <th class="db-col-toggle">Mode</th>
                  <th>Repertoire</th>
                  <th class="num">Solved</th>
                  <th class="num">Due</th>
                  <th class="num">New</th>
                  <th class="num">Mast</th>
                  <th class="num">Last Synced</th>
                </tr>
              </thead>
              <tbody>${repRows}</tbody>
            </table>
          </div>
        </section>
      `;
    }

    container.innerHTML = exSectionHtml + repSectionHtml;

    container.querySelectorAll("[data-db-toggle]").forEach((cb) => {
      cb.addEventListener("change", () => {
        this.updateDatabases({ action: "toggle", name: cb.dataset.dbToggle });
      });
    });
  }

  async updateDatabases(payload) {
    this.setSyncBusy(true);
    try {
      const st = await apiPost("/api/databases", payload);
      this.applyServerState(st);
      this.rebuildQueueAndSelect();
    } catch (err) {
      this.showToast(`Database update failed: ${err.message}`, "bad");
    } finally {
      this.setSyncBusy(false);
    }
  }

  async addExternalDb() {
    try {
      const res = await apiPost("/api/dialog/file", { initial: this.state?.settings?.exercises_dir });
      if (res.path) {
        await this.updateDatabases({ action: "add_external", path: res.path });
        this.showToast(`Added ${res.path}`, "good");
      }
    } catch (err) {
      this.showToast(`Could not add database: ${err.message}`, "bad");
    }
  }

  _renderBoardSwatch(boardTheme) {
    const el = document.getElementById("board-swatch-preview");
    if (!el) return;
    const [light, dark] = BOARD_PALETTES[boardTheme] || BOARD_PALETTES.encroissant;
    let html = "";
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        const color = (r + c) % 2 === 0 ? light : dark;
        html += `<span style="background:${color}"></span>`;
      }
    }
    el.innerHTML = html;
  }

  resetFsrsDefaults() {
    const defs = this.state?.fsrs_defaults || {
      fsrs_retention: 0.90,
      fsrs_max_interval: 365,
      fsrs_relearn_minutes: 10,
      fsrs_enable_fuzz: true,
    };
    document.getElementById("set-fsrs-retention").value = Math.round(defs.fsrs_retention * 100);
    document.getElementById("set-fsrs-max-ivl").value = defs.fsrs_max_interval;
    document.getElementById("set-fsrs-relearn").value = defs.fsrs_relearn_minutes;
    document.getElementById("set-fsrs-fuzz").checked = defs.fsrs_enable_fuzz !== false;
  }

  // ------------------------------------------------------------- settings modal
  setSettingsTab(tabName) {
    document.querySelectorAll(".modal-tab[data-settings-tab]").forEach((btn) => {
      const active = btn.dataset.settingsTab === tabName;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.querySelectorAll(".settings-panel[data-settings-panel]").forEach((panel) => {
      panel.classList.toggle("active", panel.dataset.settingsPanel === tabName);
    });
  }

  openSettings(initialTab = "drills") {
    const cfg = this.state?.settings || {};
    this.setSettingsTab(initialTab);
    const pathDefaults = this.state?.path_defaults || {};
    for (const [id, key] of [["set-scid-dir", "scid_dir"], ["set-ex-dir", "exercises_dir"], ["set-rep-dir", "repertoire_dir"]]) {
      const inp = document.getElementById(id);
      if (inp && pathDefaults[key]) inp.placeholder = `Default: ${pathDefaults[key]}`;
    }
    document.getElementById("set-scid-dir").value = cfg.scid_dir || "";
    document.getElementById("set-ex-dir").value = cfg.exercises_dir || "";
    const repInp = document.getElementById("set-rep-dir");
    if (repInp) repInp.value = cfg.repertoire_dir || "";
    document.getElementById("set-delay").value = cfg.opponent_delay_ms ?? 800;
    document.getElementById("set-new-cap").value = cfg.new_per_day ?? 15;
    const opCapInp = document.getElementById("set-opening-new-cap");
    if (opCapInp) opCapInp.value = cfg.opening_new_per_day ?? 15;
    document.getElementById("set-unmarked-sideline").value = cfg.unmarked_sideline_mode || "retry";
    const opStartSel = document.getElementById("set-opening-start");
    if (opStartSel) opStartSel.value = cfg.opening_start_mode || "branch";
    const bTheme = cfg.board_theme || "encroissant";
    document.getElementById("set-board-theme").value = bTheme;
    document.getElementById("set-board-coords").value = cfg.board_coords || "inside";
    this._renderBoardSwatch(bTheme);
    document.getElementById("set-auto-reply").checked = cfg.auto_play_reply !== false;
    document.getElementById("set-fsrs-retention").value = Math.round((cfg.fsrs_retention ?? 0.90) * 100);
    document.getElementById("set-fsrs-max-ivl").value = cfg.fsrs_max_interval ?? 365;
    document.getElementById("set-fsrs-relearn").value = cfg.fsrs_relearn_minutes ?? 10;
    document.getElementById("set-fsrs-fuzz").checked = cfg.fsrs_enable_fuzz !== false;
    document.getElementById("set-marker").value = cfg.marker_pattern || DEFAULT_MARKER_PATTERN;
    document.getElementById("set-auto-sync").checked = cfg.auto_sync_on_startup !== false;
    document.getElementById("set-auto-import").checked = cfg.auto_import_new_dbs !== false;

    const scaleSel = document.getElementById("set-ui-scale");
    const curScale = Number(cfg.ui_scale ?? 1.0);
    // Pick nearest preset option (or add custom option if set via Ctrl+/Ctrl-)
    const presets = [...scaleSel.options].map((o) => Number(o.value));
    const exact = presets.find((v) => Math.abs(v - curScale) < 0.01);
    if (exact !== undefined) {
      scaleSel.value = String(exact);
    } else {
      let custom = scaleSel.querySelector('option[data-custom="1"]');
      if (!custom) {
        custom = document.createElement("option");
        custom.dataset.custom = "1";
        scaleSel.appendChild(custom);
      }
      custom.value = String(curScale);
      custom.textContent = `${Math.round(curScale * 100)}% (Custom)`;
      scaleSel.value = String(curScale);
    }

    const hint = document.getElementById("scid-exe-hint");
    if (this.state?.scid_exe_found) {
      hint.innerHTML = `<span class="hint-inline">${ICONS.resGood}<span>scid.exe detected</span></span>`;
      hint.className = "field-hint ok";
    } else {
      hint.innerHTML = `<span class="hint-inline">${ICONS.resBad}<span>scid.exe not found in this folder</span></span>`;
      hint.className = "field-hint err";
    }
    document.getElementById("settings-modal").classList.remove("hidden");
  }

  closeSettings() {
    document.getElementById("settings-modal").classList.add("hidden");
  }

  async browseFolder(inputId) {
    const inp = document.getElementById(inputId);
    try {
      const res = await apiPost("/api/dialog/folder", { initial: inp.value });
      if (res.path) inp.value = res.path;
    } catch (err) {
      this.showToast(`Dialog error: ${err.message}`, "bad");
    }
  }

  async saveSettings() {
    const rawDelay = parseInt(document.getElementById("set-delay").value, 10);
    const rawCap = parseInt(document.getElementById("set-new-cap").value, 10);
    const rawOpCap = parseInt(document.getElementById("set-opening-new-cap")?.value, 10);
    const rawRet = parseFloat(document.getElementById("set-fsrs-retention").value);
    const rawMaxIvl = parseInt(document.getElementById("set-fsrs-max-ivl").value, 10);
    const rawRelearn = parseInt(document.getElementById("set-fsrs-relearn").value, 10);
    const prev = this.state?.settings || {};
    const payload = {
      scid_dir: document.getElementById("set-scid-dir").value.trim(),
      exercises_dir: document.getElementById("set-ex-dir").value.trim(),
      repertoire_dir: document.getElementById("set-rep-dir")?.value.trim() || "",
      opponent_delay_ms: Number.isNaN(rawDelay) ? 800 : Math.max(0, rawDelay),
      new_per_day: Number.isNaN(rawCap) ? 15 : Math.max(0, rawCap),
      opening_new_per_day: Number.isNaN(rawOpCap) ? 15 : Math.max(0, rawOpCap),
      unmarked_sideline_mode: document.getElementById("set-unmarked-sideline").value || "retry",
      opening_start_mode: document.getElementById("set-opening-start")?.value || "branch",
      ui_scale: parseFloat(document.getElementById("set-ui-scale").value) || 1.0,
      board_theme: document.getElementById("set-board-theme").value || "encroissant",
      board_coords: document.getElementById("set-board-coords").value || "inside",
      auto_play_reply: document.getElementById("set-auto-reply").checked,
      fsrs_retention: Number.isNaN(rawRet) ? 0.90 : rawRet / 100.0,
      fsrs_max_interval: Number.isNaN(rawMaxIvl) ? 365 : rawMaxIvl,
      fsrs_relearn_minutes: Number.isNaN(rawRelearn) ? 10 : rawRelearn,
      fsrs_enable_fuzz: document.getElementById("set-fsrs-fuzz").checked,
      marker_pattern: document.getElementById("set-marker").value.trim() || DEFAULT_MARKER_PATTERN,
      auto_sync_on_startup: document.getElementById("set-auto-sync").checked,
      auto_import_new_dbs: document.getElementById("set-auto-import").checked,
    };
    const needsSync = (
      payload.scid_dir !== (prev.scid_dir || "") ||
      payload.exercises_dir !== (prev.exercises_dir || "") ||
      payload.repertoire_dir !== (prev.repertoire_dir || "") ||
      payload.marker_pattern !== (prev.marker_pattern || DEFAULT_MARKER_PATTERN) ||
      payload.auto_import_new_dbs !== (prev.auto_import_new_dbs !== false)
    );
    this.closeSettings();
    if (needsSync) this.setSyncBusy(true);
    try {
      const st = await apiPost("/api/settings", payload);
      this.applyServerState(st);
      this.rebuildQueueAndSelect();
      if (this.activePage === "stats") this.loadStats(false);
      this.showToast(needsSync ? "Settings saved & databases synced." : "Settings saved.", "good");
    } catch (err) {
      this.showToast(`Failed to save settings: ${err.message}`, "bad");
    } finally {
      if (needsSync) this.setSyncBusy(false);
    }
  }

  // ------------------------------------------------------------- toasts
  showToast(message, kind = "info", durationMs = 4000) {
    const stack = document.getElementById("toast-stack");
    const div = document.createElement("div");
    div.className = `toast ${kind}`;
    div.textContent = message;
    stack.appendChild(div);
    setTimeout(() => {
      div.style.opacity = "0";
      div.style.transition = "opacity 220ms ease";
      setTimeout(() => div.remove(), 240);
    }, durationMs);
  }
}

window.addEventListener("DOMContentLoaded", () => {
  window.app = new ScidDrillsApp();
});
