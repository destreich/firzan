/**
 * SCID Drills: the Settings modal, and the Library page's Lichess section.
 */

// How deep Stockfish looks: [the box, the setting, the choices]
const ENGINE_DEPTHS = [
  ["set-engine-check-depth", "engine_check_depth", [12, 14, 16, 18, 20, 22]],
  ["set-engine-depth", "engine_depth", [14, 16, 18, 20, 22, 24]],
  ["set-engine-live-depth", "engine_live_depth", [20, 22, 24, 26, 28, 30, 35]],
];

mixinMethods(ScidDrillsApp, class SettingsMethods {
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
        ? `<button type="button" class="btn btn-warn btn-xs" title="Stop the engine scan and keep results from games already analyzed." data-lichess="stop">Stop scan</button>`
        : `<button type="button" class="btn btn-secondary btn-xs" data-lichess="scan" title="Scan unanalyzed ${(bl.speeds || []).join("/")} games with Stockfish">Scan ${bl.unanalyzed} unanalyzed</button>`)
      : "";
    const drillBtn = bl.enabled && bl.cards > 0
      ? `<button type="button" class="btn btn-secondary btn-xs" title="Open your Game mistakes cards in Drills." data-lichess="drill">Game mistakes</button>`
      : "";
    return `
      <section class="lib-section">
        <div class="lib-head"><h2>Lichess games</h2><small>Used on the Openings, Stats and Explorer pages, and for your blunder cards</small></div>
        <div class="db-lichess-bar">
          <div class="db-lichess-status">${statusHtml}</div>
          <div class="db-lichess-actions">
            ${drillBtn}
            ${scanBtn}
            ${lc.enabled ? `<button type="button" class="btn btn-secondary btn-xs" title="Check Lichess for new games matching your import settings." data-lichess="fetch" ${fetching ? "disabled" : ""}>${fetching ? "Fetching…" : "Fetch now"}</button>` : ""}
            <button type="button" class="btn btn-ghost btn-xs" title="Change the Lichess account, import filters and blunder settings." data-lichess="settings">Settings</button>
          </div>
        </div>
      </section>
    `;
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
    for (const [id, key, depths] of ENGINE_DEPTHS) {
      const all = depths.includes(cfg[key]) ? depths : [...depths, cfg[key]].sort((a, b) => a - b);
      const sel = document.getElementById(id);
      sel.innerHTML = all.map((n) => `<option value="${n}">Depth ${n}</option>`).join("");
      sel.value = String(cfg[key]);
    }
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
        : "Stockfish not found: only the game move counts in Guess the Move"}</span></span>`;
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
      ...Object.fromEntries(ENGINE_DEPTHS.map(([id, key]) => [key, Number(document.getElementById(id).value)])),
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
