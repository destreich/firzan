/**
 * SCID Drills: Databases page and the Settings modal.
 */

// Both tables on the Databases page share these widths so their columns line up
const DB_TABLE_COLS = `<colgroup>
  <col class="db-col-first"><col><col class="db-col-solved">
  <col class="db-col-count"><col class="db-col-count"><col class="db-col-count">
  <col class="db-col-synced">
</colgroup>`;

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
        // Started (reviewed at least once), as the Stats page counts it
        const solved = db.tried ?? db.solved ?? 0;
        const cards = (this.state?.exercises || []).filter((ex) => ex.db_name === db.name);
        const progHud = db.selected && cards.length ? hudAttrs(memoryHud(db.display_name || db.name, cards, "exercise"), `${solved}/${total} started`) : "";
        const progHtml = db.selected
          ? `${progBarHtml(memoryColors(cards))}<span class="${solved > 0 ? "val-strong" : "is-dim"}">${solved}/${total}</span>`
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
          <td title="${escapeHtml(this._dbNameTitle(db))}">
            <span class="kind-dot ex"></span><span class="src-name">${escapeHtml(db.display_name)}</span><button type="button" class="db-rename-btn" data-db-rename="${escapeHtml(db.name)}" data-db-kind="exercise" title="Change the display name in this app. The original file keeps its name." aria-label="Rename ${escapeHtml(db.display_name)}"><svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>${deltaHtml}
          </td>
          <td class="num" ${progHud}>${progHtml}</td>
          <td class="num ${db.selected && db.due > 0 ? "due-now" : "is-dim"}">${db.selected && db.due > 0 ? db.due : "·"}</td>
          <td class="num ${db.selected && db.new > 0 ? "due-new" : "is-dim"}">${db.selected && db.new > 0 ? db.new : "·"}</td>
          <td class="num ${db.selected && db.mastered > 0 ? "mastered" : "is-dim"}">${db.selected && db.mastered > 0 ? db.mastered : "·"}</td>
          <td class="num is-muted" title="${escapeHtml(formatTimestamp(db.last_synced))}">${escapeHtml(formatRelativeTime(db.last_synced))}</td>
        </tr>`;
      }).join("");

      exSectionHtml = `
        <section class="stats-sheet-section">
          <div class="stats-sheet-head">
            <span class="stats-sheet-title">Exercise databases</span>
            <span class="stats-sheet-meta">${selectedDbs.length} of ${dbs.length} active · ${totalEx} exercises</span>
          </div>
          <div class="stats-table-wrap db-table-wrap">
            <table class="stats-table db-table">
              ${DB_TABLE_COLS}
              <thead>
                <tr>
                  <th class="db-col-toggle">Sync</th>
                  <th>Database</th>
                  <th class="num" title="Reviewed at least once">Started</th>
                  <th class="num">Due</th>
                  <th class="num">New</th>
                  <th class="num">Mast</th>
                  <th class="num">Last synced</th>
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
        const solved = lines.filter((o) => o.status).length;
        const due = lines.filter((o) => o.state === "due").length;
        const nw = lines.filter((o) => o.state === "new").length;
        const mastered = lines.filter((o) => o.mastered).length;
        const label = r.display_name || String(r.name || "").replace(/_/g, " ");
        const sides = [...new Set(lines.map((o) => o.side).filter(Boolean))];
        return `<tr class="db-row">
          <td class="db-col-side">${escapeHtml(sides.join(" / ") || "—")}</td>
          <td title="${escapeHtml(this._dbNameTitle({ ...r, display_name: label }))}">
            <span class="kind-dot op"></span><span class="src-name">${escapeHtml(label)}</span><button type="button" class="db-rename-btn" data-db-rename="${escapeHtml(r.name)}" data-db-kind="repertoire" title="Change the display name in this app. The original file keeps its name." aria-label="Rename ${escapeHtml(label)}"><svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>${r.parse_issue_count > 0
              ? `<span class="db-issues" title="${escapeHtml(parseIssueTitle(r.parse_issue_count, r.parse_issues))}">⚠ ${r.parse_issue_count} unreadable</span>`
              : ""}
          </td>
          <td class="num" ${lines.length ? hudAttrs(memoryHud(label, lines, "line"), `${solved}/${total} started`) : ""}>${progBarHtml(memoryColors(lines))}<span class="${solved > 0 ? "val-strong" : "is-dim"}">${solved}/${total}</span></td>
          <td class="num ${due > 0 ? "due-now" : "is-dim"}">${due > 0 ? due : "·"}</td>
          <td class="num ${nw > 0 ? "due-new" : "is-dim"}">${nw > 0 ? nw : "·"}</td>
          <td class="num ${mastered > 0 ? "mastered" : "is-dim"}">${mastered > 0 ? mastered : "·"}</td>
          <td class="num is-muted" title="${escapeHtml(formatTimestamp(r.last_synced))}">${escapeHtml(formatRelativeTime(r.last_synced))}</td>
        </tr>`;
      }).join("");

      repSectionHtml = `
        <section class="stats-sheet-section db-rep-section">
          <div class="stats-sheet-head">
            <span class="stats-sheet-title">Opening repertoires</span>
            <span class="stats-sheet-meta">${reps.length} synced · ${totalLines} lines · ${escapeHtml(cfg.repertoire_dir || "")}</span>
          </div>
          <div class="stats-table-wrap db-table-wrap">
            <table class="stats-table db-table">
              ${DB_TABLE_COLS}
              <thead>
                <tr>
                  <th class="db-col-side" title="The side this repertoire is played from">Side</th>
                  <th>Repertoire</th>
                  <th class="num" title="Reviewed at least once">Started</th>
                  <th class="num">Due</th>
                  <th class="num">New</th>
                  <th class="num">Mast</th>
                  <th class="num">Last synced</th>
                </tr>
              </thead>
              <tbody>${repRows}</tbody>
            </table>
          </div>
        </section>
      `;
    }

    container.innerHTML = exSectionHtml + repSectionHtml + this._gameCollectionsHtml() + this._refDbSectionHtml() + this._lichessDbSectionHtml();

    document.getElementById("refdb-section").addEventListener("click", (e) => this._onRefDbClick(e));
    container.querySelectorAll("[data-db-toggle]").forEach((cb) => {
      cb.addEventListener("change", () => {
        this.updateDatabases({ action: "toggle", name: cb.dataset.dbToggle });
      });
    });
    container.querySelectorAll("[data-db-rename]").forEach((btn) => {
      btn.addEventListener("click", () => this._startDbRename(btn));
    });
    container.querySelector("[data-db-lichess-fetch]")?.addEventListener("click", () => this.triggerLichessFetch());
    container.querySelector("[data-db-lichess-scan]")?.addEventListener("click", () => this.triggerBlunderScan());
    container.querySelector("[data-db-lichess-stop]")?.addEventListener("click", () => this.stopBlunderScan());
    container.querySelector("[data-db-lichess-drill]")?.addEventListener("click", () => this.drillGameMistakes());
    container.querySelector("[data-db-lichess-settings]")?.addEventListener("click", () => this.openSettings("lichess"));
  }

  _lichessDbSectionHtml() {
    const lc = this.state?.lichess || {};
    const cfg = this.state?.settings || {};
    const who = lc.username || cfg.lichess_username || "";
    const fetching = lc.state === "fetching";
    let statusHtml;
    if (!lc.enabled) {
      statusHtml = `<span class="is-muted">Not configured — add your username to compare your Lichess games against your repertoires.</span>`;
    } else if (fetching) {
      statusHtml = `<span>Fetching games for <strong>${escapeHtml(who)}</strong>… ${lc.fetched || 0} so far</span>`;
    } else if (lc.state === "error") {
      statusHtml = `<span class="due-now">${escapeHtml(lc.error || "Fetch failed")}</span>`;
    } else {
      const months = cfg.lichess_months ?? 12;
      const period = months ? `last ${months} mo` : "all time";
      const when = lc.last_fetch ? formatRelativeTime(lc.last_fetch) : "Never";
      const bl = lc.blunders || {};
      let blPart = "";
      if (bl.enabled) {
        if (bl.state === "checking") {
          blPart = ` · checking blunders ${bl.done || 0}/${bl.total || 0}`;
        } else if (bl.state === "scanning") {
          blPart = ` · scanning ${bl.done || 0}/${bl.total || 0} (${bl.found || 0} blunders)`;
        } else {
          const bits = [];
          if (bl.cards) bits.push(`${bl.cards} blunder card${bl.cards === 1 ? "" : "s"}`);
          if (bl.unanalyzed) bits.push(`${bl.unanalyzed} unanalyzed`);
          if (bits.length) blPart = ` · ${bits.join(", ")}`;
        }
      }
      statusHtml = `<span><strong>${escapeHtml(who)}</strong> · ${lc.games ?? 0} games (${period}) · ${lc.in_book ?? 0} reached your repertoire${escapeHtml(blPart)} · synced ${escapeHtml(when)}</span>`;
    }
    const bl = lc.blunders || {};
    const scanning = bl.state === "scanning" || bl.state === "checking";
    const scanBtn = bl.enabled && (scanning || (bl.unanalyzed > 0 && bl.engine_available))
      ? (scanning
        ? `<button type="button" class="btn btn-warn btn-xs" title="Stop the engine scan and keep results from games already analyzed." data-db-lichess-stop>Stop scan</button>`
        : `<button type="button" class="btn btn-secondary btn-xs" data-db-lichess-scan title="Scan unanalyzed ${(bl.speeds || []).join("/")} games with Stockfish">Scan ${bl.unanalyzed} unanalyzed</button>`)
      : "";
    const drillBtn = bl.enabled && bl.cards > 0
      ? `<button type="button" class="btn btn-secondary btn-xs" title="Open your Game mistakes cards in Drills." data-db-lichess-drill>Game mistakes</button>`
      : "";
    return `
      <section class="stats-sheet-section db-rep-section">
        <div class="stats-sheet-head">
          <span class="stats-sheet-title">Your Lichess games</span>
          <span class="stats-sheet-meta">public export · read-only</span>
        </div>
        <div class="db-lichess-bar">
          <div class="db-lichess-status">${statusHtml}</div>
          <div class="db-lichess-actions">
            ${drillBtn}
            ${scanBtn}
            ${lc.enabled ? `<button type="button" class="btn btn-secondary btn-xs" title="Check Lichess for new games matching your import settings." data-db-lichess-fetch ${fetching ? "disabled" : ""}>${fetching ? "Fetching…" : "Fetch now"}</button>` : ""}
            <button type="button" class="btn btn-ghost btn-xs" title="Change the Lichess account, import filters and blunder settings." data-db-lichess-settings>Settings</button>
          </div>
        </div>
      </section>
    `;
  }

  // Master game collections (the Games page): played, annotated and the average best score
  _gameCollectionsHtml() {
    const cols = this.state?.game_collections || [];
    if (!cols.length) return "";
    const cfg = this.state?.settings || {};
    const totalGames = cols.reduce((acc, c) => acc + (c.game_count || 0), 0);
    const rows = cols.map((c) => {
      const total = c.game_count || 0;
      const played = c.played || 0;
      // The games you have played, by best score
      const scores = (this.state?.games || []).filter((g) => g.db_name === c.name)
        .map((g) => (g.attempts > 0 ? g.best_pct || 0 : -1)).sort((a, b) => b - a);
      const label = c.display_name || String(c.name || "").replace(/_/g, " ");
      const match = c.avg_best_pct === null || c.avg_best_pct === undefined ? null : Math.round(c.avg_best_pct);
      return `<tr class="db-row">
        <td></td>
        <td title="${escapeHtml(this._dbNameTitle({ ...c, display_name: label }))}">
          <span class="kind-dot game"></span><span class="src-name">${escapeHtml(label)}</span><button type="button" class="db-rename-btn" data-db-rename="${escapeHtml(c.name)}" data-db-kind="game" title="Change the display name in this app. The original file keeps its name." aria-label="Rename ${escapeHtml(label)}"><svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>${c.parse_issue_count > 0
            ? `<span class="db-issues" title="${escapeHtml(parseIssueTitle(c.parse_issue_count, c.parse_issues))}">⚠ ${c.parse_issue_count} unreadable</span>`
            : ""}
        </td>
        <td class="num" ${hudAttrs({
          title: label,
          badge: `${total} game${total === 1 ? "" : "s"}`,
          rows: [
            { k: "Played", v: `${played}` },
            ...(match === null ? [] : [{ k: "Average best score", v: `${match}%` }]),
          ],
          note: "One slice for each game, coloured by your best score.",
        }, `${played}/${total} played`)}>${progBarHtml(scores.map((s) => (s < 0 ? "" : gameScoreColor(s))))}<span class="${played > 0 ? "val-strong" : "is-dim"}">${played}/${total}</span></td>
        <td class="num">${total}</td>
        <td class="num ${c.annotated ? "" : "is-dim"}">${c.annotated || "·"}</td>
        <td class="num ${match === null ? "is-dim" : ""}" title="Average of each played game's best score">${match === null ? "·" : `${match}%`}</td>
        <td class="num is-muted" title="${escapeHtml(formatTimestamp(c.last_synced))}">${escapeHtml(formatRelativeTime(c.last_synced))}</td>
      </tr>`;
    }).join("");
    return `
      <section class="stats-sheet-section db-rep-section">
        <div class="stats-sheet-head">
          <span class="stats-sheet-title">Master games</span>
          <span class="stats-sheet-meta">${cols.length} synced · ${totalGames} games · ${escapeHtml(cfg.games_dir || "")}</span>
        </div>
        <div class="stats-table-wrap db-table-wrap">
          <table class="stats-table db-table">
            ${DB_TABLE_COLS}
            <thead>
              <tr>
                <th></th>
                <th>Collection</th>
                <th class="num">Played</th>
                <th class="num">Games</th>
                <th class="num" title="Games with comments on their moves">Notes</th>
                <th class="num" title="Average best score: points per move (the game move or one as good: 1, a decent alternative or the second try: ½)">Score</th>
                <th class="num">Last synced</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  _dbNameTitle(db) {
    const parts = [db.si5_path || db.display_name];
    if (db.default_display_name && db.default_display_name !== db.display_name) {
      parts.push(`Renamed from "${db.default_display_name}"`);
    }
    return parts.join("\n");
  }

  // Inline rename: the name turns into a text field. Enter or clicking away saves, Escape cancels,
  // and an empty name restores the one taken from the file name.
  _startDbRename(btn) {
    const cell = btn.closest("td");
    const nameEl = cell?.querySelector(".src-name");
    if (!nameEl || cell.querySelector(".db-rename-input")) return;
    const { dbRename: name, dbKind: kind } = btn.dataset;
    const before = nameEl.textContent;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "db-rename-input";
    input.value = before;
    input.maxLength = 80;
    input.placeholder = "Leave empty for the file's name";
    nameEl.replaceWith(input);
    btn.classList.add("hidden");
    input.focus();
    input.select();
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      const label = input.value.trim();
      if (!save || label === before) {
        input.replaceWith(nameEl);
        btn.classList.remove("hidden");
        return;
      }
      try {
        const st = await apiPost("/api/databases", { action: "rename", kind, name, display_name: label });
        this.applyServerState(st);
        this.rebuildQueueAndSelect();
      } catch (err) {
        this.showToast(`Could not rename: ${err.message}`, "bad");
        this.renderDatabases();
      }
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(true);
      else if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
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
    document.querySelector("#settings-modal .modal-body").scrollTop = 0;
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
    const modal = document.getElementById("settings-modal");
    if (modal.classList.contains("hidden")) this._settingsOpener = document.activeElement;
    this.setSettingsTab(initialTab);
    const pathDefaults = this.state?.path_defaults || {};
    for (const [id, key] of [
      ["set-scid-dir", "scid_dir"], ["set-ex-dir", "exercises_dir"], ["set-rep-dir", "repertoire_dir"],
      ["set-games-dir", "games_dir"],
    ]) {
      const inp = document.getElementById(id);
      if (inp && pathDefaults[key]) inp.placeholder = `Default: ${pathDefaults[key]}`;
    }
    document.getElementById("set-scid-dir").value = cfg.scid_dir || "";
    document.getElementById("set-ex-dir").value = cfg.exercises_dir || "";
    const repInp = document.getElementById("set-rep-dir");
    if (repInp) repInp.value = cfg.repertoire_dir || "";
    document.getElementById("set-games-dir").value = cfg.games_dir || "";
    const engineInp = document.getElementById("set-engine-path");
    engineInp.value = cfg.engine_path || "";
    const detected = this.state?.engine?.detected;
    engineInp.placeholder = detected ? `Found: ${detected}` : "Stockfish folder or .exe";
    document.getElementById("set-engine-think").value = cfg.engine_think || "normal";
    document.getElementById("set-engine-check-think").value = cfg.engine_check_think || "normal";
    const choices = this.state?.engine?.thread_choices || [1];
    const threadSel = document.getElementById("set-engine-threads");
    threadSel.innerHTML = choices.map((n) => `<option value="${n}">${n}</option>`).join("");
    threadSel.value = String(choices.includes(cfg.engine_threads) ? cfg.engine_threads : 1);
    document.getElementById("set-engine-strictness").value = cfg.engine_strictness || "normal";
    document.getElementById("set-delay").value = cfg.opponent_delay_ms ?? 800;
    document.getElementById("set-new-cap").value = cfg.new_per_day ?? 15;
    const opCapInp = document.getElementById("set-opening-new-cap");
    if (opCapInp) opCapInp.value = cfg.opening_new_per_day ?? 15;
    const opStartSel = document.getElementById("set-opening-start");
    if (opStartSel) opStartSel.value = cfg.opening_start_mode || "branch";
    const bTheme = cfg.board_theme || "encroissant";
    document.getElementById("set-board-theme").value = bTheme;
    document.getElementById("set-board-coords").value = cfg.board_coords || "inside";
    this._renderBoardSwatch(bTheme);
    const setSoundEn = document.getElementById("set-sound-enabled");
    const setSoundVol = document.getElementById("set-sound-volume");
    if (setSoundEn) setSoundEn.checked = cfg.sound_enabled !== false;
    if (setSoundVol) setSoundVol.value = String(cfg.sound_volume ?? 50);
    this._syncSettingsVolumeUi();
    document.getElementById("set-auto-reply").checked = cfg.auto_play_reply !== false;
    document.getElementById("set-game-auto-reply").checked = cfg.game_auto_reply === true;
    document.getElementById("set-opening-learn").checked = cfg.opening_learn_new !== false;
    document.getElementById("set-fsrs-retention").value = Math.round((cfg.fsrs_retention ?? 0.90) * 100);
    document.getElementById("set-fsrs-max-ivl").value = cfg.fsrs_max_interval ?? 365;
    document.getElementById("set-fsrs-relearn").value = cfg.fsrs_relearn_minutes ?? 10;
    document.getElementById("set-fsrs-fuzz").checked = cfg.fsrs_enable_fuzz !== false;
    document.getElementById("set-marker").value = cfg.marker_pattern || DEFAULT_MARKER_PATTERN;
    document.getElementById("set-auto-sync").checked = cfg.auto_sync_on_startup !== false;
    document.getElementById("set-auto-import").checked = cfg.auto_import_new_dbs !== false;
    document.getElementById("set-lichess-user").value = cfg.lichess_username || "";
    document.getElementById("set-lichess-months").value = String(cfg.lichess_months ?? 12);
    const speeds = cfg.lichess_speeds || ["blitz", "rapid", "classical"];
    document.querySelectorAll("[data-lichess-speed]").forEach((cb) => {
      cb.checked = speeds.includes(cb.dataset.lichessSpeed);
    });
    document.getElementById("set-lichess-rated").checked = cfg.lichess_rated_only !== false;
    document.getElementById("set-lichess-blunders").checked = cfg.lichess_blunders_enabled !== false;
    const blSpeeds = cfg.lichess_blunder_speeds || ["rapid", "classical"];
    document.querySelectorAll("[data-lichess-blunder-speed]").forEach((cb) => {
      cb.checked = blSpeeds.includes(cb.dataset.lichessBlunderSpeed);
    });
    this._renderLichessHint();
    document.getElementById("set-run-bg").checked = !!cfg.run_in_background;
    document.getElementById("set-autostart").checked = !!cfg.start_with_windows;
    document.getElementById("set-remote").checked = !!cfg.remote_access;
    document.getElementById("set-remote-port").value = cfg.remote_port ?? 8765;
    for (const id of ["set-run-bg", "set-remote"]) document.getElementById(id).onchange = () => this._renderDevices();
    document.getElementById("btn-copy-remote").onclick = () => {
      const url = document.getElementById("remote-url").textContent;
      navigator.clipboard?.writeText(url).then(() => this.showToast("Address copied.", "good"), () => {});
    };
    this._renderDevices();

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
    const engineHint = document.getElementById("engine-hint");
    const enginePath = this.state?.engine?.path;
    if (enginePath) {
      engineHint.innerHTML = `<span class="hint-inline">${ICONS.resGood}<span>Using ${escapeHtml(enginePath)}</span></span>`;
      engineHint.className = "field-hint ok";
    } else {
      engineHint.innerHTML = `<span class="hint-inline">${ICONS.resBad}<span>${cfg.engine_path
        ? "No Stockfish there (the file's name must start with “stockfish”)"
        : "Stockfish not found: only the game move counts on the Games page"}</span></span>`;
      engineHint.className = "field-hint err";
    }
    this._renderTrainingSettings();
    modal.classList.remove("hidden");
    this._settingsSnapshot = this._readSettingsForm();
    this._watchRemoteStatus();
    (modal.querySelector(".settings-tab.active, [role=tab][aria-selected=true]") || modal.querySelector("button")).focus();
  }

  // Every field's current value, to tell whether the form has unsaved edits
  _readSettingsForm() {
    const fields = document.querySelectorAll("#settings-modal input, #settings-modal select");
    return JSON.stringify([...fields].filter(f=>f.type!=="search").map((f) => (f.type === "checkbox" ? f.checked : f.value)));
  }

  // Backdrop click / Escape: close, but confirm first when there are unsaved edits.
  // Cancel and the X button discard without asking.
  requestCloseSettings() {
    const dirty = this._readSettingsForm() !== this._settingsSnapshot;
    if (dirty && !window.confirm("Discard your unsaved settings changes?")) return;
    this.closeSettings();
  }

  closeSettings() {
    document.getElementById("settings-modal").classList.add("hidden");
    const opener = this._settingsOpener;
    this._settingsOpener = null;
    if (opener?.isConnected) opener.focus();
  }

  // Tab and Shift+Tab stay inside the open Settings dialog
  _trapSettingsFocus(e) {
    const card = document.querySelector("#settings-modal .modal-card");
    const items = [...card.querySelectorAll("button, input, select, textarea, a[href], [tabindex]")]
      .filter((el) => !el.disabled && el.tabIndex >= 0 && el.checkVisibility());
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const inside = card.contains(document.activeElement);
    if (e.shiftKey && (!inside || document.activeElement === first)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
      e.preventDefault();
      first.focus();
    }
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

  // This PC & Your Other Devices: what can be changed here, and how to reach the app from elsewhere
  _renderDevices() {
    const d = this.state?.desktop || {};
    const r = d.remote || {};
    const runBg = document.getElementById("set-run-bg");
    const auto = document.getElementById("set-autostart");
    const rem = document.getElementById("set-remote");
    const port = document.getElementById("set-remote-port");
    const hint = document.getElementById("remote-hint");
    const addr = document.getElementById("remote-address");
    if (SCID_REMOTE) {
      for (const el of [runBg, auto, rem, port]) el.disabled = true;
      addr.classList.add("hidden");
      hint.className = "field-hint";
      hint.textContent = `You're using SCID Drills from another device: these are set on the PC that runs it (${location.host}).`;
      return;
    }
    runBg.disabled = !d.tray_available;
    if (!runBg.checked) auto.checked = false;
    auto.disabled = !d.autostart_available || !runBg.checked;
    port.disabled = !rem.checked;
    const on = rem.checked && r.enabled && r.state === "on";
    addr.classList.toggle("hidden", !on);
    const urlEl = document.getElementById("remote-url");
    urlEl.textContent = on ? r.url : "";
    urlEl.title = on ? `Or by its address: ${r.ip_url}` : "";
    let msg;
    let cls = "field-hint";
    if (!rem.checked) {
      msg = "Serves the app on this PC's Tailscale address only: your devices signed in to your Tailscale account " +
        "can open it, nothing else can. While it's on, this PC doesn't go to sleep.";
    } else if (!r.enabled) {
      msg = "Save to start.";
    } else if (r.state === "on") {
      msg = "Open this address in a browser on your laptop, signed in to the same Tailscale account.";
    } else if (r.state === "waiting" || r.state === "error") {
      msg = r.state === "waiting" ? `${r.error} Waiting for Tailscale…` : r.error;
      cls += " err";
    } else {
      msg = "Starting…";
    }
    if (rem.checked && !runBg.checked && d.tray_available) {
      msg += " Turn on Keep running in the background so it stays available after you close this window.";
    }
    hint.className = cls;
    hint.textContent = msg;
  }

  // While Settings is open on this PC, keep the Tailscale status current
  _watchRemoteStatus() {
    clearTimeout(this._remoteTimer);
    if (SCID_REMOTE || document.getElementById("settings-modal").classList.contains("hidden")) return;
    this._remoteTimer = setTimeout(async () => {
      const d = await apiGet("/api/desktop/status").catch(() => null);
      if (d && this.state) {
        this.state.desktop = d;
        this._renderDevices();
      }
      this._watchRemoteStatus();
    }, 3000);
  }

  // Just turned on: say where to open the app once Tailscale answers (or why it can't yet)
  async _announceRemote() {
    for (let i = 0; i < 20; i++) {
      const d = await apiGet("/api/desktop/status").catch(() => null);
      const r = d?.remote;
      if (d && this.state) this.state.desktop = d;
      if (r?.state === "on") {
        this.showToast(`On your laptop, open ${r.url}`, "good");
        return;
      }
      if (r?.state === "waiting" || r?.state === "error") {
        this.showToast(r.state === "waiting" ? `${r.error} Waiting for Tailscale…` : r.error, "bad");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  // Under the Lichess fields: what was fetched, or what went wrong
  _renderLichessHint() {
    const hint = document.getElementById("lichess-hint");
    if (!hint) return;
    const lc = this.state?.lichess || {};
    const base = "Your games are fetched with each sync (public games only; no password or token). " +
      "The Openings and Stats pages then show which lines you reach.";
    hint.className = "field-hint";
    if (!lc.enabled) {
      hint.textContent = base;
    } else if (lc.state === "error") {
      hint.textContent = lc.error;
      hint.className = "field-hint err";
    } else if (lc.state === "fetching") {
      hint.textContent = `Fetching your games from Lichess… ${lc.fetched || 0} so far`;
    } else {
      const when = lc.last_fetch ? ` · last fetched ${formatRelativeTime(lc.last_fetch)}` : "";
      hint.textContent = `${lc.games ?? 0} games in the period, ${lc.in_book ?? 0} of them reached your repertoire${when}`;
    }
  }

  // Every number field must be filled in and within its min/max. Shows the browser's message on the
  // first bad field (switching to its tab) and returns false.
  _validateSettingsForm() {
    const user = document.getElementById("set-lichess-user");
    user.value = user.value.trim();
    user.setCustomValidity(user.validity.patternMismatch
      ? "A Lichess username has 2 to 30 letters, digits, hyphens or underscores." : "");
    if (!user.checkValidity()) {
      this.setSettingsTab("lichess");
      user.addEventListener("input", () => user.setCustomValidity(""), { once: true });
      user.focus();
      user.reportValidity();
      return false;
    }
    for (const inp of document.querySelectorAll('#settings-modal input[type="number"]')) {
      inp.setCustomValidity("");
      const v = inp.valueAsNumber;
      const lo = parseFloat(inp.min);
      const hi = parseFloat(inp.max);
      let msg = "";
      if (inp.value.trim() === "" || Number.isNaN(v)) msg = `Enter a number from ${inp.min} to ${inp.max}.`;
      else if (v < lo || v > hi) msg = `Must be from ${inp.min} to ${inp.max}.`;
      if (!msg) continue;
      const panel = inp.closest("[data-settings-panel]");
      if (panel) this.setSettingsTab(panel.dataset.settingsPanel);
      inp.closest(".pref-setting")?.classList.remove("hidden");
      inp.setCustomValidity(msg);
      inp.addEventListener("input", () => inp.setCustomValidity(""), { once: true });
      inp.focus();
      inp.reportValidity();
      return false;
    }
    return true;
  }

  async saveSettings() {
    if (!this._validateSettingsForm()) return;
    const rawDelay = parseInt(document.getElementById("set-delay").value, 10);
    const rawCap = parseInt(document.getElementById("set-new-cap").value, 10);
    const rawOpCap = parseInt(document.getElementById("set-opening-new-cap")?.value, 10);
    const rawRet = parseFloat(document.getElementById("set-fsrs-retention").value);
    const rawMaxIvl = parseInt(document.getElementById("set-fsrs-max-ivl").value, 10);
    const rawRelearn = parseInt(document.getElementById("set-fsrs-relearn").value, 10);
    const prev = this.state?.settings || {};
    const payload = {
      training:this._readTrainingSettings(),
      scid_dir: document.getElementById("set-scid-dir").value.trim(),
      exercises_dir: document.getElementById("set-ex-dir").value.trim(),
      repertoire_dir: document.getElementById("set-rep-dir")?.value.trim() || "",
      games_dir: document.getElementById("set-games-dir").value.trim(),
      engine_path: document.getElementById("set-engine-path").value.trim(),
      engine_think: document.getElementById("set-engine-think").value || "normal",
      engine_check_think: document.getElementById("set-engine-check-think").value || "normal",
      engine_threads: parseInt(document.getElementById("set-engine-threads").value, 10) || 1,
      engine_strictness: document.getElementById("set-engine-strictness").value || "normal",
      opponent_delay_ms: Number.isNaN(rawDelay) ? 800 : Math.max(0, rawDelay),
      new_per_day: Number.isNaN(rawCap) ? 15 : Math.max(0, rawCap),
      opening_new_per_day: Number.isNaN(rawOpCap) ? 15 : Math.max(0, rawOpCap),
      opening_start_mode: document.getElementById("set-opening-start")?.value || "branch",
      ui_scale: parseFloat(document.getElementById("set-ui-scale").value) || 1.0,
      board_theme: document.getElementById("set-board-theme").value || "encroissant",
      board_coords: document.getElementById("set-board-coords").value || "inside",
      sound_enabled: document.getElementById("set-sound-enabled")?.checked ?? (prev.sound_enabled !== false),
      sound_volume: (() => {
        const raw = parseInt(document.getElementById("set-sound-volume")?.value, 10);
        return Number.isNaN(raw) ? (prev.sound_volume ?? 50) : Math.max(0, Math.min(100, raw));
      })(),
      auto_play_reply: document.getElementById("set-auto-reply").checked,
      game_auto_reply: document.getElementById("set-game-auto-reply").checked,
      opening_learn_new: document.getElementById("set-opening-learn").checked,
      fsrs_retention: Number.isNaN(rawRet) ? 0.90 : rawRet / 100.0,
      fsrs_max_interval: Number.isNaN(rawMaxIvl) ? 365 : rawMaxIvl,
      fsrs_relearn_minutes: Number.isNaN(rawRelearn) ? 10 : rawRelearn,
      fsrs_enable_fuzz: document.getElementById("set-fsrs-fuzz").checked,
      marker_pattern: document.getElementById("set-marker").value.trim() || DEFAULT_MARKER_PATTERN,
      auto_sync_on_startup: document.getElementById("set-auto-sync").checked,
      auto_import_new_dbs: document.getElementById("set-auto-import").checked,
      lichess_username: document.getElementById("set-lichess-user").value.trim(),
      lichess_months: parseInt(document.getElementById("set-lichess-months").value, 10) || 0,
      lichess_speeds: [...document.querySelectorAll("[data-lichess-speed]")]
        .filter((cb) => cb.checked).map((cb) => cb.dataset.lichessSpeed),
      lichess_rated_only: document.getElementById("set-lichess-rated").checked,
      lichess_blunders_enabled: document.getElementById("set-lichess-blunders").checked,
      lichess_blunder_speeds: [...document.querySelectorAll("[data-lichess-blunder-speed]")]
        .filter((cb) => cb.checked).map((cb) => cb.dataset.lichessBlunderSpeed),
    };
    if (SCID_REMOTE) {
      // Zoom belongs to this device (see applyUiScale)
      localUiScale(payload.ui_scale);
      delete payload.ui_scale;
    } else {
      Object.assign(payload, {
        run_in_background: document.getElementById("set-run-bg").checked,
        start_with_windows: document.getElementById("set-autostart").checked,
        remote_access: document.getElementById("set-remote").checked,
        remote_port: parseInt(document.getElementById("set-remote-port").value, 10) || 8765,
      });
    }
    const remoteTurnedOn = !!payload.remote_access && !prev.remote_access;
    const needsSync = (
      payload.scid_dir !== (prev.scid_dir || "") ||
      payload.exercises_dir !== (prev.exercises_dir || "") ||
      payload.repertoire_dir !== (prev.repertoire_dir || "") ||
      payload.games_dir !== (prev.games_dir || "") ||
      payload.marker_pattern !== (prev.marker_pattern || DEFAULT_MARKER_PATTERN) ||
      payload.auto_import_new_dbs !== (prev.auto_import_new_dbs !== false)
    );
    this.closeSettings();
    if (needsSync) this.setSyncBusy(true);
    try {
      const st = await apiPost("/api/settings", payload);
      this.applyServerState(st);
      this.rebuildQueueAndSelect();
      if (this.activePage === "stats") this.loadStats();
      this._watchLichessFetch();
      this.showToast(needsSync ? "Settings saved & databases synced." : "Settings saved.", "good");
      if (remoteTurnedOn) this._announceRemote();
    } catch (err) {
      this.showToast(`Failed to save settings: ${err.message}`, "bad");
    } finally {
      if (needsSync) this.setSyncBusy(false);
    }
  }
});
