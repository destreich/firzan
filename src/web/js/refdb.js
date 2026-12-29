/**
 * Firzan: reference databases on the Library page. Importing a big game collection, watching
 * how far it is, and updating or removing one.
 */

// 0 B, 400 B, 14 KB, 2.4 MB, 1.2 GB
function formatBytes(bytes) {
  if (bytes == null || !Number.isFinite(Number(bytes))) return "—";
  const n = Math.max(0, Number(bytes));
  if (n < 1000) return `${Math.round(n)} B`;
  if (n < 999_500) return `${Math.round(n / 1e3)} KB`;
  if (n < 999_500_000) return `${(n / 1e6).toFixed(n < 9_950_000 ? 1 : 0)} MB`;
  return `${(n / 1e9).toFixed(n < 9_995_000_000 ? 2 : 1)} GB`;
}

// 43 s, 2 min 05 s, 1 h 12 min
function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

mixinMethods(FirzanApp, class RefDbMethods {
  // The list and any import that is running (also one started before this window opened)
  async loadRefDbs() {
    try {
      this.refdb = await apiGet("/api/refdb");
    } catch {
      return;
    }
    this._renderRefDbs();
    this._watchImport();
  }

  _renderRefDbs() {
    this._renderImportBadge();
    const section = document.getElementById("refdb-section");
    if (section) section.innerHTML = this._refDbInnerHtml();
    document.getElementById("lib-meta").textContent = many(this._libraryCount(), "database");
  }

  // While an import runs, the Library badge in the sidebar shows how far it is
  _renderImportBadge() {
    const badge = document.getElementById("badge-dbs");
    const job = this.refdb?.import;
    const running = job?.state === "running";
    // Only then: a count of databases here would read as something waiting for you
    badge.textContent = running ? `${Math.floor(job.fraction * 100)}%` : "";
    badge.title = running ? `Importing ${job.name}` : "";
    badge.classList.toggle("hidden", !running);
  }

  // Once a second while an import runs
  _watchImport() {
    if (this._importTimer || this.refdb?.import?.state !== "running") return;
    const tick = async () => {
      this._importTimer = null;
      const before = this.refdb?.import;
      const fresh = await apiGet("/api/refdb").catch(() => null);
      if (fresh) this.refdb = fresh;
      const job = this.refdb?.import;
      if (job?.state === "running") {
        this._renderRefDbs();
        this._importTimer = setTimeout(tick, 1000);
        return;
      }
      if (job && before?.state === "running") {
        const db = this.refdb.databases.find((d) => d.id === job.id);
        if (job.state === "done" && db) {
          this.showToast(`${db.name}: ${db.games.toLocaleString("en-US")} games imported in ${formatDuration(job.elapsed)}`, "good", 7000);
        } else if (job.state === "failed") this.showToast(`Import failed: ${job.error}`, "bad", 9000);
      }
      this._renderRefDbs();
    };
    this._importTimer = setTimeout(tick, 1000);
  }

  // The one the Explorer looks positions up in (it falls back to the first in the list)
  _refDbInUse() {
    const usable = (this.refdb?.databases || []).filter((d) => !d.outdated);
    return usable.find((d) => d.id === this.state?.settings?.explorer?.db) || usable[0] || null;
  }

  _refDbInnerHtml() {
    const { title, use } = BOOK_KINDS.ref;
    const dbs = this.refdb?.databases || [];
    const job = this.refdb?.import;
    const running = job?.state === "running";
    const count = (n) => Number(n || 0).toLocaleString("en-US");
    const inUse = this._refDbInUse();
    const rows = dbs.map((d) => {
      const skipped = [["engine", "by engines"], ["custom_start", "from a custom position"], ["deleted", "deleted"],
        ["empty", "without moves"], ["unreadable", "unreadable"]]
        .filter(([k]) => d.skipped?.[k]).map(([k, label]) => `${count(d.skipped[k])} ${label}`).join(", ");
      const tag = d.outdated
        ? `<span class="db-issues" title="This version of the app stores databases differently. Update to use this one again.">Needs updating</span>`
        : (d === inUse ? `<span class="lib-used">Used in the Explorer</span>` : "") + (d.source_changed
          ? `<span class="db-delta" title="${escapeHtml(d.source)} has changed since this import.">New version found</span>` : "");
      return `<tr tabindex="0" data-refdb="${escapeHtml(d.id)}">
          <td class="lib-name" title="${escapeHtml(`From ${d.source}`)}"><strong>${escapeHtml(d.name)}</strong>${tag}</td>
          <td class="num"${skipped ? ` title="${escapeHtml(`Games left out: ${skipped}`)}"` : ""}>${count(d.games)}</td>
          <td class="num">${formatBytes(d.size)}</td>
          <td class="num is-muted lib-date" title="${escapeHtml(`${formatTimestamp(d.imported)}, took ${formatDuration(d.seconds)}`)}">${escapeHtml(formatRelativeTime(d.imported))}</td>
          <td class="num"><button type="button" class="row-menu-btn" data-lib-menu aria-label="More for ${escapeHtml(d.name)}" title="More">⋯</button></td>
        </tr>`;
    }).join("");
    return `<div class="lib-head"><h2>${title}</h2><small>${use}</small>
        <button type="button" class="btn btn-ghost btn-xs local-only" data-lib-add="ref" ${running ? "disabled" : ""}>+ Import</button></div>
      ${running ? this._importHtml(job) : ""}
      ${dbs.length ? `<table class="lib-table"><colgroup><col><col class="lib-col-num is-wide"><col class="lib-col-num"><col class="lib-col-date"><col class="lib-col-menu"></colgroup>
        <thead><tr><th>Name</th><th class="num">Games</th><th class="num">Size</th><th class="num lib-date">Imported</th><th></th></tr></thead>
        <tbody>${rows}</tbody></table>` : running ? "" : `<div class="db-empty">Nothing imported yet. Lumbra's Gigabase is a good free one.</div>`}`;
  }

  _refDbMenu(id) {
    const db = this.refdb.databases.find((d) => d.id === id);
    const running = this.refdb.import?.state === "running";
    return [
      ["Open in the Explorer", () => this._exploreRefDb(id)],
      db !== this._refDbInUse() && !db.outdated && ["Use in the Explorer", () => this._useRefDb(id)],
      ...(SCID_REMOTE ? [] : [
        ["Rename…", () => this._renameDialog(db.name, async (name) => {
          if (!name) throw new Error("Give the database a name");
          this.refdb = await apiPost("/api/refdb/rename", { id, name });
          this._renderRefDbs();
        })],
        !running && [db.source_changed ? "Update to the new version" : "Update from a file…", () => this._importRefDb(db)],
        !running && null,
        !running && ["Remove", () => this._removeRefDb(db), true],
      ]),
    ].filter((x) => x !== false);
  }

  _useRefDb(id) {
    const explorer = { ...this.state.settings.explorer, db: id };
    this.state.settings.explorer = explorer;
    if (this.xp) this.xp.db = id;
    apiPost("/api/settings", { explorer }).catch(() => {});
    this._renderRefDbs();
  }

  _exploreRefDb(id) {
    if (!this.refdb.databases.find((d) => d.id === id)?.outdated) this._useRefDb(id);
    this.showPage("explorer");
  }

  _importHtml(job) {
    const pct = Math.floor(job.fraction * 100);
    const count = (n) => n.toLocaleString("en-US");
    const gb = (n) => (n / 1e9).toFixed(job.total < 1e8 ? 3 : 2);
    const stage = job.cancelling ? "Cancelling…"
      : job.stage === "read" ? `Reading games: ${job.unit === "bytes" ? `${gb(job.done)} of ${gb(job.total)} GB` : `${count(job.done)} of ${count(job.total)}`}`
        : job.stage === "index" ? "Building the position index" : "Getting ready…";
    const left = job.remaining == null ? "" : ` · about ${formatDuration(Math.max(1, job.remaining))} left`;
    return `<div class="refdb-import" role="status">
            <div class="refdb-import-head"><strong>${job.replace ? "Updating" : "Importing"} ${escapeHtml(job.name)}</strong><span class="refdb-pct">${pct}%</span></div>
            <div class="refdb-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Import progress"><i style="width:${(job.fraction * 100).toFixed(1)}%"></i></div>
            <div class="refdb-import-foot"><span>${stage}</span><span>${formatDuration(job.elapsed)} so far${left}</span>
              <button type="button" class="btn btn-ghost btn-xs" data-refdb-cancel ${job.cancelling ? "disabled" : ""} title="Stop, and delete what was imported so far.">Cancel</button></div>
          </div>`;
  }

  async _refDbRequest(work) {
    try {
      this.refdb = (await work()) || this.refdb;
      this._renderRefDbs();
      this._watchImport();
    } catch (err) {
      this.showToast(err.message, "bad", 7000);
      this.loadRefDbs();
    }
  }

  // Import a file as a new database, or as the new version of `db`
  _importRefDb(db = null) {
    return this._refDbRequest(async () => {
      let source = db?.source_changed ? db.source : null;
      if (!source) {
        const from = db?.source || this.refdb?.databases[0]?.source;
        source = (await apiPost("/api/dialog/file", { kind: "games", initial: from ? from.replace(/[\\/][^\\/]*$/, "") : null })).path;
      }
      return source && apiPost("/api/refdb/import", { source, replace: db?.id ?? null });
    });
  }

  _cancelImport() {
    this.refdb.import.cancelling = true;
    this._renderRefDbs();
    this._refDbRequest(() => apiPost("/api/refdb/cancel").then(() => null));
  }

  _removeRefDb(db) {
    if (!window.confirm(`Remove ${db.name}?\n\nThis deletes the app's copy (${formatBytes(db.size)}). The original database isn't touched.`)) return;
    this._refDbRequest(() => apiPost("/api/refdb/remove", { id: db.id }));
  }
});
