/**
 * SCID Drills: the Library page. Every database the app has, by what it is for, with adding,
 * renaming, earlier versions and deleting. The books are PGN files in the app's own folder
 * (library.py); the reference databases at the end are in refdb.js.
 */

const BOOK_KINDS = {
  repertoire: { title: "Opening repertoires", item: "line", use: "Used on the Openings page and in the Explorer", hint: "Lines to drill on the Openings page" },
  exercise: { title: "Exercise books", item: "exercise", use: "Used on the Drills page", hint: "Positions to solve on the Drills page" },
  game: { title: "Master games", item: "game", use: "On the Games page and in Guess the Move", hint: "Games to study, and to guess the moves of" },
  mine: { title: "My games", item: "game", use: "On the Games page, in Guess the Move, and in the Explorer's column of your games", hint: "Your games outside Lichess" },
  ref: { title: "Reference databases", item: "game", use: "Used in the Explorer", hint: "A big collection to look positions up in" },
};
const BOOK_MAX_BYTES = 3_500_000; // the server has the exact limit
const many = (n, word) => `${Number(n || 0).toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

// A PGN file's text: UTF-8, or else the older Windows encoding
async function readPgnFile(file) {
  if (file.size > BOOK_MAX_BYTES) throw new Error("That file is too big for a book you train from. Add it as a reference database instead.");
  const bytes = await file.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

mixinMethods(ScidDrillsApp, class LibraryMethods {
  _bindLibrary() {
    document.getElementById("btn-lib-folder").addEventListener("click", () => apiPost("/api/open-cache"));
    document.getElementById("btn-lib-add").addEventListener("click", () => this._addToLibrary());
    document.getElementById("btn-sync-dbs").addEventListener("click", () => this.triggerSync(false, false));
    const page = document.getElementById("library");
    page.addEventListener("click", (e) => this._onLibraryClick(e));
    page.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target.matches("tr[data-book], tr[data-refdb]")) e.target.click();
    });
    page.addEventListener("change", (e) => {
      const book = e.target.closest("[data-drill]") && this._bookOf(e.target);
      if (book) this.updateDatabases({ action: "toggle", kind: book.kind, name: book.name });
    });
  }

  // The books of a kind, with their cards or games
  _books(kind) {
    const st = this.state || {};
    const by = (list, name) => (list || []).filter((x) => x.db_name === name);
    if (kind === "exercise") {
      return (st.databases || []).map((d) => ({ ...d, kind, off: !d.selected, count: d.exercise_count, cards: by(st.exercises, d.name) }));
    }
    if (kind === "repertoire") {
      return (st.repertoires || []).map((d) => ({ ...d, kind, count: d.line_count, cards: by(st.openings, d.name) }));
    }
    const rows = kind === "game" ? st.game_collections : st.my_games;
    return (rows || []).map((d) => ({ ...d, kind, count: d.game_count, cards: by((st.games || []).filter((g) => Boolean(g.mine) === (kind === "mine")), d.name) }));
  }

  _bookOf(el) {
    const row = el.closest("tr[data-book]");
    return row && this._books(row.dataset.kind).find((b) => b.name === row.dataset.book);
  }

  _libraryCount() {
    return ["repertoire", "exercise", "game", "mine"].reduce((n, k) => n + this._books(k).length, 0) + (this.refdb?.databases.length || 0);
  }

  renderDatabases() {
    document.getElementById("lib-meta").textContent = many(this._libraryCount(), "database");
    const deleted = this.state?.deleted_books || [];
    document.getElementById("library").innerHTML =
      Object.keys(BOOK_KINDS).filter((k) => k !== "ref").map((k) => this._bookSectionHtml(k)).join("") +
      `<section class="lib-section" id="refdb-section">${this._refDbInnerHtml()}</section>` +
      this._lichessDbSectionHtml() +
      (deleted.length ? `<div class="lib-deleted"><span>Deleted:</span>${deleted.map((d) =>
        `<span>${escapeHtml(d.title)} <button type="button" class="btn btn-ghost btn-xs" data-undelete="${escapeHtml(d.name)}" data-kind="${d.kind}" title="Put it back in the library, with your review history.">Bring back</button></span>`).join("")}</div>` : "");
  }

  _bookSectionHtml(kind) {
    const { title, item, use } = BOOK_KINDS[kind];
    const books = this._books(kind);
    const drilled = kind === "exercise" || kind === "repertoire";
    const total = books.reduce((n, b) => n + (b.count || 0), 0);
    const cols = drilled
      ? `<col class="lib-col-switch"><col><col class="lib-col-memory"><col class="lib-col-num"><col class="lib-col-num">`
      : `<col><col class="lib-col-num"><col class="lib-col-num">`;
    const head = drilled
      ? `<th title="Off: kept in the library, left out of your drills">Drill</th><th>Name</th><th class="lib-memory">Memory</th><th class="num" title="Reviewed at least once">Started</th><th class="num">Due</th>`
      : `<th>Name</th><th class="num">Games</th><th class="num" title="Moves with a comment">Notes</th>`;
    return `<section class="lib-section">
      <div class="lib-head"><h2>${title}</h2><small>${books.length ? `${many(total, item)} · ` : ""}${use}</small>
        <button type="button" class="btn btn-ghost btn-xs" data-lib-add="${kind}">+ New</button></div>
      ${books.length ? `<table class="lib-table"><colgroup>${cols}<col class="lib-col-date"><col class="lib-col-menu"></colgroup>
        <thead><tr>${head}<th class="num lib-date">Edited</th><th></th></tr></thead>
        <tbody>${books.map((b) => this._bookRowHtml(b, drilled)).join("")}</tbody></table>` : `<div class="db-empty">None yet.</div>`}
    </section>`;
  }

  _bookRowHtml(b, drilled) {
    const name = escapeHtml(b.display_name);
    const from = b.follow ? `Updated from SCID: ${b.origin}` : b.origin ? "Came from SCID; no longer updated from there" : "";
    const tags = (b.added_count > 0 ? `<span class="db-delta">+${b.added_count} new</span>` : "") +
      (b.parse_issue_count > 0 ? `<span class="db-issues" title="${escapeHtml(parseIssueTitle(b.parse_issue_count, b.parse_issues))}">⚠ ${b.parse_issue_count} unreadable</span>` : "");
    const chapters = b.kind === "repertoire" ? `<span class="lib-sub">${many(b.game_count, "chapter")}</span>` : "";
    const nameCell = `<td class="lib-name" title="${escapeHtml(from)}"><strong>${name}</strong>${chapters}${tags}</td>`;
    const zero = (n) => (n ? "" : " is-zero");
    let cells;
    if (drilled) {
      const started = b.cards.filter((c) => c.status).length;
      const due = b.cards.filter((c) => c.state === "due").length;
      const hud = b.cards.length ? hudAttrs(memoryHud(b.display_name, b.cards, BOOK_KINDS[b.kind].item), "") : "";
      cells = `<td><label class="switch"><input type="checkbox" data-drill ${b.off ? "" : "checked"} aria-label="Drill ${name}"><span class="switch-slider"></span></label></td>
        ${nameCell}<td class="lib-memory" ${hud}>${b.off ? "" : `<span class="memory-strip" style="background-image:${stripBackground(memoryColors(b.cards))}"></span>`}</td>
        <td class="num${b.off ? " is-zero" : zero(started)}">${b.off ? many(b.count, BOOK_KINDS[b.kind].item).split(" ")[0] : `${started}/${b.count}`}</td>
        <td class="num ${due ? "due-now" : "is-zero"}">${due || "·"}</td>`;
    } else {
      const played = b.played ? `${b.played} played, best score ${Math.round(b.avg_best_pct)}% on average` : "None played yet in Guess the Move";
      cells = `${nameCell}<td class="num" title="${played}">${b.count}</td><td class="num${zero(b.comment_count)}">${b.comment_count ? b.comment_count.toLocaleString("en-US") : "·"}</td>`;
    }
    return `<tr tabindex="0" data-book="${escapeHtml(b.name)}" data-kind="${b.kind}" class="${b.off ? "is-off" : ""}">${cells}
      <td class="num is-muted lib-date" title="${b.edited ? escapeHtml(formatTimestamp(b.edited)) : ""}">${b.edited ? escapeHtml(formatRelativeTime(b.edited)) : ""}</td>
      <td class="num"><button type="button" class="row-menu-btn" data-lib-menu aria-label="More for ${name}" title="More">⋯</button></td></tr>`;
  }

  _onLibraryClick(e) {
    const hit = (sel) => e.target.closest(sel);
    let btn;
    if (hit(".switch")) return;
    if ((btn = hit("[data-lib-add]"))) this._addToLibrary(btn.dataset.libAdd);
    else if ((btn = hit("[data-undelete]"))) this._libraryAction({ action: "undelete", kind: btn.dataset.kind, name: btn.dataset.undelete }, "It's back in the library.");
    else if (hit("[data-refdb-cancel]")) this._cancelImport();
    else if ((btn = hit("[data-lichess]"))) {
      ({ fetch: () => this.triggerLichessFetch(), scan: () => this.triggerBlunderScan(), stop: () => this.stopBlunderScan(),
        drill: () => this.drillGameMistakes(), settings: () => this.openSettings("lichess") })[btn.dataset.lichess]();
    } else if ((btn = hit("[data-lib-menu]"))) {
      e.stopPropagation(); // a click anywhere else closes the menu
      const book = this._bookOf(btn);
      this._openLibraryMenu(btn, book ? this._bookMenu(book) : this._refDbMenu(btn.closest("tr").dataset.refdb));
    } else if (hit("tr[data-book]")) this._openBook(this._bookOf(e.target));
    else if ((btn = hit("tr[data-refdb]"))) this._exploreRefDb(btn.dataset.refdb);
  }

  // To look through and change
  _openBook(book) {
    if (book.kind === "game" || book.kind === "mine") this.openBookGames(book);
    else this.openBookEditor(book.kind, book.name);
  }

  // On the page it's drilled on, showing only that book
  _drillBook(book) {
    this.showPage(book.kind === "repertoire" ? "openings" : "drills", false, true);
    this.clearQueueSearch();
    const sides = new Set(book.cards.map((c) => c.side));
    const value = book.kind !== "repertoire" ? book.display_name : sides.size === 1 ? [...sides][0] : "__all__";
    document.getElementById("filter-db").value = value;
    this.state.settings[book.kind === "repertoire" ? "opening_filter_side" : "filter_db"] = value;
    this.refreshChapterOptions("__all__");
    document.getElementById("filter-status").value = "all";
    this._persistFilters();
    this.rebuildQueueAndSelect(false);
  }

  // ------------------------------------------------------------- the ⋯ menu
  _bookMenu(book) {
    const { kind, name, display_name: title } = book;
    return [
      ["Open", () => this._openBook(book)],
      !book.off && Boolean(book.cards.length) && (kind === "exercise" || kind === "repertoire") && ["Drill", () => this._drillBook(book)],
      ["Rename…", () => this._renameDialog(title, async (label) => {
        const st = await apiPost("/api/databases", { action: "rename", kind, name, display_name: label });
        this.applyServerState(st);
        this.rebuildQueueAndSelect();
      }, book.default_display_name)],
      ["Add games from a PGN…", () => this._appendGames(book)],
      SCID_REMOTE ? ["Download PGN", () => this._downloadBook(book)] : ["Show PGN file", () => apiPost("/api/open-cache", { kind, name })],
      ["History…", () => this._historyDialog(book)],
      book.origin && [book.follow ? "Stop updating from SCID" : "Update from SCID again", () => this._followScid(book)],
      null,
      ["Delete", () => this._deleteBook(book), true],
    ].filter((x) => x === null || x);
  }

  // `point`: where the pointer is, for a menu that opens on a right click
  _openLibraryMenu(btn, items, point = null) {
    const menu = document.getElementById("context-menu");
    menu.replaceChildren(...items.map((item) => {
      const el = document.createElement(item ? "button" : "div");
      el.className = item ? `ctx-item${item[2] ? " ctx-danger" : ""}` : "ctx-sep";
      if (item) {
        el.textContent = item[0];
        el.addEventListener("click", () => { this.hideContextMenu(); item[1](); });
      }
      return el;
    }));
    menu.classList.remove("hidden");
    const at = btn.getBoundingClientRect();
    menu.style.left = `${Math.max(8, point ? Math.min(point.x, window.innerWidth - menu.offsetWidth - 8) : at.right - menu.offsetWidth)}px`;
    menu.style.top = `${Math.max(8, Math.min(point ? point.y : at.bottom + 4, window.innerHeight - menu.offsetHeight - 10))}px`;
    menu.querySelector("button").focus({ focusVisible: btn.matches(":focus-visible") });
  }

  // A change to the library. Returns whether it worked; `quiet`: throw instead of a message.
  async _libraryAction(payload, done, quiet = false) {
    this.setSyncBusy(true);
    try {
      const st = await apiPost("/api/library", payload);
      if (st.error) throw new Error(st.error);
      this.applyServerState(st);
      this.rebuildQueueAndSelect();
      if (this.activePage === "book") this._bkResume();
      if (done) this.showToast(done, "good");
      return true;
    } catch (err) {
      if (quiet) throw err;
      this.showToast(err.message, "bad", 7000);
      return false;
    } finally {
      this.setSyncBusy(false);
    }
  }

  // SCID would put its own version back at the next sync, so a book changed here goes its own way
  _leaveScidNote(book) {
    return book.follow ? "\n\nFrom then on, syncing with SCID no longer changes this book." : "";
  }

  async _appendGames(book) {
    const input = Object.assign(document.createElement("input"), { type: "file", accept: ".pgn" });
    const file = await new Promise((resolve) => {
      input.addEventListener("change", () => resolve(input.files[0]));
      input.addEventListener("cancel", () => resolve(null));
      input.click();
    });
    if (!file) return;
    if (!window.confirm(`Add the games in ${file.name} to ${book.display_name}?${this._leaveScidNote(book)}`)) return;
    try {
      const text = await readPgnFile(file);
      await this._libraryAction({ action: "append", kind: book.kind, name: book.name, text }, `Added to ${book.display_name}.`);
    } catch (err) {
      this.showToast(err.message, "bad", 7000);
    }
  }

  async _downloadBook(book) {
    const res = await apiGet(`/api/library/file?kind=${book.kind}&name=${encodeURIComponent(book.name)}`);
    if (res.error) return void this.showToast(res.error, "bad");
    const url = URL.createObjectURL(new Blob([res.pgn], { type: "application/x-chess-pgn" }));
    Object.assign(document.createElement("a"), { href: url, download: res.name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  _followScid(book) {
    const { kind, name, display_name: title } = book;
    const ask = book.follow
      ? `Stop updating ${title} from SCID?\n\nThe book stays as it is now, whatever changes in SCID.`
      : `Update ${title} from SCID again?\n\nSCID's version replaces the one here. This one stays in the book's History.`;
    if (!window.confirm(ask)) return;
    this._libraryAction({ action: "follow", kind, name, on: !book.follow }, book.follow ? `${title} no longer follows SCID.` : `${title} follows SCID again.`);
  }

  _deleteBook(book) {
    const { kind, name, display_name: title } = book;
    const what = kind === "exercise" || kind === "repertoire" ? `${many(book.count, BOOK_KINDS[kind].item)} and their review history` : many(book.count, "game");
    if (!window.confirm(`Delete ${title}?\n\nIt leaves the library with ${what}. Nothing is erased: you can bring it all back from the bottom of this page.`)) return;
    this._libraryAction({ action: "delete", kind, name }, `Deleted ${title}.`);
  }

  // ------------------------------------------------------------- dialogs
  // `onOk` does the work; what it throws is shown in the dialog, which stays open
  _libraryDialog(title, body, ok, onOk) {
    const dlg = document.createElement("dialog");
    dlg.className = "lib-dialog";
    dlg.setAttribute("aria-label", title);
    dlg.innerHTML = `<form><h2>${escapeHtml(title)}</h2><div class="lib-dialog-body">${body}<p class="lib-error" role="alert"></p></div>
      <div class="modal-foot"><button type="button" class="btn btn-ghost btn-sm" data-close>${ok ? "Cancel" : "Close"}</button>${ok ? `<button type="submit" class="btn btn-primary btn-sm">${ok}</button>` : ""}</div></form>`;
    const run = async (work) => {
      const error = dlg.querySelector(".lib-error");
      const buttons = [...dlg.querySelectorAll("button:not([data-close])")].filter((b) => !b.disabled);
      error.textContent = "";
      buttons.forEach((b) => { b.disabled = true; });
      try {
        await work();
        dlg.close();
      } catch (err) {
        error.textContent = err.message;
      } finally {
        buttons.forEach((b) => { b.disabled = false; });
      }
    };
    dlg.querySelector("form").addEventListener("submit", (e) => {
      e.preventDefault();
      if (ok) run(() => onOk(dlg));
    });
    dlg.querySelector("[data-close]").addEventListener("click", () => dlg.close());
    dlg.addEventListener("close", () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    return { dlg, run };
  }

  _renameDialog(title, save, original = "") {
    const { dlg } = this._libraryDialog("Rename", `<label class="lib-field"><span>Name</span><input type="text" name="title" maxlength="80" autocomplete="off"></label>
      ${original && original !== title ? `<p>Leave it empty for its first name, ${escapeHtml(original)}.</p>` : ""}`,
    "Rename", async () => {
      const label = dlg.querySelector("input").value.trim();
      if (label !== title) await save(label);
    });
    const input = dlg.querySelector("input");
    input.value = title;
    input.select();
  }

  _addToLibrary(kind = "") {
    const remote = SCID_REMOTE;
    const kinds = Object.entries(BOOK_KINDS).filter(([k]) => k !== "ref" || !remote);
    const { dlg } = this._libraryDialog("Add to library", `
      <div class="lib-kinds" role="radiogroup" aria-label="What it is">${kinds.map(([k, v]) =>
        `<label><input type="radio" name="kind" value="${k}"><strong>${v.title}</strong><small>${v.hint}</small></label>`).join("")}</div>
      <div class="lib-row" data-for-book><span class="btn btn-secondary btn-sm lib-file"><input type="file" name="file" accept=".pgn" aria-label="PGN file">Choose a PGN file…</span><span class="lib-file-name">No file chosen</span></div>
      <div class="lib-row" data-for-book><label class="lib-field"><span>Name</span><input type="text" name="title" maxlength="80" autocomplete="off"></label>
        <label class="lib-field" data-for-side><span>You play</span><select name="side"><option value="">Choose…</option><option>White</option><option>Black</option></select></label></div>
      <p data-for-ref>Next, choose a PGN file or a SCID 5 database. The app makes its own indexed copy, so the original can go afterwards.</p>`,
    "Add", async () => {
      const form = new FormData(dlg.querySelector("form"));
      const picked = form.get("kind");
      if (!picked) throw new Error("Choose what it is first");
      if (picked === "ref") {
        await this._importRefDb();
        return;
      }
      const file = form.get("file");
      const title = form.get("title").trim().replace(/\s+/g, " ");
      const text = file?.name ? await readPgnFile(file) : "";
      await this._libraryAction({ action: "add", kind: picked, title, side: form.get("side"), text }, file?.name ? `Added ${title}.` : "", true);
      const book = this._books(picked).find((b) => b.display_name === title);
      if (text || !book) return;
      // Nothing in it yet: on to its first exercise, chapter or game
      if (picked === "exercise" || picked === "repertoire") this.openBookEditor(picked, book.name, { create: true });
      else {
        this.openBookGames(book);
        setTimeout(() => this._gvNewGame()); // once this dialog has closed
      }
    });
    const sync = () => {
      const picked = dlg.querySelector("[name=kind]:checked")?.value || "";
      dlg.querySelectorAll("[data-for-book]").forEach((el) => el.classList.toggle("hidden", !picked || picked === "ref"));
      dlg.querySelector("[data-for-side]").classList.toggle("hidden", picked !== "repertoire");
      dlg.querySelector("[data-for-ref]").classList.toggle("hidden", picked !== "ref");
      dlg.querySelector("[type=submit]").textContent = picked === "ref" ? "Choose file…" : picked && !dlg.querySelector("[type=file]").files.length ? "Create empty" : "Add";
    };
    dlg.addEventListener("change", (e) => {
      if (e.target.name === "file") {
        const name = e.target.files[0]?.name || "";
        dlg.querySelector(".lib-file-name").textContent = name || "No file chosen";
        const title = dlg.querySelector("[name=title]");
        if (!title.value.trim()) title.value = name.replace(/\.pgn$/i, "").replace(/_+/g, " ").trim();
      }
      sync();
    });
    if (kind) dlg.querySelector(`[value=${kind}]`).checked = true;
    sync();
  }

  async _historyDialog(book) {
    const res = await apiGet(`/api/library/versions?kind=${book.kind}&name=${encodeURIComponent(book.name)}`);
    if (res.error) return void this.showToast(res.error, "bad");
    const when = (id) => {
      const [, day, h, m] = id.match(/^(\S+)(?: (\d\d)(\d\d))?/);
      return new Date(`${day}T12:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) + (h ? `, ${h}:${m}` : "");
    };
    const { dlg, run } = this._libraryDialog(`History: ${book.display_name}`, res.versions.length
      ? `<p>The book as it was before the changes of each day.</p><ul class="lib-versions">${res.versions.map((v) =>
        `<li><time>${when(v.id)}</time><span>${many(v.games, book.kind === "repertoire" ? "chapter" : "game")}</span><button type="button" class="btn btn-secondary btn-xs" data-version="${escapeHtml(v.id)}">Restore</button></li>`).join("")}</ul>`
      : `<p>No earlier versions yet. The app keeps one from before the first change of each day.</p>`);
    dlg.addEventListener("click", (e) => {
      const version = e.target.closest("[data-version]")?.dataset.version;
      if (!version || !window.confirm(`Go back to ${book.display_name} as it was on ${when(version)}?\n\nToday's version is kept in History too.${this._leaveScidNote(book)}`)) return;
      run(() => this._libraryAction({ action: "restore", kind: book.kind, name: book.name, version }, `${book.display_name} is back to its earlier version.`, true));
    });
  }

  async updateDatabases(payload) {
    this.setSyncBusy(true);
    try {
      const st = await apiPost("/api/databases", payload);
      this.applyServerState(st);
      this.rebuildQueueAndSelect();
    } catch (err) {
      this.showToast(`Could not change that: ${err.message}`, "bad");
      this.renderDatabases();
    } finally {
      this.setSyncBusy(false);
    }
  }
});
