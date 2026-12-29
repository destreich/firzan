/**
 * Firzan: the book editor. An exercise book or a repertoire, opened from the Library: its exercises
 * or chapters on the left, and the board, moves, notes, engine and Explorer of the Games page (viewer.js).
 *
 * An exercise starts at the game's first position, or after the moves that have a mark. What you learned
 * stays with a card whatever you change about it (bookedit.py on the server).
 */

const BK_NAMES = { exercise: { item: "exercise", add: "+ Exercise" }, repertoire: { item: "chapter", add: "+ Chapter" } };
const BK_PIECES = { K: "King", Q: "Queen", R: "Rook", B: "Bishop", N: "Knight", P: "Pawn" };
const BK_START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const BK_CASTLING = [["K", "White O-O", "e1", "h1"], ["Q", "White O-O-O", "e1", "a1"], ["k", "Black O-O", "e8", "h8"], ["q", "Black O-O-O", "e8", "a8"]];
const BK_MOVE_MAX = 500; // the highest number a first move can have

// A FEN as {pieces: {e4: "P"}, turn, castle, ep, half, full}, or null
function readFen(text) {
  const [place = "", turn = "w", castle = "-", ep = "-", half = "0", full = "1"] = text.trim().split(/\s+/);
  const rows = place.split("/");
  const pieces = {};
  if (rows.length !== 8 || !/^[wb]$/.test(turn)) return null;
  for (const [i, row] of rows.entries()) {
    let file = 0;
    for (const c of row) {
      if (/[1-8]/.test(c)) file += Number(c);
      else if (/[KQRBNP]/i.test(c)) pieces["abcdefgh"[file++] + (8 - i)] = c;
      else return null;
    }
    if (file !== 8) return null;
  }
  return { pieces, turn, castle: castle.replace(/[^KQkq]/g, ""), ep: /^[a-h][36]$/.test(ep) ? ep : "-", half: Number(half) || 0, full: Number(full) || 1 };
}

function writeFen({ pieces, turn, castle, ep, half, full }) {
  const rows = [8, 7, 6, 5, 4, 3, 2, 1].map((rank) => [..."abcdefgh"].map((file) => pieces[file + rank] || "1").join("").replace(/1+/g, (n) => n.length));
  return `${rows.join("/")} ${turn} ${castle || "-"} ${ep} ${half} ${full}`;
}

// The number after "12", "1-4" or "Diagram 9"
const nextNumber = (text) => (/\d$/.test(text) ? text.replace(/\d+$/, (n) => Number(n) + 1) : "");

mixinMethods(FirzanApp, class BookEditorMethods {
  _initBookEditor() {
    const on = (id, type, fn) => document.getElementById(id).addEventListener(type, fn);
    on("bk-back", "click", () => this.showPage("databases"));
    on("bk-history", "click", () => this._bkHistory());
    on("bk-new", "click", () => this._bkNew());
    on("bk-find", "input", () => this._bkList());
    on("bk-find", "keydown", (e) => {
      if (e.key === "Enter") document.querySelector("#bk-list [data-index]")?.click();
      else if (e.key === "Escape") {
        e.target.value = "";
        this._bkList();
        e.target.blur();
      }
    });
    on("bk-list", "click", (e) => {
      const el = e.target.closest("[data-index]");
      if (el) this._bkOpen(Number(el.dataset.index), { card: el.dataset.card });
    });
    on("bk-list", "contextmenu", async (e) => {
      const el = e.target.closest("[data-index]");
      if (!el) return;
      e.preventDefault();
      const index = Number(el.dataset.index);
      await this._bkOpen(index, { card: el.dataset.card });
      if (this.gv.open?.index === index && !this.gv.setup) this._openLibraryMenu(el, this._bkMenu(), { x: e.clientX, y: e.clientY });
    });
    on("bk-foot", "click", (e) => {
      if (e.target.closest("[data-drill]")) this._bkDrill();
    });
    const details = document.getElementById("gv-title");
    details.addEventListener("change", (e) => this._bkField(e.target));
    details.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target.matches("input")) e.target.blur();
    });
    details.addEventListener("click", (e) => {
      const act = e.target.closest("[data-bk]")?.dataset.bk;
      if (act === "setup") this._bkSetUp(this.gv.open.tree.fen);
      else if (act === "delete") this._bkDelete();
      else if (act === "menu") {
        e.stopPropagation(); // a click anywhere else closes the menu
        this._openLibraryMenu(e.target.closest("button"), this._bkMenu());
      }
    });
    this._initBoardSetup();
  }

  // `card`: open the book at this exercise or line; `create`: it's empty, so begin with the first;
  // `gameIndex` + `fen`/`uciPath`/`addUci`: jump straight to a position and optionally branch a reply
  openBookEditor(kind, name, { card = "", create = false, gameIndex = null, fen = "", uciPath = null, addUci = "" } = {}) {
    const { gv } = this;
    const open = gv.page === "book" ? gv.open : gv.kept;
    const same = open?.book && open.book.kind === kind && open.book.name === name;
    if (!same) {
      const row = this._books(kind).find((b) => b.name === name);
      gv.book = { kind, name, display_name: row?.display_name || name, items: [], cards: new Map(), removed: [] };
      document.getElementById("bk-find").value = "";
    } else open.book.display_name = this._books(kind).find((b) => b.name === name)?.display_name || name;
    gv.want = { card, create, gameIndex, fen, uciPath, addUci, fresh: !same };
    this.showPage("book");
  }

  // Find a node in `root` matching a UCI path or board position (first 4 FEN fields)
  _bkFindPositionNode(root, uciPath, fen) {
    if (!root) return null;
    const target = fen ? fen.split(" ").slice(0, 4).join(" ") : "";
    const fenOk = (node) => !target || (node?.fen && node.fen.split(" ").slice(0, 4).join(" ") === target);
    if (Array.isArray(uciPath)) {
      let cur = root;
      let ok = true;
      for (const uci of uciPath) {
        const next = cur.children?.find((c) => c.uci === uci);
        if (!next) {
          ok = false;
          break;
        }
        cur = next;
      }
      if (ok && fenOk(cur)) return cur;
    }
    if (target) {
      const stack = [root];
      while (stack.length) {
        const node = stack.pop();
        if (node.fen && node.fen.split(" ").slice(0, 4).join(" ") === target) return node;
        for (let i = (node.children?.length || 0) - 1; i >= 0; i--) stack.push(node.children[i]);
      }
    }
    return null;
  }

  // The page is shown: with what was asked for, or as it was left
  async _bkResume() {
    const { gv } = this;
    const { want = {} } = gv;
    gv.want = {};
    if (!gv.book) {
      this.showPage("databases");
      return;
    }
    if (want.fresh) {
      gv.open = null;
      document.getElementById("bk-list").innerHTML = "";
      this._gvStatus("");
    }
    document.getElementById("bk-name").textContent = gv.book.display_name;
    document.getElementById("bk-new").textContent = BK_NAMES[gv.book.kind].add;
    this._xpOpenDb().then(() => this._gvTree(true));
    const row = want.card && [...this.state.exercises, ...this.state.openings].find((c) => c.id === want.card);
    const targetIdx = want.gameIndex || (row ? row.game_index : gv.open?.index || 1);
    const ok = await this._bkOpen(targetIdx, { card: want.card, again: true });
    if (!ok || this.activePage !== "book" || gv.page !== "book") return;
    if (want.create && !gv.open) this._bkNew();
    if (gv.open && (want.uciPath || want.fen || want.addUci)) {
      const parent = this._bkFindPositionNode(gv.open.tree, want.uciPath, want.fen);
      if (parent) {
        this._gvShow(parent, true);
        if (want.addUci) await this._gvPlay([want.addUci]);
      } else if (want.addUci) {
        this.showToast("Could not find that exact position in this chapter — navigate to it to add your reply.", "info", 5000);
      }
    }
  }

  // ------------------------------------------------------------- opening an exercise or a chapter
  // `again`: it may be open already, and is only brought up to date
  async _bkOpen(index, { card = "", again = false } = {}) {
    const { gv } = this;
    const { book } = gv;
    const was = gv.open;
    if (gv.setup) this._bkCancelSetup();
    if (was?.index === index && !again) {
      const start = card && this._bkStarts().find((n) => n.start.id === card);
      if (start) this._gvShow(start);
      return true;
    }
    this._gvSaveNote();
    const request = (this._gvRequest = (this._gvRequest || 0) + 1);
    let res;
    try {
      await was?.saving;
      res = await apiGet(`/api/book?kind=${book.kind}&name=${encodeURIComponent(book.name)}&index=${index}`);
    } catch (err) {
      res = { error: err.message };
    }
    if (request !== this._gvRequest) return false;
    if (res.error) {
      this.showToast(`Could not open the book: ${res.error}`, "bad");
      return false;
    }
    this._bkTake(res, card);
    return true;
  }

  // The book as the server has it now, with one of its games on the page
  _bkTake(res, card = "", path = null) {
    const { gv } = this;
    const { book } = gv;
    this._bkListed(res);
    const el = document.getElementById("page-viewer");
    el.classList.toggle("is-empty", !res.index);
    if (!res.index) {
      gv.open = null;
      this._bkList();
      this.gvEngine.sync();
      document.getElementById("gv-undo").disabled = !book.removed.length;
      document.getElementById("gv-redo").disabled = true;
      return;
    }
    const was = gv.open;
    if (was?.index === res.index && was.base === res.base) Object.assign(was.evals, res.evals);
    else {
      gv.open = { id: `${book.kind}/${book.name}/${res.index}`, book, undo: [], redo: [], saving: Promise.resolve(), busy: 0 };
      this._gvTake(gv.open, res, path || []);
      const starts = this._bkStarts();
      const start = starts.find((n) => n.start.id === card) || starts[0];
      if (start && !path) gv.open.node = start;
      gv.open.flipped = book.kind === "repertoire" ? res.side === "Black" : (start || gv.open.tree).turn === "b";
      document.getElementById("gv-moves").scrollTop = 0;
      if (res.unreadable) this.showToast("A move here can't be read, so this can be looked at but not changed.", "bad", 8000);
    }
    this._renderViewer();
    this._bkList();
    document.querySelector("#bk-list .is-open")?.scrollIntoView({ block: "nearest" });
  }

  _bkListed({ items, cards }) {
    const { book } = this.gv;
    book.items = items;
    book.cards = new Map(cards.map((c) => [c.id, c]));
    book.byGame = new Map();
    for (const c of cards) {
      if (!book.byGame.has(c.game_index)) book.byGame.set(c.game_index, []);
      book.byGame.get(c.game_index).push(c);
    }
  }

  // Something was saved: `res` has the new list, and what became of the lines
  _bkSaved(open, res) {
    if (this.gv.book !== open.book) return;
    this._bkListed(res);
    this.gv.dirty = open.book;
    this._bkRowsSoon();
    if (open.book.kind === "repertoire") {
      this.xp.seen.clear();
      this.xp.trees.clear();
      const n = res.effect.lost_started;
      if (n) this.showToast(`${n === 1 ? "A line you had" : `${n} lines you had`} started went with that. Ctrl+Z brings ${n === 1 ? "it" : "them"} back, memory and all.`, "info", 7000);
    }
    this._bkList();
  }

  // The cards' figures for the popups here, brought up to date once you pause. The other pages still get
  // everything when you go to them (_bkRefreshState).
  _bkRowsSoon() {
    clearTimeout(this.gv.rows);
    this.gv.rows = setTimeout(async () => {
      const fresh = await apiGet("/api/state").catch(() => null); // without it the popups say less
      if (fresh && this.activePage === "book") Object.assign(this.state, { exercises: fresh.exercises, openings: fresh.openings });
    }, 250);
  }

  // Before going to drill what was changed here. False when you went to another page meanwhile.
  async _bkFresh() {
    const { gv, activePage } = this;
    if (!gv.dirty) return true;
    this._gvSaveNote();
    try {
      await gv.open?.saving;
      const fresh = await apiGet("/api/state");
      if (activePage !== this.activePage) return false;
      gv.dirty = null;
      this.applyServerState(fresh);
    } catch (err) {
      this.showToast(`Could not bring your cards up to date: ${err.message}`, "bad");
      return false;
    }
    return true;
  }

  // The other pages show what was changed here once you go to them
  async _bkRefreshState() {
    const { gv } = this;
    const { dirty } = gv;
    if (!dirty || this.activePage === "book") return gv.refreshing;
    gv.dirty = null;
    const open = gv.page === "book" ? gv.open : gv.kept;
    gv.refreshing = (async () => {
      await open?.saving;
      const fresh = await apiGet("/api/state");
      this._takeFreshState(fresh);
      // The card on the board, if it's from that book, is drawn from its new moves
      const row = this.currentRow;
      if (row?.db_name === dirty.name && this._onTrainerPage() && !this._drillTouched && !this._browsing) this.loadExercise(row, true);
    })().catch((err) => this.showToast(`Could not bring your cards up to date: ${err.message}`, "bad"));
    return gv.refreshing;
  }

  // ------------------------------------------------------------- the list of exercises or chapters
  _bkList() {
    const { book, open } = this.gv;
    const words = document.getElementById("bk-find").value.trim().toLowerCase();
    const hit = (text) => text.toLowerCase().includes(words);
    const list = document.getElementById("bk-list");
    if (book.kind === "repertoire") {
      list.style.removeProperty("--qg-cell");
      list.innerHTML = book.items.map((item) => {
        const name = item.event || `Chapter ${item.index}`;
        const cards = book.byGame.get(item.index) || [];
        return !hit(name) ? "" : `<button type="button" class="bk-chapter${item.index === open?.index ? " is-open" : ""}" data-index="${item.index}" ${cards.length ? hudAttrs(memoryHud(name, cards, "line"), "") : ""}>
          <span>${escapeHtml(name)}</span><small>${cards.length || ""}</small><span class="memory-strip" style="background-image:${stripBackground(memoryColors(cards))}"></span></button>`;
      }).join("") || this._bkNothing(words);
      return;
    }
    const shortLabel = (ref) => String(ref || "").replace(/\s*\(.*\)$/, "");
    let maxLen = 1;
    const chapters = new Map();
    for (const item of book.items) {
      const event = item.event || "No chapter";
      const cards = book.byGame.get(item.index) || [];
      const raw = cards.length ? cards.map((c) => [c.ref, c]) : [[item.site || `#${item.index}`, null]];
      for (const [ref] of raw) {
        const len = shortLabel(ref).length;
        if (len > maxLen) maxLen = len;
      }
      const tiles = raw.filter(([ref]) => hit(`${event} ${ref}`));
      if (!chapters.has(event)) chapters.set(event, []);
      chapters.get(event).push(...tiles.map(([ref, card]) => ({ ref, card, index: item.index })));
    }
    list.style.setProperty("--qg-cell", gridCellWidth(maxLen));
    const now = this._bkStart()?.start.id;
    const tile = ({ ref, card, index }) => {
      const on = index === open?.index && (!card || card.id === now || (book.byGame.get(index) || []).length === 1);
      const fill = card?.state === "retired" ? "retired" : !card?.status ? "new" : card.status === "failed" ? "failed" : card.mastered ? "mastered" : "later";
      const colour = fill === "later" ? ` style="--tile:${memoryColor(card)}"` : "";
      const bareTitle = `${String(ref || "")} · No solution yet`;
      return `<button type="button" class="qg-tile is-${fill}${fill === "later" && card.stability < 1.5 ? " is-weak" : ""}${on ? " active is-open" : ""}${card ? "" : " is-bare"}"${colour} data-index="${index}" data-card="${escapeHtml(card?.id || "")}" ${card ? `data-hud="@bookcard"` : `title="${escapeHtml(bareTitle)}"`}>${escapeHtml(shortLabel(ref))}</button>`;
    };
    list.innerHTML = [...chapters].filter(([, tiles]) => tiles.length).map(([event, tiles]) =>
      `<h3>${escapeHtml(event)}<small>${tiles.length}</small></h3><div class="qg-tiles">${tiles.map(tile).join("")}</div>`).join("") || this._bkNothing(words);
  }

  _bkNothing(words) {
    return `<p>${words ? "Nothing found." : `No ${BK_NAMES[this.gv.book.kind].item}s yet.`}</p>`;
  }

  // ------------------------------------------------------------- where the exercises start
  _bkStarts() {
    return [...(this.gv.open?.nodes.values() || [])].filter((n) => n.start);
  }

  // The start the move on the board belongs to: the last one before it, or the first in the game
  _bkStart() {
    const { open } = this.gv;
    if (!open || open.book?.kind !== "exercise") return null;
    for (let n = open.node; n; n = n._parent) if (n.start) return n;
    return this._bkStarts()[0];
  }

  _bkStartName(node) {
    const { open } = this.gv;
    const ref = open.book.cards.get(node.start.id)?.ref || node.start.number;
    return ref ? ref.replace(/\s*\(.*\)$/, "") : "";
  }

  _bkStartRow(node) {
    return node.start?.marked ? `Exercise ${escapeHtml(this._bkStartName(node))} starts here` : "";
  }

  _bkStartTool(node) {
    const { open } = this.gv;
    if (open.book?.kind !== "exercise") return "";
    return `<button type="button" class="btn btn-ghost btn-xs" data-tool="start" title="${node.start ? "The moves stay. Only the exercise no longer starts here." : "The moves up to this one lead in to the exercise. The rest is its solution."}">${node.start ? "Don't start here" : "Start exercise here"}</button>`;
  }

  _bkIntroHint() {
    return this.gv.open.book.kind === "exercise" ? "Position: add a question or a hint" : "Start: add an introduction to the chapter";
  }

  _bkNoteHint(node) {
    if (node.start) return "Add a question or a hint. It is shown before you solve the exercise.";
    return node._parent ? "Add a note to this move" : "Add an introduction to the chapter";
  }

  // The popup of a card in the editor, as on the Drills and Openings pages
  _bkCardHud(el) {
    const card = this.gv.book?.cards.get(el.dataset.card);
    if (!card) return null;
    const row = this._findRow(card.id);
    if (row) return { ...this._cardHudFigures(row, row.kind === "opening", this._queueTileState(row)), footRight: "" };
    // In a book that is switched off, or added a moment ago
    const retired = card.state === "retired";
    const badge = retired ? "Retired" : !card.status ? "New" : card.status === "failed" ? "Relearn" : card.mastered ? "Mastered" : "";
    const badgeCls = retired ? "" : !card.status ? "new" : card.status === "failed" ? "bad" : card.mastered ? "mastered" : "";
    const note = retired ? "Taken out of your drills." : card.status ? "" : "Not started yet";
    return { title: card.ref, badge, badgeCls, rows: card.status ? [{ k: "Memory", v: card.stability_text }] : [], note };
  }

  // At the end of a line you drill: how long you'll remember it
  _bkLineEnd(node) {
    const { open } = this.gv;
    if (open.book.kind !== "repertoire") return "";
    if (!open.ends || open.endsOf !== open.lines) {
      open.endsOf = open.lines;
      open.ends = new Map(Object.entries(open.lines || {}).map(([id, ucis]) => [ucis, id]));
    }
    const ucis = [];
    for (let n = node; n._parent; n = n._parent) ucis.unshift(n.uci);
    const card = open.book.cards.get(open.ends.get(ucis.join(" ")));
    if (!card) return "";
    if (card.state === "retired") return `<span class="bk-new" data-card="${escapeHtml(card.id)}" title="Retired line" data-hud="@bookcard" data-hud-wait>retired</span>`;
    return card.status ? `<span class="heat-chip${card.status === "failed" ? " is-failed" : card.stability < 1.5 ? " is-weak" : ""}" style="--tile:${memoryColor(card)}" data-card="${escapeHtml(card.id)}" title="How long you'll remember this line" data-hud="@bookcard" data-hud-wait>${escapeHtml(card.stability_text || "")}</span>`
      : `<span class="bk-new" title="A line you haven't started yet">new</span>`;
  }

  // ------------------------------------------------------------- the fields over the moves
  _bkDetails() {
    const { open, setup, book } = this.gv;
    const el = document.getElementById("gv-title");
    if (el.contains(document.activeElement) && document.activeElement.matches("input, select")) return;
    const field = (key, label, value, extra = "") => `<label class="lib-field ${extra}"><span>${label}</span><input type="text" data-field="${key}" value="${escapeHtml(value)}" title="${escapeHtml(value)}" maxlength="120" autocomplete="off" spellcheck="false"></label>`;
    const menu = `<button type="button" class="btn btn-ghost btn-sm" data-bk="delete" title="Delete this ${BK_NAMES[book.kind].item} from the book">Delete</button><button type="button" class="row-menu-btn" data-bk="menu" aria-label="More" title="More">⋯</button>`;
    if (book.kind === "repertoire") {
      el.innerHTML = `<div class="bk-fields">${field("Event", "Chapter", open.tags.find(([t]) => t === "Event")?.[1].replace(/^\?$/, "") || "", "is-wide")}${menu}</div>`;
      return;
    }
    const tags = setup?.fresh ? setup.tags : Object.fromEntries(open.tags);
    const event = (tags.Event || "").replace(/^\?$/, "");
    const start = setup?.fresh ? null : this._bkStart();
    const marked = start?.start.marked && (start.start.number || this._bkStarts().length > 1);
    const events = [...new Set([...book.items.map((i) => i.event), event])].filter(Boolean);
    const movable = !setup && (!this._bkStarts()[0]?.start.marked || !this._isStandardStartFen(open.tree.fen));
    el.innerHTML = `<div class="bk-fields">${field(marked ? "number" : "Site", "Number", marked ? start.start.number : (tags.Site || "").replace(/^\?$/, ""), "is-short")}
      <label class="lib-field is-wide"><span>Chapter</span><select data-field="Event">${event ? "" : `<option value="" selected>No chapter</option>`}${events.map((e) => `<option value="${escapeHtml(e)}"${e === event ? " selected" : ""}>${escapeHtml(e)}</option>`).join("")}<option value="+">New chapter…</option></select></label>
      ${movable ? `<button type="button" class="btn btn-secondary btn-sm" data-bk="setup" title="Place the pieces or paste a FEN, and choose the number of the first move">Edit position</button>` : ""}${setup ? "" : menu}</div>`;
  }

  _bkField(input) {
    const key = input.dataset.field;
    if (!key || this.gv.page !== "book") return;
    const { setup, open } = this.gv;
    const value = input.value.trim();
    const save = (text) => {
      if (setup?.fresh) {
        setup.tags[key] = text;
        this._bkDetails();
      } else if (key === "number") this._bkSend(open, { type: "number", path: this._gvPath(this._bkStart()), number: text });
      else this._bkSend(open, { type: "set", path: this._gvPath(open.node), tags: { [key]: text } });
    };
    if (value !== "+") {
      save(value);
      return;
    }
    input.blur();
    this._bkDetails(); // the chapter it's in, unless a name is given
    this._bkAskName("New chapter", "Create", save);
  }

  _bkSend(open, op, options) {
    this._gvSaveNote();
    return this._gvSend(open, op, options);
  }

  _bkAskName(title, ok, save) {
    const { dlg } = this._libraryDialog(title, `<label class="lib-field"><span>Name</span><input type="text" name="title" maxlength="120" autocomplete="off"></label>`, ok, async () => {
      const name = dlg.querySelector("input").value.trim();
      if (!name) throw new Error("Give it a name first");
      await save(name);
    });
    dlg.querySelector("input").focus();
  }

  // ------------------------------------------------------------- under the note: what it means for your drills
  _bkShown() {
    const { open } = this.gv;
    const { book } = open;
    const foot = document.getElementById("bk-foot");
    if (book.kind === "repertoire") {
      const cards = book.byGame.get(open.index) || [];
      const started = cards.filter((c) => c.status).length;
      foot.innerHTML = `<div><b>In your drills</b><span>${many(cards.length, "line")} · ${started} started</span>
        ${cards.length ? `<button type="button" class="btn btn-secondary btn-xs" data-drill>Drill this chapter</button>` : ""}</div>
        <span class="memory-strip" style="background-image:${stripBackground(memoryColors(cards))}"></span>`;
      return;
    }
    const start = this._bkStart();
    if (start?.start.id !== open.startShown) {
      open.startShown = start?.start.id;
      this._bkDetails();
      this._bkList();
    }
    const card = book.cards.get(start?.start.id);
    const text = !card ? "Now play the solution on the board" : !card.status ? "Not started yet" : card.status === "failed" ? "To relearn"
      : `Remembered for about ${card.stability_text}`;
    foot.innerHTML = `<div><b>In your drills</b><span${card ? "" : ` class="bk-todo"`}>${text}</span>${card ? `<button type="button" class="btn btn-secondary btn-xs" data-drill>Try it</button>` : ""}</div>`;
  }

  async _bkDrill() {
    const { open } = this.gv;
    const { book } = open;
    this._gvSaveNote();
    const cards = book.kind === "exercise" ? [book.cards.get(this._bkStart().start.id)] : book.byGame.get(open.index);
    if (this._books(book.kind).find((b) => b.name === book.name)?.off) {
      this.showToast(`${book.display_name} is switched off. Switch it on in the Library to drill it.`, "info", 5000);
      return;
    }
    if (!await this._bkFresh()) return;
    if (book.kind === "exercise") this._openStatsItem({ kind: "exercise", id: cards[0].id });
    else this.drillLines(cards.map((c) => c.id), open.side, book.items[open.index - 1].event, book.items[open.index - 1].event || "This chapter");
  }

  // ------------------------------------------------------------- adding, moving and deleting them
  _bkMenu() {
    const { open, book } = this.gv;
    const { item } = BK_NAMES[book.kind];
    const move = (by) => () => this._bkChangeBook({ type: "move", to: open.index + by });
    return [
      open.index > 1 && ["Move up in the book", move(-1)],
      open.index < book.items.length && ["Move down in the book", move(1)],
      book.items.length > 1 && null,
      [`Delete ${item}`, () => this._bkDelete(), true],
    ].filter((x) => x !== false);
  }

  async _bkDelete() {
    const { open, book } = this.gv;
    const cards = book.byGame.get(open.index) || [];
    const started = cards.filter((c) => c.status).length;
    const names = cards.map((c) => c.ref.replace(/\s*\(.*\)$/, ""));
    const several = book.kind === "exercise" && cards.length > 1;
    const what = several ? `exercises ${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
      : book.kind === "exercise" ? `exercise ${this._bkStartName(this._bkStart())}`.trim() : book.items[open.index - 1].event || "this chapter";
    if (several && !window.confirm(`Delete ${what}?\n\nThey are in one game, so they go together. To drop only one of them, go to its first move and choose "Don't start here".`)) return;
    if (!several && started > 1 && !window.confirm(`Delete ${what}?\n\nYou have started ${started} of its lines. Undo brings it back with your progress.`)) return;
    await open.saving;
    const entry = { index: open.index, text: open.text, ids: cards.map((c) => c.id) };
    if (!await this._bkChangeBook({ type: "remove" })) return;
    book.removed.push(entry);
    document.getElementById("gv-undo").disabled = false;
    this.showToast(`Deleted ${what}.`, "info", 8000, () => this._gvBringBack(entry));
  }

  // A change to the list itself. Returns the server's answer, or null when it didn't happen.
  async _bkChangeBook(op, index = this.gv.open?.index || 0, quiet = false) {
    const { book, open } = this.gv;
    this._gvSaveNote();
    this._gvStatus("Saving…");
    let res;
    try {
      await open?.saving;
      do {
        if (res?.busy) await new Promise((ok) => setTimeout(ok, 500));
        res = await apiPost("/api/book/edit", { kind: book.kind, name: book.name, index, base: open?.base, op });
      } while (res.busy);
    } catch (err) {
      res = { error: err.message };
    }
    if (res.error || res.moved) {
      this._gvStatus("Not saved");
      if (quiet) throw new Error(res.error);
      this.showToast(res.moved ? "The book was changed somewhere else, so that wasn't saved. Here it is as it is now." : `Not saved: ${res.error}`, "bad", 7000);
      if (res.moved) this._bkOpen(1, { again: true });
      return null;
    }
    this.gv.dirty = book;
    this._bkRowsSoon();
    if (book !== this.gv.book || this.gv.page !== "book") return res;
    this._gvStatus("Saved");
    this.gv.open = null;
    this._bkTake(res);
    return res;
  }

  _bkNew() {
    const { gv } = this;
    const { book, open } = gv;
    if (book.kind === "repertoire") {
      this._bkAskName("New chapter", "Create", (name) => this._bkChangeBook({ type: "new", tags: { Event: name } }, book.items.length + 1, true));
      return;
    }
    const item = book.items[(open?.index || book.items.length) - 1];
    const event = item?.event || "Chapter 1";
    const last = book.items.filter((i) => i.event === event).at(-1);
    // After the last one there: its own number where one game has several ("16-18")
    const number = last && ((book.byGame.get(last.index) || []).at(-1)?.ref.replace(/\s*\(.*\)$/, "") || last.site);
    this._bkSetUp("4k3/8/8/8/8/8/8/4K3 w - - 0 1", { Event: event, Site: last ? nextNumber(number) : "1" });
  }

  async _bkHistory() {
    this._gvSaveNote();
    await this.gv.open?.saving;
    const { kind, name, display_name } = this.gv.book;
    this._historyDialog(this._books(kind).find((b) => b.name === name) || { kind, name, display_name });
  }

  // ------------------------------------------------------------- setting up a position
  _initBoardSetup() {
    const panel = document.getElementById("bk-setup");
    panel.addEventListener("click", (e) => {
      const { setup } = this.gv;
      const hit = (name) => e.target.closest(`[data-${name}]`)?.dataset[name];
      if (!setup) return;
      if (hit("piece")) setup.piece = hit("piece");
      else if (hit("turn")) Object.assign(setup, { turn: hit("turn"), ep: "-" });
      else if (hit("castle")) setup.castle = setup.castle.includes(hit("castle")) ? setup.castle.replace(hit("castle"), "") : setup.castle + hit("castle");
      else if (hit("act") === "clear") Object.assign(setup, { pieces: {}, castle: "", ep: "-" });
      else if (hit("act") === "start") Object.assign(setup, readFen(BK_START));
      else if (hit("act") === "cancel") return void this._bkCancelSetup();
      else if (hit("act") === "use") return void this._bkUsePosition();
      else return;
      setup.error = "";
      this._bkDrawSetup();
    });
    panel.addEventListener("change", (e) => {
      const { setup } = this.gv;
      if (!setup) return;
      setup.error = "";
      if (e.target.name === "full") setup.full = Math.min(BK_MOVE_MAX, Math.max(1, Math.round(Number(e.target.value)) || 1));
      else if (e.target.name === "fen") {
        const read = readFen(e.target.value);
        if (read) Object.assign(setup, read);
        else setup.error = "That isn't a FEN";
      }
      this._bkDrawSetup();
    });
    panel.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target.matches("input")) e.target.blur();
    });
    // On the board: click to place the chosen piece or take it off, drag to move one
    const board = document.getElementById("gv-board");
    const squareAt = (e) => {
      const r = board.getBoundingClientRect();
      let x = Math.floor((8 * (e.clientX - r.left)) / r.width);
      let y = Math.floor((8 * (e.clientY - r.top)) / r.height);
      if (x < 0 || y < 0 || x > 7 || y > 7) return "";
      if (this.gvBoard.flipped) [x, y] = [7 - x, 7 - y];
      return "abcdefgh"[x] + (8 - y);
    };
    let from = "";
    board.addEventListener("pointerdown", (e) => {
      if (!this.gv.setup || e.button) return;
      e.preventDefault();
      from = squareAt(e);
      board.setPointerCapture(e.pointerId);
    });
    board.addEventListener("pointerup", (e) => {
      const { setup } = this.gv;
      if (!setup || !from) return;
      const { pieces } = setup;
      const to = squareAt(e);
      if (to !== from) {
        if (to && pieces[from]) pieces[to] = pieces[from];
        if (pieces[from]) delete pieces[from];
      } else if (pieces[to] === setup.piece) delete pieces[to];
      else {
        // A side has one king: placing it moves it
        if (/k/i.test(setup.piece)) for (const sq of Object.keys(pieces)) if (pieces[sq] === setup.piece) delete pieces[sq];
        pieces[to] = setup.piece;
      }
      from = "";
      Object.assign(setup, { ep: "-", error: "" });
      this._bkDrawSetup();
    });
  }

  // `tags`: of a new exercise. Without them, the open one gets the position.
  _bkSetUp(fen, tags = null) {
    const { gv } = this;
    this._gvSaveNote();
    gv.setup = { ...readFen(fen), piece: "P", fresh: Boolean(tags), tags, error: "", flipped: !tags && Boolean(gv.open?.flipped) };
    const el = document.getElementById("page-viewer");
    el.classList.remove("is-empty");
    el.classList.add("is-setup");
    document.getElementById("gv-moves").innerHTML = `<div class="gv-none">${tags
      ? "Set the position up on the board, then play its solution.<br><br>For an exercise from a game, use the start position and play the game's moves. Then choose <b>Start exercise here</b> at the move where it begins."
      : "Moves that aren't possible in the new position are left out."}</div>`;
    this.gvEngine.sync();
    this._bkDetails();
    this._bkDrawSetup();
  }

  _bkDrawSetup() {
    const { setup } = this.gv;
    const { pieces } = setup;
    const home = ([right, , king, rook]) => pieces[king] === (right < "a" ? "K" : "k") && pieces[rook] === (right < "a" ? "R" : "r");
    setup.castle = BK_CASTLING.filter((c) => setup.castle.includes(c[0]) && home(c)).map(([right]) => right).join("");
    const fen = writeFen(setup);
    this.gvBoard.show({ fen, flipped: setup.flipped, interactive: false });
    const all = Object.values(pieces);
    const wrong = setup.error || (["K", "k"].some((k) => all.filter((p) => p === k).length !== 1) ? `${all.includes("K") ? "Black" : "White"} needs a king`
      : Object.keys(pieces).some((sq) => /[18]/.test(sq[1]) && /p/i.test(pieces[sq])) ? "A pawn can't be on the first or last rank" : "");
    const palette = (letters) => `<span>${[...letters].map((p) => `<button type="button" data-piece="${p}" aria-pressed="${p === setup.piece}" title="${p < "a" ? "White" : "Black"} ${BK_PIECES[p.toUpperCase()].toLowerCase()}">${this.gvBoard.piecesSvg[p] || p}</button>`).join("")}</span>`;
    const castling = BK_CASTLING.filter(home);
    const panel = document.getElementById("bk-setup");
    const typing = panel.contains(document.activeElement) ? document.activeElement.name : "";
    panel.innerHTML = `<div class="bk-palette">${palette("KQRBNP")}${palette("kqrbnp")}</div>
      <div class="bk-row"><div class="scope-switcher" role="group" aria-label="Side to move">${[["w", "White to move"], ["b", "Black to move"]].map(([t, label]) =>
        `<button type="button" class="scope-btn" data-turn="${t}" aria-pressed="${setup.turn === t}">${label}</button>`).join("")}</div>
        <label title="The number of the first move, as the book has it">Move number <input type="number" name="full" min="1" max="${BK_MOVE_MAX}" value="${setup.full}"></label>
        <button type="button" class="btn btn-ghost btn-xs" data-act="clear" title="Take every piece off">Clear</button><button type="button" class="btn btn-ghost btn-xs" data-act="start">Start position</button></div>
      ${castling.length ? `<div class="bk-row"><span>Can still castle</span><div class="gv-glyphs">${castling.map(([right, label]) =>
        `<button type="button" data-castle="${right}" aria-pressed="${setup.castle.includes(right)}">${label}</button>`).join("")}</div></div>` : ""}
      <label class="bk-row">FEN <input type="text" name="fen" value="${fen}" spellcheck="false" autocomplete="off" title="Paste a FEN here"></label>
      <div class="bk-status${wrong ? " gv-error" : ""}" role="status">${escapeHtml(wrong) || "Click to place or remove a piece, drag to move it."}</div>
      <div class="bk-row is-end"><button type="button" class="btn btn-ghost btn-sm" data-act="cancel">Cancel</button><button type="button" class="btn btn-primary btn-sm" data-act="use" ${wrong ? "disabled" : ""}>Use position</button></div>`;
    if (typing) panel.querySelector(`[name="${typing}"]`)?.focus();
  }

  _bkEndSetup() {
    this.gv.setup = null;
    document.getElementById("page-viewer").classList.remove("is-setup");
  }

  _bkCancelSetup() {
    const { gv } = this;
    this._bkEndSetup();
    document.getElementById("page-viewer").classList.toggle("is-empty", !gv.open);
    if (!gv.open) return;
    gv.open.shown = null;
    this._renderViewer();
  }

  async _bkUsePosition() {
    const { gv } = this;
    const { setup, open, book } = gv;
    if (setup.busy) return;
    const fen = writeFen(setup);
    if (!setup.fresh && fen === open.tree.fen) {
      this._bkCancelSetup();
      return;
    }
    setup.busy = true;
    let res;
    if (setup.fresh) {
      const last = book.items.filter((i) => i.event === setup.tags.Event).at(-1);
      try {
        this._bkEndSetup();
        res = await this._bkChangeBook({ type: "new", fen, tags: setup.tags }, (last?.index || book.items.length) + 1, true);
      } catch (err) {
        res = { error: err.message };
        gv.setup = setup;
        document.getElementById("page-viewer").classList.add("is-setup");
      }
    } else {
      const moves = open.nodes.size;
      res = await this._gvSend(open, { type: "setup", path: [], fen }, { quiet: true });
      if (!res.error && open === gv.open) {
        this._bkEndSetup();
        open.flipped = open.tree.turn === "b";
        open.shown = null;
        this._renderViewer();
        const lost = moves - open.nodes.size;
        if (lost) this.showToast(`${many(lost, "move")} ${lost === 1 ? "isn't" : "aren't"} possible in the new position and ${lost === 1 ? "was" : "were"} left out. Ctrl+Z goes back.`, "info", 6000);
      }
    }
    setup.busy = false;
    if (res?.error && gv.setup === setup) {
      setup.error = res.error;
      this._bkDrawSetup();
    }
  }
});
