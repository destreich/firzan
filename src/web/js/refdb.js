/**
 * SCID Drills: reference databases on the Sources page. Importing a big game collection, watching
 * how far it is, and updating or removing one.
 */

// 43 s, 2 min 05 s, 1 h 12 min
function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

mixinMethods(ScidDrillsApp, class RefDbMethods {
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
  }

  // While an import runs, the Sources badge in the sidebar shows how far it is
  _renderImportBadge() {
    const badge = document.getElementById("badge-dbs");
    const job = this.refdb?.import;
    const running = job?.state === "running";
    const idle = this._sourcesBadge || { text: "", title: "", hidden: true };
    badge.textContent = running ? `${Math.floor(job.fraction * 100)}%` : idle.text;
    badge.title = running ? `Importing ${job.name}` : idle.title;
    badge.classList.toggle("hidden", !running && idle.hidden);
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

  _refDbSectionHtml() {
    return `<section class="stats-sheet-section" id="refdb-section">${this._refDbInnerHtml()}</section>`;
  }

  _refDbInnerHtml() {
    const dbs = this.refdb?.databases || [];
    const job = this.refdb?.import;
    const running = job?.state === "running";
    const count = (n) => Number(n || 0).toLocaleString("en-US");
    const rows = dbs.map((d) => {
      const skipped = [["engine", "by engines"], ["custom_start", "from a custom position"], ["deleted", "deleted"],
        ["empty", "without moves"], ["unreadable", "unreadable"]]
        .filter(([k]) => d.skipped?.[k]).map(([k, label]) => `${count(d.skipped[k])} ${label}`).join(", ");
      const tag = d.outdated
        ? `<span class="db-issues" title="This version of the app stores databases differently. Update to use this one again.">Needs updating</span>`
        : d.source_changed
          ? `<span class="db-delta" title="${escapeHtml(d.source)} has changed since this import.">New version found</span>`
          : "";
      return `<tr class="db-row">
          <td title="${escapeHtml(d.source)}"><span class="kind-dot game"></span><span class="src-name">${escapeHtml(d.name)}</span>${tag}</td>
          <td class="num"${skipped ? ` title="${escapeHtml(`Games left out: ${skipped}`)}"` : ""}>${count(d.games)}</td>
          <td class="num">${(d.size / 1e9).toFixed(d.size < 1e8 ? 2 : 1)} GB</td>
          <td class="num is-muted" title="${escapeHtml(`${formatTimestamp(d.imported)}, took ${formatDuration(d.seconds)}`)}">${escapeHtml(formatRelativeTime(d.imported))}</td>
          <td class="refdb-actions local-only">
            <button type="button" class="btn btn-secondary btn-xs" data-refdb-update="${escapeHtml(d.id)}" ${running ? "disabled" : ""} title="${d.source_changed ? "Import the new version. This one stays in use until it's done." : "Choose the new version of this database. This one stays in use until the import is done."}">Update${d.source_changed ? "" : "…"}</button>
            <button type="button" class="btn btn-ghost btn-xs" data-refdb-remove="${escapeHtml(d.id)}" ${running && job.replace === d.id ? "disabled" : ""} title="Delete the app's copy. The original database isn't touched.">Remove</button>
          </td>
        </tr>`;
    }).join("");
    return `
          <div class="stats-sheet-head">
            <span class="stats-sheet-title">Reference databases</span>
            <span class="stats-sheet-meta">${dbs.length ? `${dbs.length} imported` : "Big game collections, such as Lumbra's Gigabase"}</span>
            <button type="button" class="btn btn-secondary btn-xs local-only refdb-add" data-refdb-add ${running ? "disabled" : ""} title="Import a PGN file or a SCID 5 database into the app. The original is only read.">Add database…</button>
          </div>
          ${running ? this._importHtml(job) : ""}
          ${dbs.length ? `<div class="stats-table-wrap db-table-wrap"><table class="stats-table db-table refdb-table">
            <colgroup><col><col class="refdb-col-num"><col class="refdb-col-num"><col class="refdb-col-num"><col class="refdb-col-actions local-only"></colgroup>
            <thead><tr><th>Database</th><th class="num">Games</th><th class="num">Size</th><th class="num">Imported</th><th class="local-only"></th></tr></thead>
            <tbody>${rows}</tbody></table></div>`
    : running ? "" : `<div class="db-empty">Nothing imported yet.</div>`}`;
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

  async _onRefDbClick(e) {
    const btn = e.target.closest("[data-refdb-add],[data-refdb-update],[data-refdb-remove],[data-refdb-cancel]");
    if (!btn) return;
    const d = btn.dataset;
    const db = this.refdb?.databases.find((x) => x.id === (d.refdbUpdate || d.refdbRemove));
    try {
      if ("refdbCancel" in d) {
        this.refdb.import.cancelling = true;
        this._renderRefDbs();
        await apiPost("/api/refdb/cancel");
      } else if (d.refdbRemove) {
        if (!db || !window.confirm(`Remove ${db.name}?\n\nThis deletes the app's copy (${(db.size / 1e9).toFixed(1)} GB). The original database isn't touched.`)) return;
        this.refdb = await apiPost("/api/refdb/remove", { id: db.id });
        this._renderRefDbs();
      } else {
        let source = db?.source_changed ? db.source : null;
        if (!source) {
          const from = db?.source || this.refdb?.databases[0]?.source;
          source = (await apiPost("/api/dialog/file", { kind: "games", initial: from ? from.replace(/[\\/][^\\/]*$/, "") : null })).path;
        }
        if (!source) return;
        this.refdb = await apiPost("/api/refdb/import", { source, replace: db?.id ?? null });
        this._renderRefDbs();
        this._watchImport();
      }
    } catch (err) {
      this.showToast(err.message, "bad", 7000);
      this.loadRefDbs();
    }
  }
});
