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
    this.filtered = [];        // filtered & ordered exercise rows
    this.activePage = "drills";

    // Active exercise state
    this.currentRow = null;
    this.currentDetail = null; // full payload from /api/exercise/<id>
    this.nodeIndex = new Map();
    this.currentNode = null;
    this.drillState = "idle";  // idle | awaiting_first | playing_line | completed
    this.awaitingReply = false;
    this.drillRecorded = false;
    this.drillHinted = false;
    this.canUndoSlip = false;
    this.freePlayStack = [];
    this.statsData = null;
    this._timers = [];
    this._drillToken = 0;
    this._randomSeed = Math.floor(Math.random() * 1e9);

    this.sound = new window.SoundFX();
    this.board = new window.ChessBoardWidget(document.getElementById("chess-board"), {
      onMove: (uci, san) => this.onUserMove(uci, san),
    });

    this._bindControls();
    this._initBoardResizer();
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
    if (!grid || this.activePage !== "drills") return;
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
      if (this.activePage !== "drills" || this.drillState !== "completed") return;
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

    // Filters (persisted to settings so restart restores your exact set/filters)
    document.getElementById("filter-db").addEventListener("change", () => {
      if (this.state) {
        this.state.settings.filter_db = document.getElementById("filter-db").value;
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

    // New/day cap
    const capInput = document.getElementById("input-new-cap");
    capInput.addEventListener("change", async () => {
      const val = Math.max(0, parseInt(capInput.value, 10) || 0);
      capInput.value = val;
      const st = await apiPost("/api/settings", { new_per_day: val });
      this.applyServerState(st);
    });

    // Drill actions
    document.getElementById("btn-hint").addEventListener("click", () => this.actionHint());
    document.getElementById("btn-restart").addEventListener("click", () => this.actionRestart());
    document.getElementById("btn-answer").addEventListener("click", () => this.actionShowAnswer());
    document.getElementById("btn-undo-slip").addEventListener("click", () => this.actionUndoSlip());
    document.getElementById("btn-reply").addEventListener("click", () => this.advanceOpponentReply());
    document.getElementById("btn-reply-mode").addEventListener("click", () => this.toggleReplyMode());
    document.getElementById("btn-next").addEventListener("click", () => this.actionNext());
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
    document.getElementById("set-board-theme").addEventListener("change", (e) => {
      this._renderBoardSwatch(e.target.value);
    });
    document.getElementById("settings-modal").addEventListener("click", (e) => {
      if (e.target.id === "settings-modal") this.closeSettings();
    });

    // Global click closes context menu
    window.addEventListener("click", () => this.hideContextMenu());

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
    if (this.activePage !== "drills") return;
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
    if ((k === " " || k === "enter") && this.drillState === "completed") {
      e.preventDefault();
      this.actionNext();
    } else if (k === "h" && !this.awaitingReply && (this.drillState === "awaiting_first" || this.drillState === "playing_line")) {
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
  showPage(page) {
    this.activePage = page;
    document.querySelectorAll(".page").forEach((s) => s.classList.toggle("active", s.id === `page-${page}`));
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.page === page));
    if (page === "databases") this.renderDatabases();
    else if (page === "stats") this.loadStats(false);
    else requestAnimationFrame(() => this._updateBoardSize());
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
        if (sync.errors && sync.errors.length) {
          const msg = sync.errors.map((e) => `${e.db}: ${e.error}`).join("; ");
          this.showToast(`Sync warning: ${msg}`, "bad", 7000);
        } else if ((sync.new_dbs && sync.new_dbs.length > 0) || sync.new_count > 0) {
          const parts = [`Synced ${sync.db_count} databases`];
          if (sync.new_dbs && sync.new_dbs.length > 0) {
            parts.push(`+${sync.new_dbs.length} new DB (${sync.new_dbs.join(", ")})`);
          }
          if (sync.new_count > 0) {
            parts.push(`+${sync.new_count} new exercise${sync.new_count === 1 ? "" : "s"}`);
          }
          this.showToast(parts.join(" · "), "good", 6000);
        } else if (!startup) {
          const note = sync.exported_dbs.length ? `${sync.exported_dbs.length} updated` : "all up to date";
          this.showToast(`Synced ${sync.db_count} databases · ${sync.exercise_count} exercises (${note})`, "info", 3800);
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
    document.getElementById("input-new-cap").value = cfg.new_per_day ?? 15;

    // Badges
    const dueBadge = document.getElementById("badge-due");
    if (st.summary.due > 0) {
      dueBadge.textContent = st.summary.due;
      dueBadge.classList.remove("hidden");
    } else {
      dueBadge.classList.add("hidden");
    }

    const selCount = st.databases.filter((d) => d.selected).length;
    const dbBadge = document.getElementById("badge-dbs");
    if (st.databases.length > 0) {
      dbBadge.textContent = selCount;
      dbBadge.classList.remove("hidden");
    } else {
      dbBadge.classList.add("hidden");
    }

    // Restore saved non-dynamic filter controls
    const statusSel = document.getElementById("filter-status");
    if (cfg.filter_status && [...statusSel.options].some((o) => o.value === cfg.filter_status)) {
      statusSel.value = cfg.filter_status;
    }
    const orderSel = document.getElementById("filter-order");
    if (cfg.filter_order && [...orderSel.options].some((o) => o.value === cfg.filter_order)) {
      orderSel.value = cfg.filter_order;
    }
    document.getElementById("filter-hide-retired").checked = cfg.filter_hide_retired !== false;

    this.refreshBookOptions();
    this.renderDatabases();
  }

  async _persistFilters() {
    if (!this.state) return;
    const payload = {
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
    const desired = this.state?.settings?.filter_chapter || sel.value || "__all__";
    const seen = new Set();
    const chapters = [];
    for (const ex of this.state?.exercises || []) {
      if (dbVal !== "__all__" && ex.db_label !== dbVal) continue;
      const ch = ex.event || "(No chapter)";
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
    const all = this.state?.exercises || [];
    const dbVal = document.getElementById("filter-db").value;
    const chVal = document.getElementById("filter-chapter").value;
    const statusVal = document.getElementById("filter-status").value;
    const orderVal = document.getElementById("filter-order").value;
    const hideRetired = document.getElementById("filter-hide-retired").checked;

    const list = all.filter((ex) => {
      if (dbVal !== "__all__" && ex.db_label !== dbVal) return false;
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
    if (this.filtered.length > 0) {
      this.loadExercise(this.filtered[0]);
    } else {
      this.showEmptyState();
    }
  }

  renderSummary() {
    const list = this.filtered;
    const total = list.length;
    const tried = list.filter((e) => e.status).length;
    const solved = list.filter((e) => e.status === "solved").length;
    const mastered = list.filter((e) => e.mastered).length;
    const due = list.filter((e) => e.state === "due").length;
    const newCount = list.filter((e) => e.state === "new").length;
    const newCap = this.state?.settings?.new_per_day ?? 15;
    const newToday = this.state?.summary?.new_today ?? 0;
    const newLeft = Math.min(newCount, Math.max(0, newCap - newToday));

    let text = total ? `${total} exercises` : "";
    if (tried) text += ` · ${tried} tried · ${solved} solved · ${mastered} mastered`;
    document.getElementById("drill-summary-text").textContent = text;

    const pill = document.getElementById("today-pill");
    const todayText = document.getElementById("today-text");
    if (!total) {
      pill.classList.remove("done");
      todayText.textContent = "No exercises in view";
    } else if (due > 0 || newLeft > 0) {
      pill.classList.remove("done");
      todayText.textContent = `Today: ${due} due · ${newLeft} new`;
    } else {
      pill.classList.add("done");
      const nextDue = this.state?.summary?.next_due_text;
      todayText.textContent = nextDue ? `All done for today · Next in ${nextDue}` : "All done for today";
    }
  }

  renderQueueTable() {
    const tbody = document.getElementById("queue-body");
    document.getElementById("queue-count").textContent = String(this.filtered.length);
    const activeId = this.currentRow?.id;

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
      return `<tr data-id="${escapeHtml(ex.id)}" class="${ex.id === activeId ? "active" : ""}">
        <td class="col-res">${resHtml}</td>
        <td class="col-due"><span class="due-tag ${dueCls}">${escapeHtml(dueTxt)}</span></td>
        <td title="${escapeHtml(ex.db_label)}">${escapeHtml(ex.db_label)}</td>
        <td title="${escapeHtml(ex.event || "—")}">${escapeHtml(ex.event || "—")}</td>
        <td>${refHtml}</td>
        <td class="col-side">${ex.side[0]}</td>
        <td class="col-moves">${ex.solver_moves}</td>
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

    let title = "No exercises available";
    let body = "Click 'Sync SCID now' in the sidebar or select databases in the Databases tab.";
    if ((this.state?.exercises || []).length > 0) {
      title = "No exercises match these filters";
      body = "Try widening the Book, Chapter, or Status filter above.";
    } else if ((this.state?.databases || []).length === 0) {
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
    this.currentRow = row;
    this._highlightQueueRow(row.id);

    try {
      const detail = await apiGet(`/api/exercise/${encodeURIComponent(row.id)}`);
      if (tok !== this._drillToken) return;
      this.currentDetail = detail;
      this.nodeIndex = indexTree(detail.tree);
      this.startFreshDrill();
    } catch (err) {
      this.showToast(`Could not load exercise: ${err.message}`, "bad");
    }
  }

  startFreshDrill() {
    this._clearTimers();
    this._drillToken++;
    const d = this.currentDetail;
    if (!d) return;

    this.currentNode = d.tree;
    this.drillState = "awaiting_first";
    this.awaitingReply = false;
    this.drillRecorded = false;
    this.drillHinted = false;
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

    const total = d.solver_moves;
    const ply = this.currentNode ? this.currentNode.ply : 0;
    const done = Math.min(total, Math.floor((ply + 1) / 2));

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
    if (row.stability === null || row.stability === undefined) {
      srsEl.textContent = "FSRS: New";
      srsEl.title = "New exercise — solve move 1 to initialize FSRS stability and difficulty";
    } else if (row.status === "failed") {
      srsEl.textContent = `FSRS: Relearn · Next in ${row.due_text}`;
      srsEl.title = `Stability: ${row.stability}d · Difficulty: ${row.difficulty}/10 · Lapses: ${row.lapses}`;
    } else {
      const dTxt = row.difficulty !== null && row.difficulty !== undefined ? row.difficulty.toFixed(1) : "—";
      const rPct = row.retrievability !== null && row.retrievability !== undefined
        ? `${Math.round(row.retrievability * 100)}%`
        : "—";
      srsEl.textContent = `FSRS: S ${row.stability_text} · D ${dTxt} · Next in ${row.due_text}`;
      srsEl.title = `Stability: ${row.stability} days · Difficulty: ${dTxt}/10 · Recall prob: ${rPct} · Lapses: ${row.lapses}`;
    }
  }

  setFeedback(kind, strongText, subText = "") {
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
      (subText ? `<span class="fb-sub">${escapeHtml(subText)}</span>` : "");
  }

  _updateActionButtons() {
    const have = Boolean(this.currentDetail);
    const active = (this.drillState === "awaiting_first" || this.drillState === "playing_line") && !this.awaitingReply;
    const order = document.getElementById("filter-order").value;
    const more = order === "review" ? this.filtered.length > 1 : this._neighbour(1) !== null;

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
      const showUndo = this.canUndoSlip && this.drillState === "awaiting_first" && !this.awaitingReply;
      undoBtn.classList.toggle("hidden", !showUndo);
      undoBtn.disabled = !showUndo;
    }
  }

  _patchExerciseFromServer(exercise, summary) {
    if (!this.state) return;
    if (summary) this.state.summary = summary;
    const idx = this.state.exercises.findIndex((e) => e.id === exercise.id);
    if (idx >= 0) this.state.exercises[idx] = exercise;
    const fidx = this.filtered.findIndex((e) => e.id === exercise.id);
    if (fidx >= 0) this.filtered[fidx] = exercise;
    if (this.currentRow && this.currentRow.id === exercise.id) {
      this.currentRow = exercise;
    }
    this.renderSummary();
    this.renderQueueTable();
    this._updateBoardFooter();

    if (summary) {
      const dueBadge = document.getElementById("badge-due");
      if (summary.due > 0) {
        dueBadge.textContent = summary.due;
        dueBadge.classList.remove("hidden");
      } else {
        dueBadge.classList.add("hidden");
      }
    }
  }

  async actionUndoSlip() {
    if (!this.canUndoSlip || !this.currentRow) return;
    try {
      const res = await apiPost("/api/record/undo", { exercise_id: this.currentRow.id });
      this._clearTimers();
      this.drillRecorded = false;
      this.canUndoSlip = false;
      this._patchExerciseFromServer(res.exercise, res.summary);
      this._renderBoardForNode(this.currentNode, { interactive: true });
      this.setFeedback(
        "neutral",
        "Move-1 slip undone — FSRS state restored.",
        `Find the best first move for ${this.currentDetail?.side || "the side to move"}.`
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

  _queueOpponentReply(strongText, srsPrefix = "") {
    this.awaitingReply = true;
    const auto = this._isAutoReply();
    if (auto) {
      const sub = `${srsPrefix}Playing opponent's reply…`;
      this.setFeedback("good", strongText, sub);
      this._updateActionButtons();
      const delay = this.state?.settings?.opponent_delay_ms ?? 800;
      this._schedule(delay, () => this._playOpponentReply());
    } else {
      const sub = `${srsPrefix}Press Space / Enter / → or click "Reply ▶" for opponent's move.`;
      this.setFeedback("good", strongText, sub);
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

  _playOpponentReply() {
    this.awaitingReply = false;
    if (this.drillState !== "playing_line" || !this.currentNode) return;
    const opp = getMainlineChild(this.currentNode);
    if (!opp) {
      this._enterCompleted(
        "good",
        "✓ Variation complete!",
        "Explore sidelines & book comments below, or press Space for Next.",
        this.currentNode
      );
      return;
    }
    const from = opp.uci.slice(0, 2);
    const to = opp.uci.slice(2, 4);
    this.currentNode = opp;
    this._playMoveSound(opp.san, opp);

    if (!getMainlineChild(this.currentNode)) {
      this._renderBoardForNode(this.currentNode, { interactive: false, animateFrom: { from, to } });
      this._enterCompleted(
        "good",
        `Opponent played ${opp.move_label} — Variation complete!`,
        "Explore sidelines & book comments below, or press Space for Next.",
        this.currentNode
      );
      return;
    }

    this._renderBoardForNode(this.currentNode, { interactive: true, animateFrom: { from, to } });
    this._updateBoardFooter();
    const nextNum = Math.floor(this.currentNode.ply / 2) + 1;
    this.setFeedback(
      "neutral",
      `Opponent played ${opp.move_label}.`,
      `Find your next move (${nextNum} of ${this.currentDetail.solver_moves}).`
    );
    this._updateActionButtons();
  }

  _enterCompleted(kind, strongText, subText, selectNode) {
    this._clearTimers();
    this.awaitingReply = false;
    this.canUndoSlip = false;
    this.freePlayStack = [];
    this.drillState = "completed";
    this.setFeedback(kind, strongText, subText);
    this.renderVariationTree();
    document.getElementById("variation-card").classList.remove("hidden");
    this.selectVariationNode(selectNode || this.currentDetail.tree, false);
    this._updateBoardFooter();
    this._updateActionButtons();
  }

  // ------------------------------------------------------------- actions
  actionHint() {
    if (this.drillState !== "awaiting_first" && this.drillState !== "playing_line") return;
    const expected = getMainlineChild(this.currentNode);
    if (!expected) return;
    if (this.drillState === "awaiting_first") this.drillHinted = true;
    const fromSq = expected.uci.slice(0, 2);
    this._clearTimers();
    this._renderBoardForNode(this.currentNode, { interactive: true });
    this.board.setHint(fromSq);
    this.setFeedback("neutral", `Hint: move the piece on ${fromSq}.`, this.drillState === "awaiting_first"
      ? "Hint on move 1 grades as FSRS Hard."
      : "Continue playing through the variation (hints on moves 2+ do not affect FSRS).");
  }

  actionRestart() {
    if (this.currentDetail) this.startFreshDrill();
  }

  async actionShowAnswer() {
    if (!this.currentDetail || this.drillState === "completed") return;
    this.canUndoSlip = false;
    let note = "";
    if (!this.drillRecorded) {
      await this._recordMove1(false);
      note = "Marked for relearning (10 min). ";
    }
    const anchor = this.currentNode || this.currentDetail.tree;
    this._enterCompleted(
      "neutral",
      "Book solution revealed.",
      `${note}Click any move below, use ← / →, or drag moves on the board to explore.`,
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

  async openCurrentOnLichess(fenOverride = null, sideOverride = null) {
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
    menu.innerHTML = `
      <button class="ctx-item" data-act="${isRetired ? "unretire" : "retire"}">${isRetired ? "Unretire exercise" : "Retire exercise"}</button>
      <button class="ctx-item" data-act="reset">Reset SRS progress</button>
      <div class="ctx-sep"></div>
      <button class="ctx-item" data-act="open_lichess">Analyze on Lichess</button>
      <button class="ctx-item" data-act="copy_fen">Copy starting FEN</button>
      <button class="ctx-item" data-act="copy_pgn">Copy exercise PGN</button>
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
          await this.openCurrentOnLichess(ex.fen, ex.side);
        } else if (act === "copy_fen") {
          await navigator.clipboard.writeText(ex.fen);
          this.showToast("Copied starting FEN.", "info", 2000);
        } else if (act === "copy_pgn") {
          const det = await apiGet(`/api/exercise/${encodeURIComponent(ex.id)}`);
          await navigator.clipboard.writeText(det.pgn);
          this.showToast("Copied exercise PGN.", "info", 2000);
        } else {
          const st = await apiPost("/api/exercise/action", { exercise_id: ex.id, action: act });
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
  async loadStats(notify = false) {
    try {
      const data = await apiGet("/api/stats");
      this.statsData = data;
      this.renderStats();
      if (notify) this.showToast("Stats refreshed.", "info", 1600);
    } catch (err) {
      this.showToast(`Could not load stats: ${err.message}`, "bad");
    }
  }

  jumpToHardestDrills() {
    document.getElementById("filter-db").value = "__all__";
    this.refreshChapterOptions();
    document.getElementById("filter-chapter").value = "__all__";
    document.getElementById("filter-status").value = "all";
    document.getElementById("filter-order").value = "hardest";
    this._persistFilters();
    this.rebuildQueueAndSelect(false);
    this.showPage("drills");
  }

  renderStats() {
    const st = this.statsData;
    if (!st) return;
    const s = st.summary || {};

    const metaEl = document.getElementById("stats-meta-summary");
    const bkpTxt = st.backup_count ? ` · ${st.backup_count} daily progress backup${st.backup_count === 1 ? "" : "s"}` : "";
    metaEl.textContent = `${s.total || 0} exercises · ${s.tried || 0} tried${bkpTxt}`;

    const accTxt = st.overall_accuracy !== null && st.overall_accuracy !== undefined
      ? `${st.overall_accuracy.toFixed(0)}%`
      : "—";
    const diffTxt = st.avg_difficulty !== null && st.avg_difficulty !== undefined
      ? `Avg difficulty ${st.avg_difficulty.toFixed(1)}/10`
      : "No reviews recorded yet";

    document.getElementById("stats-kpi-grid").innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">First-Try Accuracy</div>
        <div class="kpi-value">${accTxt}</div>
        <div class="kpi-sub">${st.total_passed || 0} / ${st.total_attempts || 0} attempts</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Mastered (21d+)</div>
        <div class="kpi-value good">${s.mastered || 0}</div>
        <div class="kpi-sub">${s.solved || 0} solved · ${s.new || 0} new</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Avg FSRS Stability</div>
        <div class="kpi-value accent">${escapeHtml(st.avg_stability_text || "—")}</div>
        <div class="kpi-sub">${escapeHtml(diffTxt)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Due Today · Leeches</div>
        <div class="kpi-value warn">${s.due || 0} <span class="kpi-sep">/</span> ${st.leech_count || 0}</div>
        <div class="kpi-sub">${st.total_lapses || 0} total lapses</div>
      </div>
    `;

    // Study Activity Calendar & Streak
    const act = st.activity || {};
    const curStreak = act.current_streak || 0;
    const bestStreak = act.longest_streak || 0;
    const todayCnt = act.today_count || 0;
    const activeDays = act.active_days || 0;
    const streakPills = document.getElementById("stats-streak-pills");
    if (streakPills) {
      streakPills.innerHTML = `
        <span class="streak-pill ${curStreak > 0 ? "active" : ""}" title="${act.studied_today ? "Reviewed today — streak active!" : "Complete a drill today to extend your streak"}">
          <svg class="icon icon-xs" viewBox="0 0 24 24"><path d="M12 2c.5 4-2.5 6.5-2.5 10a4.5 4.5 0 0 0 9 0c0-3-2-5.5-3.5-7.5-.2 1.8-1.2 2.8-2.2 3.2C13.5 5.6 13 3.5 12 2z"/></svg>
          <span>${curStreak}d streak</span>
        </span>
        <span class="streak-pill muted" title="Longest consecutive study streak">Best ${bestStreak}d</span>
      `;
    }
    const actMeta = document.getElementById("stats-activity-meta");
    if (actMeta) {
      actMeta.textContent = `${todayCnt} today · ${activeDays} active day${activeDays === 1 ? "" : "s"}`;
    }
    const weeks = act.weeks || [];
    const actSub = document.getElementById("stats-activity-sub");
    if (actSub && weeks.length) {
      actSub.textContent = `Daily reviews over the last ${weeks.length} weeks`;
    }
    const hmEl = document.getElementById("stats-activity-heatmap");
    if (hmEl) {
      const dayLabels = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const spans = act.month_spans || [];
      let html = `<div class="hm-grid" style="--hm-weeks:${weeks.length}">`;
      // Row 1: centered month labels spanning each month's majority-week columns
      html += `<span class="hm-corner" style="grid-row:1;grid-column:1;"></span>`;
      for (const sp of spans) {
        html += `<span class="hm-month-lbl" style="grid-row:1;grid-column:${sp.start + 2} / ${sp.end + 3};">${escapeHtml(sp.label || "")}</span>`;
      }
      // Rows 2..8: Sun..Sat label + each week's square for that day of week
      for (let dow = 0; dow < 7; dow++) {
        html += `<span class="hm-dow-lbl" style="grid-row:${dow + 2};grid-column:1;">${dayLabels[dow]}</span>`;
        for (let w = 0; w < weeks.length; w++) {
          const day = (weeks[w].days || [])[dow];
          if (!day) {
            html += `<span class="hm-cell lv-0 future" style="grid-row:${dow + 2};grid-column:${w + 2};"></span>`;
            continue;
          }
          const title = day.future
            ? day.date
            : `${day.date}: ${day.count} review${day.count === 1 ? "" : "s"}`;
          const cls = [
            "hm-cell",
            `lv-${day.level || 0}`,
            day.today ? "today" : "",
            day.future ? "future" : "",
          ].filter(Boolean).join(" ");
          html += `<span class="${cls}" style="grid-row:${dow + 2};grid-column:${w + 2};" title="${escapeHtml(title)}"></span>`;
        }
      }
      html += `</div>`;
      hmEl.innerHTML = html;
    }

    // 14-day forecast bar chart
    const forecast = st.forecast || [];
    const total14 = forecast.reduce((acc, d) => acc + (d.count || 0), 0);
    document.getElementById("stats-forecast-total").textContent = `${total14} scheduled in 14d`;
    const maxCnt = Math.max(1, ...forecast.map((d) => d.count || 0));
    const chartEl = document.getElementById("stats-forecast-chart");
    chartEl.innerHTML = forecast.map((d) => {
      const pct = d.count > 0 ? Math.max(8, Math.round((d.count / maxCnt) * 100)) : 2;
      const cls = d.day_offset === 0 ? "today" : (d.count > 0 ? "has-due" : "empty");
      return `<div class="forecast-col" title="${escapeHtml(d.date)}: ${d.count} review${d.count === 1 ? "" : "s"}">
        <span class="forecast-val ${d.count > 0 ? "" : "zero"}">${d.count > 0 ? d.count : ""}</span>
        <div class="forecast-bar-wrap">
          <div class="forecast-bar ${cls}" style="height:${pct}%"></div>
        </div>
        <span class="forecast-lbl ${d.day_offset === 0 ? "today" : ""}">${escapeHtml(d.label)}</span>
      </div>`;
    }).join("");

    // Per-book breakdown
    const booksBody = document.getElementById("stats-books-body");
    const books = st.books || [];
    if (!books.length) {
      booksBody.innerHTML = `<tr><td colspan="6" class="stats-empty">No selected books yet.</td></tr>`;
    } else {
      booksBody.innerHTML = books.map((b) => {
        const acc = b.accuracy !== null && b.accuracy !== undefined ? `${b.accuracy.toFixed(0)}%` : "—";
        return `<tr class="clickable-row" data-stats-book="${escapeHtml(b.db_label)}">
          <td title="${escapeHtml(b.db_label)}"><strong>${escapeHtml(b.db_label)}</strong></td>
          <td class="num">${b.tried}/${b.total}</td>
          <td class="num good">${b.mastered}</td>
          <td class="num ${b.due > 0 ? "warn" : ""}">${b.due}</td>
          <td class="num">${acc}</td>
          <td class="num">${escapeHtml(b.avg_stability_text || "—")}</td>
        </tr>`;
      }).join("");
      booksBody.querySelectorAll("[data-stats-book]").forEach((tr) => {
        tr.addEventListener("click", () => {
          document.getElementById("filter-db").value = tr.dataset.statsBook;
          this.refreshChapterOptions();
          document.getElementById("filter-chapter").value = "__all__";
          document.getElementById("filter-status").value = "all";
          this._persistFilters();
          this.rebuildQueueAndSelect(false);
          this.showPage("drills");
        });
      });
    }

    // Hardest / Leeches
    const hardBody = document.getElementById("stats-hardest-body");
    const hardest = st.hardest || [];
    if (!hardest.length) {
      hardBody.innerHTML = `<tr><td colspan="5" class="stats-empty">Complete some drills to track difficulty and lapses.</td></tr>`;
    } else {
      hardBody.innerHTML = hardest.map((ex) => {
        const dTxt = ex.difficulty !== null && ex.difficulty !== undefined ? ex.difficulty.toFixed(1) : "—";
        const sub = [ex.event, ex.ref].filter(Boolean).join(" · ");
        return `<tr class="clickable-row" data-stats-ex="${escapeHtml(ex.id)}">
          <td title="${escapeHtml(ex.db_label + " / " + sub)}"><strong>${escapeHtml(ex.db_label)}</strong> <span class="stats-row-sub">${escapeHtml(sub)}</span></td>
          <td class="num ${ex.lapses > 0 ? "bad" : ""}">${ex.lapses}</td>
          <td class="num">${dTxt}</td>
          <td class="num">${escapeHtml(ex.stability_text || "—")}</td>
          <td class="num">${escapeHtml(ex.due_text || "—")}</td>
        </tr>`;
      }).join("");
      hardBody.querySelectorAll("[data-stats-ex]").forEach((tr) => {
        tr.addEventListener("click", () => {
          const targetId = tr.dataset.statsEx;
          const row = (this.state?.exercises || []).find((e) => e.id === targetId);
          if (!row) return;
          document.getElementById("filter-db").value = "__all__";
          this.refreshChapterOptions();
          document.getElementById("filter-chapter").value = "__all__";
          document.getElementById("filter-status").value = "all";
          this._persistFilters();
          this.filtered = this._computeFilteredQueue();
          this.renderSummary();
          this.renderQueueTable();
          this.showPage("drills");
          this.loadExercise(row);
        });
      });
    }
  }

  // ------------------------------------------------------------- databases page
  renderDatabases() {
    const grid = document.getElementById("db-cards-grid");
    const cfg = this.state?.settings || {};
    document.getElementById("db-paths-summary").textContent =
      `Folder: ${cfg.exercises_dir || "(unset)"} · SCID: ${cfg.scid_dir || "(unset)"}`;

    const dbs = this.state?.databases || [];
    if (!dbs.length) {
      grid.innerHTML = `<div class="card">No <code>.si5</code> databases found in <code>${escapeHtml(cfg.exercises_dir || "")}</code>. Check Settings or add an external database.</div>`;
      return;
    }

    grid.innerHTML = dbs.map((db) => {
      const total = Math.max(1, db.exercise_count);
      const pctMaster = (db.mastered / total) * 100;
      const pctSolved = (Math.max(0, db.solved - db.mastered) / total) * 100;
      const pctDue = (db.due / total) * 100;

      return `<div class="db-card ${db.selected ? "selected" : "unselected"}">
        <div class="db-card-top">
          <div>
            <div class="db-card-title">${escapeHtml(db.display_name)}</div>
            <div class="db-card-sub">${db.exercise_count} exercises · Last synced: ${escapeHtml(formatTimestamp(db.last_synced))}</div>
          </div>
          <label class="switch" title="Include this database in startup sync & drills">
            <input type="checkbox" data-db-toggle="${escapeHtml(db.name)}" ${db.selected ? "checked" : ""}>
            <span class="switch-slider"></span>
          </label>
        </div>
        <div class="db-progress-bar" title="Green: Mastered · Blue: Solved · Amber: Due">
          <div class="db-prog-mastered" style="width:${pctMaster.toFixed(1)}%"></div>
          <div class="db-prog-solved" style="width:${pctSolved.toFixed(1)}%"></div>
          <div class="db-prog-due" style="width:${pctDue.toFixed(1)}%"></div>
        </div>
        <div class="db-stats-row">
          ${db.selected ? `
            <span class="stat-chip due">${db.due} due</span>
            <span class="stat-chip">${db.new} new</span>
            <span class="stat-chip good">${db.solved} solved</span>
            <span class="stat-chip good">${db.mastered} mastered</span>
            ${db.added_count > 0 ? `<span class="stat-chip added">+${db.added_count} new</span>` : ""}
          ` : `<span class="stat-chip">Not selected</span>`}
        </div>
      </div>`;
    }).join("");

    grid.querySelectorAll("[data-db-toggle]").forEach((cb) => {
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
    document.getElementById("set-scid-dir").value = cfg.scid_dir || "";
    document.getElementById("set-ex-dir").value = cfg.exercises_dir || "";
    document.getElementById("set-delay").value = cfg.opponent_delay_ms ?? 800;
    document.getElementById("set-new-cap").value = cfg.new_per_day ?? 15;
    document.getElementById("set-unmarked-sideline").value = cfg.unmarked_sideline_mode || "retry";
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
    const rawRet = parseFloat(document.getElementById("set-fsrs-retention").value);
    const rawMaxIvl = parseInt(document.getElementById("set-fsrs-max-ivl").value, 10);
    const rawRelearn = parseInt(document.getElementById("set-fsrs-relearn").value, 10);
    const prev = this.state?.settings || {};
    const payload = {
      scid_dir: document.getElementById("set-scid-dir").value.trim(),
      exercises_dir: document.getElementById("set-ex-dir").value.trim(),
      opponent_delay_ms: Number.isNaN(rawDelay) ? 800 : Math.max(0, rawDelay),
      new_per_day: Number.isNaN(rawCap) ? 15 : Math.max(0, rawCap),
      unmarked_sideline_mode: document.getElementById("set-unmarked-sideline").value || "retry",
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
