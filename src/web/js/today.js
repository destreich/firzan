/* Training helpers: daily limits, Smart review scoring, ungraded practice, and training preferences. */
mixinMethods(ScidDrillsApp, class Today {
  _initToday() {
    setInterval(() => {
      const clock = document.getElementById("thinking-clock");
      if (clock && this.study) clock.textContent = this._duration((Date.now() - this.study.started) / 1000);
    }, 1000);
  }

  _duration(sec) {
    const n = Math.max(0, Math.floor(sec));
    return Math.floor(n / 60) + "m " + String(n % 60).padStart(2, "0") + "s";
  }

  _kind(row) { return row.personal ? "personal" : row.kind; }

  // New cards of a kind allowed today: your limit, or the suggested one when it applies and is lower
  _newAllowed(kind) {
    const limit = this.state?.training?.limits?.[kind];
    if (!limit) return 0;
    const cap = kind === "exercise" ? this.state.settings.new_per_day :
      kind === "opening" ? this.state.settings.opening_new_per_day : limit.cap;
    return this._training().adaptive ? Math.min(cap, limit.recommended) : cap;
  }

  _left(kind) {
    const started = this.state?.training?.limits?.[kind]?.started || 0;
    return Math.max(0, this._newAllowed(kind) - started);
  }

  // How strongly your Lichess games point at an opening line: positions where you left the
  // repertoire in it (more for ones marked as a priority, recent and often-repeated ones weigh
  // more). 0 for lines your games never went wrong on, and for book exercises.
  _lichessPriority(row) {
    if (row.kind !== "opening") return 0;
    const inbox = this.state.training?.inbox;
    if (!inbox?.length) return 0;
    const score = inbox.filter(r => r.source === row.id && !["dismiss", "intentional"].includes(r.decision))
      .reduce((n, r) => n + (r.decision === "priority" ? 100 : 10) + r.weight * r.count / Math.max(1, r.exposure), 0);
    return Math.min(200, Math.round(score));
  }

  _findRow(id) { return [...this.state.exercises, ...this.state.openings].find(e => e.id === id); }

  async _practice(id, ply = null) {
    const row = this._findRow(id);
    if (!row) return;
    this.showPage(row.kind === "opening" ? "openings" : "drills", true);
    this.filtered = this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();
    if (ply == null) {
      this._practicePly = null;
    } else {
      const startsBlack = row.kind === "opening" && row.fen.split(" ")[1] === "b";
      const first = (row.side === "Black") === startsBlack ? 0 : 1;
      this._practicePly = row.kind === "opening" && ply % 2 !== first ? row.branch_ply : ply;
    }
    this._practiceUngraded = true;
    await this.loadExercise(row);
    this._practicePly = null;
    this._practiceUngraded = false;
  }

  _openSource() {
    const id = this.currentDetail.source_id;
    this._practicePosition(id, this.currentDetail.fen);
  }

  _practicePosition(id, position) {
    const row = this._findRow(id);
    if (!row) return;
    const fen = position.split(" ").slice(0, 4).join(" ");
    const page = this.activePage;
    apiGet("/api/" + row.kind + "/" + encodeURIComponent(id)).then(detail => {
      if (this.activePage !== page) return;
      let n = detail.tree;
      while (n && n.fen.split(" ").slice(0, 4).join(" ") !== fen) n = getMainlineChild(n);
      this._practice(id, n?.ply || 0);
    }).catch(err => this.showToast(err.message, "bad"));
  }
});

mixinMethods(ScidDrillsApp, class TrainingPreferences {
  _renderTrainingSettings() {
    const cfg = this._training();
    const books = new Map(this.state.exercises.filter(r => !r.personal).map(r => [r.db_name, r.db_label]));
    const select = (key, val, choices) => `<select aria-label="${key}" data-rule="${key}">${Object.entries(choices).map(([k, label]) =>
      `<option value="${k}" ${k === val ? "selected" : ""}>${label}</option>`).join("")}</select>`;
    const panel = document.getElementById("settings-modal");
    panel.querySelectorAll("[data-pref]").forEach(el => {
      const key = el.dataset.pref;
      if (el.type === "checkbox") {
        el.checked = key.startsWith("speed-")
          ? cfg.speeds.includes(key.slice(6))
          : (key === "stop_decisive" ? cfg[key] !== false : Boolean(cfg[key]));
      } else el.value = cfg[key];
    });
    const list = document.getElementById("training-options");
    list.innerHTML = `<div class="book-head"><span>Book</span><span>Grading</span><span>Sidelines</span><span>Equal moves</span></div>` +
      [...books].sort(([a], [b]) => Number(!!cfg.books[b]) - Number(!!cfg.books[a])).map(([key, label]) => {
        const rule = cfg.books[key] || {};
        const sideline = rule.sideline || (rule.alternative === "author" ? "miss" : "retry");
        return `<div class="book-head" data-book-rule="${escapeHtml(key)}"><b>${escapeHtml(label)}</b>
        ${select("grade", rule.grade, { hybrid: "Hybrid", first: "First move", strict: "Strict" })}
        ${select("sideline", sideline, { retry: "Retry", marked: "Retry if !", miss: "Miss" })}
        ${select("alternative", rule.alternative, { retry: "Retry", retry_first: "Retry 1st, accept later", accept: "Accept", author: "Miss" })}</div>`;
      }).join("");
    const search = document.getElementById("book-search");
    search.value = "";
    search.oninput = () => list.querySelectorAll("[data-book-rule]").forEach(row => {
      row.classList.toggle("hidden", !row.querySelector("b").textContent.toLowerCase().includes(search.value.trim().toLowerCase()));
    });
    const start = document.getElementById("set-opening-start");
    const preview = () => {
      const value = selector => Number(panel.querySelector(selector).value) || 0;
      const bookCap = value("#set-new-cap"), personal = value('[data-pref="personal"]');
      document.getElementById("limits-preview").textContent =
        `Drills · up to ${bookCap} book + ${personal} personal. Including openings · up to ${bookCap + personal + value("#set-opening-new-cap")} new cards per day.`;
      panel.querySelector('[data-pref="full"]').closest("label").classList.toggle("hidden", start.value === "start");
    };
    // Opening priorities can only use the speeds you import
    const syncPrioritySpeeds = () => panel.querySelectorAll('[data-pref^="speed-"]').forEach((box) => {
      const speed = box.dataset.pref.slice(6);
      const imported = panel.querySelector(`[data-lichess-speed="${speed}"]`)?.checked !== false;
      box.disabled = !imported;
      box.closest("label").classList.toggle("is-disabled", !imported);
      box.closest("label").title = imported ? "" : `Import ${speed} games above to use them here.`;
    });
    panel.oninput = () => { preview(); syncPrioritySpeeds(); };
    preview();
    syncPrioritySpeeds();
  }

  _readTrainingSettings() {
    const cfg = structuredClone(this._training());
    cfg.speeds = [];
    document.querySelectorAll("#settings-modal [data-pref]").forEach(el => {
      const k = el.dataset.pref;
      if (k.startsWith("speed-")) {
        if (el.checked) cfg.speeds.push(k.slice(6));
      } else cfg[k] = el.type === "checkbox" ? el.checked : el.type === "number" ? Number(el.value) : el.value;
    });
    document.querySelectorAll("[data-book-rule]").forEach(el => {
      cfg.books[el.dataset.bookRule] = Object.fromEntries([...el.querySelectorAll("select")].map(s => [s.dataset.rule, s.value]));
    });
    return cfg;
  }
});
