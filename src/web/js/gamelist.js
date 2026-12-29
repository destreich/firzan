/**
 * Firzan: the Games page's list, and the details of a game.
 *
 * Any field a PGN has can be a column. A column sorts with a click on its name, and filters with the box
 * under it. The details window shows and changes all the fields of the open game.
 */

const GV_RESULTS = { "1-0": "1–0", "0-1": "0–1", "1/2-1/2": "½–½", "*": "*" };
const gvResult = (result) => GV_RESULTS[result] || result || "*";
// 2026.08.03 as 2026-08-03, and 1953.??.?? as 1953
const gvDate = (date) => (date || "").replace(/[.-]\?+/g, "").replace(/^\?+$/, "").replaceAll(".", "-");

// The columns every game has. `value` is what's shown and looked through; `width` in rem, or a share of
// what's left (with `flex`). Kinds: text, number, date, result and side.
const GV_COLUMNS = [
  { key: "date", name: "Date", kind: "date", width: 6.1, value: (g) => gvDate(g.date) },
  { key: "white", name: "White", kind: "text", flex: 3.8, value: (g) => g.white },
  { key: "WhiteElo", name: "Elo", full: "White's rating", kind: "number", width: 3.3, value: (g) => g.tags.WhiteElo },
  { key: "black", name: "Black", kind: "text", flex: 3.8, value: (g) => g.black },
  { key: "BlackElo", name: "Elo", full: "Black's rating", kind: "number", width: 3.3, value: (g) => g.tags.BlackElo },
  { key: "result", name: "Result", kind: "result", width: 4, value: (g) => g.result },
  { key: "eco", name: "ECO", kind: "text", width: 3.4, value: (g) => g.eco },
  { key: "opening", name: "Opening", kind: "text", flex: 6, value: (g) => g.opening },
  { key: "event", name: "Event", kind: "text", flex: 3, value: (g) => g.event },
  { key: "site", name: "Site", kind: "text", flex: 2, value: (g) => g.site.replace(/^https?:\/\//, "") },
  { key: "round", name: "Round", kind: "number", width: 4, value: (g) => g.round },
  { key: "moves", name: "Moves", kind: "number", width: 3.7, value: (g) => g.moves },
  { key: "side", name: "You had", kind: "side", width: 5, value: (g) => g.side },
  { key: "annotator", name: "Annotator", kind: "text", flex: 2, value: (g) => g.annotator },
  { key: "notes", name: "Notes", kind: "number", width: 4, value: (g) => g.comment_count || "" },
  { key: "book", name: "Collection", kind: "text", flex: 2, value: (g) => g.db_label },
];
const GV_COLUMNS_SHOWN = ["date", "white", "WhiteElo", "black", "BlackElo", "result", "eco", "opening", "event", "moves"];
// What goes first when the list is too narrow for these, unless you picked the fields yourself
const GV_COLUMNS_SPARE = ["event", "eco", "WhiteElo", "BlackElo"];
const GV_FILTER_HINTS = { number: "For example 1800, 1800+, <1800 or 1500-1800", date: "For example 2026, 2026-08, 2010-2019 or <1950", text: "Any part of it" };
// Fields other programs know, offered when you add one to a game
const GV_KNOWN_TAGS = ["WhiteElo", "BlackElo", "Annotator", "ECO", "Opening", "Variation", "EventDate", "EventType", "EventCountry", "Section",
  "Board", "TimeControl", "Termination", "WhiteTitle", "BlackTitle", "WhiteTeam", "BlackTeam", "WhiteFideId", "BlackFideId", "Source", "Time"];

// "TimeControl" as "Time control"; short words in capitals stay
const gvTagName = (tag) => tag.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/_/g, " ")
  .split(" ").map((w, i) => (i && !/^[A-Z]{2,}$/.test(w) ? w.toLowerCase() : w)).join(" ");
const gvPlain = (text) => String(text ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// Whether a field's value passes what was typed in the box under its name
function gvPasses(kind, value, typed, game) {
  const text = typed.trim();
  if (!text) return true;
  if (kind === "side") return value === text;
  if (kind === "result") {
    if (text !== "won" && text !== "lost") return value === text;
    const mine = { White: "1-0", Black: "0-1" }[game.side];
    return Boolean(mine) && (value === "1-0" || value === "0-1") && (value === mine) === (text === "won");
  }
  if (kind === "number") {
    const m = text.match(/^([<>]?)(=?)\s*(\d+)\s*(?:([-–+])\s*(\d*))?$/);
    const n = parseFloat(value);
    if (m) {
      const [, sign, equal, from, more, to] = m;
      if (Number.isNaN(n)) return false;
      if (sign) return (sign === "<" ? n < from : n > from) || (Boolean(equal) && n === Number(from));
      if (more) return n >= from && (!to || n <= to);
      return n === Number(from);
    }
  }
  if (kind === "date") {
    const date = text.replace(/[./]/g, "-");
    const range = date.match(/^(\d{4})\s*[-–]\s*(\d{4})$/) || date.match(/^(\d{4})\s*\+()$/);
    if (range) return Boolean(value) && value.slice(0, 4) >= range[1] && (!range[2] || value.slice(0, 4) <= range[2]);
    const m = date.match(/^([<>])(=?)\s*(\d[\d-]*)$/);
    if (m) {
      const [, sign, equal, from] = m;
      const to = (value || "").slice(0, from.length); // "2010" has all of 2010 in it
      return Boolean(value) && ((sign === "<" ? to < from : to > from) || (Boolean(equal) && to === from));
    }
    return (value || "").startsWith(date);
  }
  const has = gvPlain(value);
  return gvPlain(text).split(/\s+/).every((w) => has.includes(w));
}

mixinMethods(FirzanApp, class GameListMethods {
  _initGameList() {
    // `sort`: a column's key, or "" for the order in the book; `down`: from high to low
    this.gvList = { book: "", sort: "", down: false, columns: GV_COLUMNS_SHOWN, ...gvKept("list"), find: "", filters: {} };
    const on = (id, type, fn) => document.getElementById(id).addEventListener(type, fn);
    on("gv-book", "change", (e) => {
      this._gvListSet({ book: e.target.value });
      this._renderViewerList();
      if (!this._viewerRows().some((g) => g.id === this.gv.open?.id)) this._openFirstGame();
    });
    on("gv-find", "input", (e) => {
      this.gvList.find = e.target.value;
      this._gvRows();
    });
    on("gv-find", "keydown", (e) => {
      if (e.key === "Enter") this._openFirstGame();
      else if (e.key === "Escape") {
        e.target.value = this.gvList.find = "";
        this._gvRows();
        e.target.blur();
      }
    });
    on("gv-clear", "click", () => this._gvClearFilters());
    on("gv-new", "click", () => this._gvNewGame());
    on("gv-heads", "click", (e) => {
      const key = e.target.closest("[data-sort]")?.dataset.sort;
      if (!key) return;
      // Dates and numbers start with the latest and highest; a third click goes back to the book's order
      const first = ["number", "date"].includes(this._gvColumns().find((c) => c.key === key).kind);
      const { sort, down } = this.gvList;
      this._gvListSet(sort !== key ? { sort: key, down: first } : down === first ? { down: !first } : { sort: "", down: false });
      this._gvRows();
    });
    on("gv-heads", "input", (e) => {
      const key = e.target.dataset.filter;
      if (!key) return;
      this.gvList.filters[key] = e.target.value;
      this._gvRows();
    });
    on("gv-heads", "keydown", (e) => {
      if (e.target.matches("input") && e.key === "Enter") this._openFirstGame();
      else if (e.target.matches("input") && e.key === "Escape") e.target.blur();
    });
    on("gv-rows", "click", (e) => {
      const row = e.target.closest("[data-game]");
      if (!row) return;
      if (e.detail) row.blur(); // chosen with the mouse: the arrow keys are for its moves
      this.openGame(row.dataset.game);
    });
    on("gv-rows", "contextmenu", async (e) => {
      const row = e.target.closest("[data-game]");
      if (!row) return;
      e.preventDefault();
      const id = row.dataset.game;
      await this.openGame(id);
      if (this.gv.open?.id === id) this._openLibraryMenu(row, [["Details…", () => this._gvDetails()], null, ["Delete game", () => this._gvDeleteGame(), true]], { x: e.clientX, y: e.clientY });
    });
    // In the list, reached with Tab, up and down go to the next game
    on("gv-rows", "keydown", (e) => {
      const row = e.target.closest("[data-game]");
      const to = e.key === "Enter" ? row : e.key === "ArrowDown" ? row?.nextElementSibling : e.key === "ArrowUp" ? row?.previousElementSibling : null;
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || to) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (!to) return;
      to.focus();
      this.openGame(to.dataset.game);
    });
    const pop = document.getElementById("gv-columns-pop");
    const openColumns = (show) => {
      pop.classList.toggle("hidden", !show);
      document.getElementById("gv-columns").setAttribute("aria-expanded", String(show));
    };
    on("gv-columns", "click", () => {
      pop.innerHTML = this._gvColumns().map((c) =>
        `<label><input type="checkbox" value="${escapeHtml(c.key)}"${this.gvList.columns.includes(c.key) ? " checked" : ""}>${escapeHtml(c.full || c.name)}</label>`).join("");
      const left = this._gvShownColumns().filter((c) => !this._gvFitted?.includes(c)).map((c) => c.full || c.name);
      if (left.length) pop.insertAdjacentHTML("beforeend", `<p>No room now for: ${escapeHtml(left.join(", "))}. Drag the line beside the board to make the list wider.</p>`);
      openColumns(pop.classList.contains("hidden"));
    });
    pop.addEventListener("change", (e) => {
      const { columns, filters } = this.gvList;
      const key = e.target.value;
      if (!e.target.checked) delete filters[key];
      this._gvListSet({ columns: e.target.checked ? [...columns, key] : columns.filter((k) => k !== key), ...(!e.target.checked && this.gvList.sort === key ? { sort: "" } : {}) });
      this._renderViewerList();
    });
    new ResizeObserver(() => {
      if (this._gvFitted && this._gvFittingColumns().length !== this._gvFitted.length) this._renderViewerList();
    }).observe(document.getElementById("gv-games"));
    document.addEventListener("pointerdown", (e) => {
      if (!e.target.closest(".gv-columns")) openColumns(false);
    });
    document.querySelector(".gv-columns").addEventListener("keydown", (e) => {
      if (e.key === "Escape") openColumns(false);
    });
    on("gv-title", "click", (e) => {
      if (e.target.closest("[data-details]")) this._gvDetails();
      else if (e.target.closest("[data-delete]")) this._gvDeleteGame();
    });
  }

  _gvListSet(change) {
    Object.assign(this.gvList, change);
    const { book, sort, down, columns } = this.gvList;
    gvKeep("list", { book, sort, down, columns });
  }

  _gvClearFilters() {
    this.gvList.filters = {};
    this.gvList.find = document.getElementById("gv-find").value = "";
    this._renderViewerList();
  }

  // Every column there can be: the usual ones, then the other fields your games have
  _gvColumns() {
    const usual = new Set(GV_COLUMNS.map((c) => c.key));
    const tags = new Set((this.state?.games || []).flatMap((g) => Object.keys(g.tags)).filter((t) => !usual.has(t)));
    return [...GV_COLUMNS, ...[...tags].sort((a, b) => a.localeCompare(b)).map((tag) => (
      { key: tag, name: gvTagName(tag), kind: /Date$/.test(tag) ? "date" : "text", flex: 2, value: (g) => (/Date$/.test(tag) ? gvDate(g.tags[tag]) : g.tags[tag]) }))];
  }

  _gvShownColumns() {
    return this._gvColumns().filter((c) => this.gvList.columns.includes(c.key));
  }

  // The ones there is room for: a narrow list leaves out Event, then ECO and the ratings,
  // rather than cut off the last fields. Your own choice of fields is shown whole, and so is one you filter or sort by
  _gvFittingColumns() {
    let columns = this._gvShownColumns();
    const { sort, filters, columns: picked } = this.gvList;
    const room = document.getElementById("gv-games").clientWidth;
    const usual = picked.length === GV_COLUMNS_SHOWN.length && GV_COLUMNS_SHOWN.every((k) => picked.includes(k));
    if (!room || !usual) return columns;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const width = () => rem * columns.reduce((sum, c) => sum + (c.flex ? 1.6 * c.flex : c.width), 0);
    for (const key of GV_COLUMNS_SPARE) {
      if (width() <= room) break;
      if (sort !== key && !filters[key]?.trim()) columns = columns.filter((c) => c.key !== key);
    }
    return columns;
  }

  // The books, in the Library's order, each with its games: your own newest first
  _viewerBooks() {
    return ["mine", "game"].flatMap((kind) => this._books(kind)).map((b) => ({
      ...b, games: b.kind === "mine" ? [...b.cards].sort((x, y) => (y.date || "").localeCompare(x.date || "")) : b.cards,
    }));
  }

  _gvBookGames() {
    const { book } = this.gvList;
    return this._viewerBooks().filter((b) => !book || book === `${b.kind}/${b.name}`).flatMap((b) => b.games);
  }

  // The games that pass the filters, sorted
  _viewerRows() {
    const { find, filters, sort, down } = this.gvList;
    const columns = this._gvColumns();
    const words = gvPlain(find).split(/\s+/).filter(Boolean);
    const checks = columns.filter((c) => filters[c.key]?.trim());
    const rows = this._gvBookGames().filter((g) => {
      if (!checks.every((c) => gvPasses(c.kind, c.value(g), filters[c.key], g))) return false;
      if (!words.length) return true;
      const all = gvPlain(columns.map((c) => c.value(g) ?? "").join(" "));
      return words.every((w) => all.includes(w));
    });
    const by = columns.find((c) => c.key === sort);
    if (!by) return rows;
    const compare = by.kind === "number" ? (a, b) => parseFloat(a) - parseFloat(b) : (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
    const missing = (v) => v === undefined || v === null || v === "" || v === "*" || (by.kind === "number" && Number.isNaN(parseFloat(v)));
    return rows.map((g) => [by.value(g), g]).sort(([a], [b]) => {
      // Games without it come last either way
      if (missing(a) || missing(b)) return missing(a) - missing(b);
      return down ? compare(b, a) : compare(a, b);
    }).map(([, g]) => g);
  }

  // The whole list, with its choices and column names
  _renderViewerList() {
    const books = this._viewerBooks();
    const { gvList } = this;
    if (!books.some((b) => `${b.kind}/${b.name}` === gvList.book)) gvList.book = "";
    const option = (b) => `<option value="${escapeHtml(`${b.kind}/${b.name}`)}">${escapeHtml(b.display_name)} (${b.count})</option>`;
    const group = (kind, title) => {
      const list = books.filter((b) => b.kind === kind);
      return list.length ? `<optgroup label="${title}">${list.map(option).join("")}</optgroup>` : "";
    };
    const select = document.getElementById("gv-book");
    select.innerHTML = `<option value="">All games</option>${group("mine", "My games")}${group("game", "Master games")}`;
    select.value = gvList.book;

    // Typing in a filter keeps its place when the list is drawn again
    const typing = document.activeElement?.dataset?.filter;
    const columns = this._gvFitted = this._gvFittingColumns();
    document.querySelector(".gv-table").style.setProperty("--gv-columns", columns.map((c) => (c.flex ? `minmax(${1.6 * c.flex}rem, ${c.flex}fr)` : `${c.width}rem`)).join(" "));
    const own = this._gvBookGames().some((g) => g.side);
    const choice = (c, options) => `<select data-filter="${c.key}" aria-label="Filter by ${escapeHtml(c.full || c.name)}">${options
      .map(([v, label]) => `<option value="${v}"${(gvList.filters[c.key] || "") === v ? " selected" : ""}>${label}</option>`).join("")}</select>`;
    const box = (c) => (c.kind === "result" ? choice(c, [["", "All"], ["1-0", "1–0"], ["1/2-1/2", "½–½"], ["0-1", "0–1"], ...(own ? [["won", "You won"], ["lost", "You lost"]] : [])])
      : c.kind === "side" ? choice(c, [["", "All"], ["White", "White"], ["Black", "Black"]])
        : `<input type="text" data-filter="${escapeHtml(c.key)}" value="${escapeHtml(gvList.filters[c.key] || "")}" placeholder="${c.kind === "number" || (c.width && c.width < 4.5) ? "…" : "Filter"}" autocomplete="off" spellcheck="false" aria-label="Filter by ${escapeHtml(c.full || c.name)}" title="${GV_FILTER_HINTS[c.kind]}">`);
    document.getElementById("gv-heads").innerHTML = `<tr>${columns.map((c) =>
      `<th scope="col" data-col="${escapeHtml(c.key)}"${c.kind === "number" ? ` class="num"` : ""}><button type="button" data-sort="${escapeHtml(c.key)}" title="Sort by ${escapeHtml((c.full || c.name).replace(/^(?!ECO|Elo)[A-Z](?![A-Z])/, (l) => l.toLowerCase()))}">${escapeHtml(c.name)}</button></th>`).join("")}</tr>
      <tr class="gv-filters">${columns.map((c) => `<td>${box(c)}</td>`).join("")}</tr>`;
    if (typing) document.querySelector(`#gv-heads [data-filter="${CSS.escape(typing)}"]`)?.focus();
    this._gvRows();
  }

  // The games in the list, after a filter, a sort or a change to a game
  _gvRows() {
    const { sort, down, filters, find, book } = this.gvList;
    const columns = this._gvFitted || this._gvShownColumns();
    for (const th of document.querySelectorAll("#gv-heads th")) {
      if (th.dataset.col === sort) th.setAttribute("aria-sort", down ? "descending" : "ascending");
      else th.removeAttribute("aria-sort");
    }
    const rows = this._viewerRows();
    const total = this._gvBookGames().length;
    const filtered = Boolean(find.trim() || Object.values(filters).some((v) => v.trim()));
    document.getElementById("gv-meta").textContent = filtered ? `${rows.length} of ${many(total, "game")}` : many(total, "game");
    document.getElementById("gv-clear").classList.toggle("hidden", !filtered);
    for (const el of document.querySelectorAll("#gv-heads [data-filter]")) el.classList.toggle("is-set", Boolean(el.value));
    const cell = (c, g) => {
      const value = c.value(g) ?? "";
      const text = escapeHtml(c.kind === "result" ? gvResult(value) : value);
      const you = (c.key === "white" && g.side === "White") || (c.key === "black" && g.side === "Black");
      return `<td${c.kind === "number" ? ` class="num"` : c.kind === "result" ? ` class="gv-res"` : you ? ` class="is-you"` : ""}${c.flex && text ? ` title="${text}"` : ""}>${text}</td>`;
    };
    const none = !total ? (book ? "This collection has no games." : "No games yet. Add some on the Library page.") : "No games match.";
    document.getElementById("gv-rows").innerHTML = rows.map((g) =>
      `<tr class="gv-game" tabindex="0" data-game="${escapeHtml(g.id)}">${columns.map((c) => cell(c, g)).join("")}</tr>`).join("") ||
      `<tr><td class="gv-none" colspan="${columns.length || 1}">${none}</td></tr>`;
    this._gvMarkOpen(false);
  }

  _gvMarkOpen(show = true) {
    let open = null;
    for (const el of document.querySelectorAll("#gv-rows .gv-game")) {
      const is = el.dataset.game === this.gv.open?.id;
      el.classList.toggle("is-open", is);
      if (is) open = el;
    }
    if (show) open?.scrollIntoView({ block: "nearest" });
  }

  // ------------------------------------------------------------- adding and deleting games
  // One change to a book's list of games, then the list with the new game on the page, or `next`
  async _gvBookEdit(kind, name, index, op, open = null, next = "") {
    await open?.saving;
    const res = await apiPost("/api/book/edit", { kind, name, index, base: open?.base, op });
    if (res.busy) throw new Error("Your books are being read right now. Try again in a moment");
    if (res.error || res.moved) throw new Error(res.error || "This game was changed somewhere else. Close this and open it again to see it as it is now");
    if (open) this._gvClose();
    if (kind === "mine") this._xpForgetYours();
    this.applyServerState(await apiGet("/api/state"));
    this._renderViewerList();
    if (op.type !== "remove") await this.openGame(res.id);
    else if (this._viewerGame(next)) await this.openGame(next);
    else await this._openFirstGame();
    this._gvStatus("Saved");
  }

  async _gvDeleteGame() {
    const { open } = this.gv;
    if (!open || open.deleting) return;
    open.deleting = true;
    this._gvSaveNote();
    await open.saving;
    const { game, text, id } = open;
    const rows = this._viewerRows().map((g) => g.id);
    const at = rows.indexOf(id);
    const entry = { kind: game.mine ? "mine" : "game", name: game.db_name, index: game.game_index, text, id };
    try {
      await this._gvBookEdit(entry.kind, entry.name, entry.index, { type: "remove" }, open, rows[at + 1] || rows[at - 1]);
    } catch (err) {
      open.deleting = false;
      this.showToast(`Not deleted: ${err.message}`, "bad", 7000);
      return;
    }
    this.gv.removed.push(entry);
    document.getElementById("gv-undo").disabled = false;
    this.showToast(`Deleted ${game.players || "the game"} from ${game.db_label}.`, "info", 8000, () => this._gvBringBack(entry));
  }

  // Undo a deletion, unless it's back already (an earlier version of the book was restored)
  async _gvBringBack(entry) {
    const { gv } = this;
    const removed = this._gvRemoved();
    const i = removed.indexOf(entry);
    if (i < 0) return;
    removed.splice(i, 1);
    const inBook = gv.page === "book";
    if (inBook ? !entry.ids.some((id) => gv.book.cards.has(id)) : !this._viewerGame(entry.id)) {
      try {
        const op = { type: "insert", text: entry.text };
        if (!inBook) await this._gvBookEdit(entry.kind, entry.name, entry.index, op);
        else if (!await this._bkChangeBook(op, entry.index)) removed.push(entry);
      } catch (err) {
        removed.push(entry);
        this.showToast(`Not brought back: ${err.message}`, "bad", 7000);
      }
    }
    document.getElementById("gv-undo").disabled = !gv.open?.undo.length && !removed.length;
  }

  _gvNewGame() {
    const books = this._viewerBooks();
    const { book } = this.gvList;
    if (!books.length) {
      this._addToLibrary("game");
      return;
    }
    // The book in the list; else your own games that aren't from a chess site
    const to = books.find((b) => book === `${b.kind}/${b.name}`) || books.find((b) => b.kind === "mine" && !b.games.some((g) => /lichess|chess\.com/i.test(g.site))) || books[0];
    const form = this._gvTagForm(new Map());
    const { dlg } = this._libraryDialog("New game", `
      <label class="lib-field"><span>Add to</span><select name="book">${books.map((b) => `<option value="${escapeHtml(`${b.kind}/${b.name}`)}"${b === to ? " selected" : ""}>${escapeHtml(b.display_name)}</option>`).join("")}</select></label>
      ${form.html}
      <p>Then play its moves on the board. Everything is saved as you go.</p>`,
    "Create", async () => {
      const picked = dlg.querySelector("[name=book]").value;
      const tags = Object.fromEntries(form.read().filter(([, value]) => value));
      const target = books.find((b) => `${b.kind}/${b.name}` === picked);
      this.gvList.filters = {}; // so that the new game is in the list
      this.gvList.find = document.getElementById("gv-find").value = "";
      if (this.gvList.book) this._gvListSet({ book: picked });
      await this._gvBookEdit(target.kind, target.name, 0, { type: "new", tags });
    });
    form.wire(dlg);
    dlg.querySelector("[data-tag=White]").focus();
  }

  // ------------------------------------------------------------- everything the PGN says about a game
  // The fields of a game to fill in: `html` for a dialog, `wire` it once it's there, `read` what they say
  _gvTagForm(tags) {
    const known = (v) => (/^[?.\s]*$/.test(v || "") ? "" : v);
    const field = (tag, name, extra = "") => `<label class="lib-field"><span>${name}</span><input type="text" data-tag="${tag}" value="${escapeHtml(tag === "Date" ? gvDate(known(tags.get(tag))) : known(tags.get(tag)))}" autocomplete="off" spellcheck="false" ${extra}></label>`;
    const usual = ["White", "WhiteElo", "Black", "BlackElo", "Event", "Site", "Date", "Round", "Result", "ECO", "Annotator"];
    const fixed = ["FEN", "SetUp", "PlyCount"];
    const row = (tag, value) => `<div class="gv-tag"><span title="${escapeHtml(tag)}">${escapeHtml(tag)}</span><input type="text" data-tag="${escapeHtml(tag)}" value="${escapeHtml(value)}" aria-label="${escapeHtml(tag)}" autocomplete="off" spellcheck="false"><button type="button" class="btn btn-ghost btn-xs" data-remove aria-label="Remove ${escapeHtml(tag)}">Remove</button></div>`;
    const offered = [...new Set([...GV_KNOWN_TAGS, ...this.state.games.flatMap((g) => Object.keys(g.tags))])].filter((t) => !usual.includes(t)).sort();
    const html = `
      <div class="gv-details">
        ${field("White", "White")}${field("WhiteElo", "Rating", `inputmode="numeric"`)}
        ${field("Black", "Black")}${field("BlackElo", "Rating", `inputmode="numeric"`)}
        ${field("Event", "Event")}${field("Round", "Round")}
        ${field("Site", "Site")}${field("Date", "Date", `placeholder="2026-08-03"`)}
        ${field("Annotator", "Annotator")}${field("ECO", "ECO")}
        <label class="lib-field"><span>Result</span><select data-tag="Result">${Object.entries(GV_RESULTS).map(([v, label]) =>
          `<option value="${v}"${(tags.get("Result") || "*") === v ? " selected" : ""}>${v === "*" ? "Unfinished or unknown" : label}</option>`).join("")}</select></label>
      </div>
      <div class="gv-tags"><h3>Other fields</h3><div data-tags>${[...tags].filter(([t]) => !usual.includes(t) && !fixed.includes(t)).map(([t, v]) => row(t, v)).join("")}</div>
        <div class="gv-tag"><input type="text" list="gv-tag-names" data-new placeholder="Add a field" aria-label="Name of a field to add" autocomplete="off" spellcheck="false"><datalist id="gv-tag-names">${offered.map((t) => `<option value="${escapeHtml(t)}">`).join("")}</datalist><button type="button" class="btn btn-secondary btn-xs" data-add>Add</button></div></div>
      ${tags.get("FEN") ? `<p>Starts from ${escapeHtml(tags.get("FEN"))}</p>` : ""}`;
    let dlg = null;
    const add = () => {
      const name = dlg.querySelector("[data-new]");
      const tag = name.value.trim().replace(/\s+/g, "");
      if (!tag) return;
      name.value = "";
      const list = dlg.querySelector("[data-tags]");
      const there = [...dlg.querySelectorAll("[data-tag]")].find((el) => el.dataset.tag.toLowerCase() === tag.toLowerCase());
      if (!there) list.insertAdjacentHTML("beforeend", row(tag, ""));
      (there || list.lastElementChild.querySelector("input")).focus();
    };
    const read = () => {
      add(); // a name typed without pressing Add
      return [...dlg.querySelectorAll("[data-tag]")].map((el) => {
        const { tag } = el.dataset;
        const value = el.value.trim();
        const was = tags.get(tag) || "";
        // What wasn't touched stays as the file had it ("1953.??.??", "-")
        return [tag, value === (tag === "Date" ? gvDate(known(was)) : known(was)) ? was : value];
      });
    };
    const wire = (dialog) => {
      dlg = dialog;
      dlg.classList.add("is-wide");
      dlg.querySelector("[data-add]").addEventListener("click", add);
      dlg.querySelector("[data-new]").addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        add();
      });
      dlg.querySelector("[data-tags]").addEventListener("click", (e) => {
        if (e.target.closest("[data-remove]")) e.target.closest(".gv-tag").remove();
      });
    };
    return { html, wire, read };
  }

  _gvDetails() {
    const { open } = this.gv;
    if (!open) return;
    this._gvSaveNote();
    const tags = new Map(open.tags);
    const form = this._gvTagForm(tags);
    const { dlg } = this._libraryDialog("Game details", form.html, "Save", async () => {
      const pairs = form.read();
      if (open.tags.filter(([t]) => !["FEN", "SetUp", "PlyCount"].includes(t)).length === pairs.filter(([, v]) => v).length && pairs.every(([t, v]) => (tags.get(t) || "") === v)) return;
      const res = await this._gvSend(open, { type: "tags", path: this._gvPath(open.node), tags: pairs }, { quiet: true });
      if (res.error || res.moved) throw new Error(res.error || "This game was changed somewhere else. Close this and open it again to see it as it is now");
    });
    form.wire(dlg);
  }
});
