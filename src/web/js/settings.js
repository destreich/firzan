/**
 * SCID Drills: Databases page and the Settings modal.
 */

mixinMethods(ScidDrillsApp, class SettingsMethods {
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
});
