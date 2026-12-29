/**
 * Firzan: shared constants and helpers.
 *
 * The frontend is plain <script> files sharing one global scope (no bundler). core.js defines
 * FirzanApp; the other files add their methods to it with mixinMethods(). Load order is set
 * in index.html: board.js, util.js, core.js, the feature files, then main.js.
 */

const NEW_PER_DAY_MAX = 200; // The server enforces the same ceiling
const API_TOKEN = document.querySelector('meta[name="scid-token"]')?.content || "";
// On one of your other devices (over Tailscale), not in the window on the PC running the app:
// what acts on that PC's desktop (file pickers, opening folders) is hidden
const SCID_REMOTE = document.querySelector('meta[name="scid-remote"]')?.content === "1";
document.documentElement.classList.toggle("remote-client", SCID_REMOTE);
// The UI zoom on one of your other devices: read it (no argument) or save it
function localUiScale(value) {
  try {
    if (value === undefined) {
      const v = Number(localStorage.getItem("scid_ui_scale"));
      return v > 0 ? v : null;
    }
    localStorage.setItem("scid_ui_scale", String(value));
  } catch (_) {
    // Storage blocked: the zoom just isn't remembered
  }
  return null;
}
const DEFAULT_MARKER_PATTERN = String.raw`\b(?:DIAGRAM|EVALUATION|EXERCISE|TEST|PUZZLE)\s+POSITION\b`;
// Canonical scoring & eval-curve constants (mirrored from server /api/state.constants)
const WIN_PCT_K = 0.00368208;
const RESULT_POINTS = { first: 1, second: 0.5, better: 1, equal: 1, decent: 0.5, missed: 0 };
const ENGINE_RESULT_KINDS = ["better", "equal", "decent"];

const ICONS = {
  soundOn: `<svg class="icon" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`,
  soundOff: `<svg class="icon" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`,
  autoReply: `<svg class="icon icon-sm" viewBox="0 0 24 24"><polygon points="13 19 22 12 13 5 13 19"/><polygon points="2 19 11 12 2 5 2 19"/></svg>`,
  manualReply: `<svg class="icon icon-sm" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><line x1="10" y1="9" x2="10" y2="15"/><line x1="14" y1="9" x2="14" y2="15"/></svg>`,
  resGood: `<svg class="icon-res res-good" viewBox="0 0 16 16" aria-label="Solved"><polyline points="3.2 8.4 6.5 11.6 12.8 4.8"/></svg>`,
  resBetter: `<svg class="icon-res res-better" viewBox="0 0 16 16" aria-label="Better"><polyline points="1.8 9.2 4.8 12.2 10 5.8"/><line x1="12.6" y1="1.9" x2="12.6" y2="6.5"/><line x1="10.3" y1="4.2" x2="14.9" y2="4.2"/></svg>`,
  resNear: `<svg class="icon-res res-near" viewBox="0 0 16 16" aria-label="Close"><path d="M3.2 6.3c1.5-1.3 3.1-1.3 4.8 0s3.3 1.3 4.8 0"/><path d="M3.2 10.5c1.5-1.3 3.1-1.3 4.8 0s3.3 1.3 4.8 0"/></svg>`,
  resBad: `<svg class="icon-res res-bad" viewBox="0 0 16 16" aria-label="Missed"><line x1="4.2" y1="4.2" x2="11.8" y2="11.8"/><line x1="11.8" y1="4.2" x2="4.2" y2="11.8"/></svg>`,
};

const BOARD_PALETTES = {
  encroissant: ["#eaebef", "#868f98"],
  winter: ["#aabec7", "#646f82"],
  science: ["#fcf6d8", "#8ea27c"],
  classic: ["#e7decb", "#7a98a8"],
};

async function apiGet(path, signal) {
  const res = await fetch(path, signal ? { cache: "no-store", signal } : { cache: "no-store" });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function apiPost(path, body = {}, keepalive = false) {
  const res = await fetch(path, {
    method: "POST", keepalive,
    headers: {
      "Content-Type": "application/json",
      "X-SCID-Token": API_TOKEN,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (res.status === 403 && data.error === "Forbidden") reloadForNewKey();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// The app restarted on the PC since this page loaded, so its key changed: reload (once a minute
// at most) to get the new one
function reloadForNewKey() {
  const last = Number(sessionStorage.getItem("scid-key-reload") || 0);
  if (Date.now() - last < 60000) return;
  sessionStorage.setItem("scid-key-reload", String(Date.now()));
  window.location.reload();
}

// Open a Lichess page: in this browser on another device, in the PC's browser from the app window
async function openLichessUrl(url) {
  if (SCID_REMOTE) {
    window.open(url, "_blank", "noopener");
    return;
  }
  await apiPost("/api/open-url", { url });
}

function formatDueLive(dueTs, nowSec) {
  if (dueTs === null || dueTs === undefined) return "new";
  const delta = dueTs - nowSec;
  if (delta <= 0) return "now";
  if (delta < 3600) return `${Math.max(1, Math.round(delta / 60))} min`;
  if (delta < 86400) return `${Math.max(1, Math.round(delta / 3600))} h`;
  return `${Math.max(1, Math.round(delta / 86400))} d`;
}

function parseIssueTitle(count, samples) {
  const lines = [`${count} game${count === 1 ? "" : "s"} had moves Firzan couldn't read; the rest of those lines was skipped.`];
  for (const s of samples || []) {
    lines.push(`• Game ${s.game}${s.label ? ` (${s.label})` : ""}: ${s.error}`);
  }
  if (count > (samples || []).length) lines.push(`…and ${count - samples.length} more.`);
  lines.push("Correct them in the book's PGN file (Library, ⋯), then restart the app.");
  return lines.join("\n");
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

// "just now", "5 min ago", "3 h ago", "yesterday", "4 days ago", then the date
function formatRelativeTime(ts, now = Date.now() / 1000) {
  if (!ts) return "Never";
  const secs = Math.max(0, now - ts);
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)} h ago`;
  const days = Math.floor(secs / 86400);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  return formatTimestamp(ts).slice(0, 10);
}

// Opening families. Repertoire chapters are named "<code> <opening> - <variation>", e.g.
// "E1 Ruy Lopez - Neo-Arkhangelsk (5.O-O)": the family is the opening between the optional code
// and the " - " ("Ruy Lopez"). A chapter without " - " is a family of its own, keyed by its whole
// name. Families belong to a side, so the Chapter filter holds one as
// FAMILY_FILTER_PREFIX + side + "::" + key (see familyFilterValue). It can also hold one chapter
// (from the grid or the Stats page) or "__all__".
const FAMILY_FILTER_PREFIX = "family::";
const CHAPTER_CODE_RE = /^\s*[A-Za-z]{0,3}\d+[A-Za-z]?[.:)]?\s+/;

function openingFamily(chapter) {
  const m = String(chapter || "").match(/^\s*(?:[A-Za-z]{0,3}\d+[A-Za-z]?[.:)]?\s+)?(.+?)\s+[-–—]\s+\S/);
  return m ? m[1].trim() : null;
}

// The family a chapter belongs to: its opening, or the chapter itself when it names none
function familyKey(chapter) {
  return openingFamily(chapter) || chapter;
}

// A chapter's name without its code ("E8 Four Knights (3.Nc3 Nf6)" -> "Four Knights (3.Nc3 Nf6)")
function chapterTitle(chapter) {
  return String(chapter || "").replace(CHAPTER_CODE_RE, "") || chapter;
}

function familyFilterValue(side, key) {
  return `${FAMILY_FILTER_PREFIX}${side}::${key}`;
}

function parseFamilyFilter(chVal) {
  if (!chVal || !chVal.startsWith(FAMILY_FILTER_PREFIX)) return null;
  const rest = chVal.slice(FAMILY_FILTER_PREFIX.length);
  const i = rest.indexOf("::");
  return i < 0 ? null : { side: rest.slice(0, i), key: rest.slice(i + 2) };
}

// A colour on a continuous scale. Each stop is a value and a theme colour; a value between two gets
// a mix of them, measured on a log scale. Past either end it is that end's colour ("" for none).
function scaleColor(stops, value) {
  if (!(value > 0)) return "";
  const last = stops[stops.length - 1];
  if (value >= last[0]) return `var(${last[1]})`;
  let i = 0;
  while (value >= stops[i + 1][0]) i++;
  const [lo, loVar] = stops[i];
  const [hi, hiVar] = stops[i + 1];
  const f = (Math.log(value) - Math.log(lo)) / (Math.log(hi) - Math.log(lo));
  if (f <= 0) return `var(${loVar})`;
  return `color-mix(in oklab, var(${loVar}) ${Math.round((1 - f) * 1000) / 10}%, var(${hiVar}))`;
}

// A learned card's colour, by its memory in days: cerulean, sea-teal, then emerald as it nears
// mastered (21 days, seafoam). Its queue tile, its Memory pill and its memory strip slice use it.
const TILE_STOPS = [[1, "--hm-s1"], [5, "--hm-s2"], [21, "--hm-s3"]];

// Uniform column width tier for exercise/TOC grids, sized from a book's longest tile label
function gridCellWidth(maxLen) {
  return maxLen <= 2 ? "2.25rem" : maxLen <= 4 ? "3.1rem" : "3.6rem";
}

// "" for a card you have not started
function memoryColor(ex) {
  if (!ex.status) return "";
  if (ex.status === "failed") return "var(--bad)";
  return ex.mastered ? "var(--mat-mastered)" : scaleColor(TILE_STOPS, ex.stability);
}

// Every card's memory colour: the strongest first, then those to relearn, then the ones not started
function memoryColors(items) {
  const rank = (ex) => (!ex.status ? 3 : ex.status === "failed" ? 2 : ex.mastered ? 0 : 1);
  return [...items].sort((a, b) => rank(a) - rank(b) || (b.stability || 0) - (a.stability || 0)).map(memoryColor);
}

// A CSS background with one equal slice per colour, left to right ("" leaves a gap)
function stripBackground(colors) {
  if (!colors.some(Boolean)) return "none";
  const stops = [];
  for (let i = 0; i < colors.length; ) {
    let j = i + 1;
    while (j < colors.length && colors[j] === colors[i]) j++;
    const at = (n) => `${Math.round((n / colors.length) * 1e4) / 100}%`;
    stops.push(`${colors[i] || "transparent"} ${at(i)} ${at(j)}`);
    i = j;
  }
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

// A row's progress bar: one slice per card (or game) in its colour
function progBarHtml(colors) {
  return `<span class="prog-track" style="background-image: ${stripBackground(colors)}"></span>`;
}

// Clean recall in percent, from cerulean (a quarter or less) to seafoam (all of it)
const RECALL_STOPS = [[25, "--hm-s1"], [50, "--hm-s2"], [80, "--hm-s3"], [100, "--hm-s4"]];

// Fjord Glass score scale (cerulean -> sea-teal -> emerald -> seafoam) using --hm-s1..s4 stops.
// Anchored around realistic guess-the-move scores (<=50% cerulean, 75% sea-teal, 90% emerald, 100% seafoam).
function gameScoreColor(score) {
  const s = Math.max(0, Math.min(100, Number(score) || 0));
  const top = "color-mix(in oklab, var(--hm-s3) 40%, var(--hm-s4))";
  const stops = [
    [50, "var(--hm-s1)"],
    [75, "var(--hm-s2)"],
    [90, "var(--hm-s3)"],
    [100, top],
  ];
  if (s <= stops[0][0]) return stops[0][1];
  if (s >= stops[stops.length - 1][0]) return stops[stops.length - 1][1];
  let i = 0;
  while (s >= stops[i + 1][0]) i++;
  const [lo, loCol] = stops[i];
  const [hi, hiCol] = stops[i + 1];
  const f = (s - lo) / (hi - lo);
  if (f <= 0) return loCol;
  return `color-mix(in oklab, ${loCol} ${Math.round((1 - f) * 1000) / 10}%, ${hiCol})`;
}

// The virtual book of your own mistakes (exercises.py)
const MISTAKES_LABEL = "Game mistakes";

// Does an exercise or opening line pass the Chapter filter?
function itemInChapterFilter(item, chVal) {
  if (!chVal || chVal === "__all__") return true;
  const ch = item.event || "(No chapter)";
  const fam = parseFamilyFilter(chVal);
  if (fam) return item.side === fam.side && familyKey(ch) === fam.key;
  return ch === chVal;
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

function getNodeAtPly(root, targetPly) {
  let cur = root;
  let ply = 0;
  while (cur && ply < targetPly) {
    const nxt = getMainlineChild(cur);
    if (!nxt) break;
    cur = nxt;
    ply++;
  }
  return cur;
}

function extractTrapNote(trapNode) {
  if (!trapNode) return "";
  if (trapNode.comment) return trapNode.comment;
  let cur = trapNode.children?.[0] || null;
  const seq = [];
  while (cur) {
    seq.push(`${cur.move_label || cur.san}`);
    if (cur.comment) {
      return `${seq.join(" ")}: ${cur.comment}`;
    }
    cur = cur.children?.[0] || null;
  }
  return seq.length ? `Refuted by ${seq.join(" ")}.` : "Annotated mistake in your repertoire.";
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

// Copy a class's methods onto FirzanApp.prototype. Refuses to overwrite an existing method,
// so two files can't silently define the same name.
function mixinMethods(target, source) {
  for (const name of Object.getOwnPropertyNames(source.prototype)) {
    if (name === "constructor") continue;
    if (Object.prototype.hasOwnProperty.call(target.prototype, name)) {
      throw new Error(`${source.name}.${name} is already defined on ${target.name}`);
    }
    Object.defineProperty(target.prototype, name, Object.getOwnPropertyDescriptor(source.prototype, name));
  }
}

// ------------------------------------------------------------- Dark Cockpit thresholds
// Calibrated to surface the bottom ~10-25% anomalies while keeping nominal values quiet slate.
function dcAccClass(acc) {
  if (acc === null || acc === undefined) return "is-dim";
  if (acc < 60) return "bad";
  if (acc < 70) return "warn";
  return "";
}

function dcScoreClass(score, games = 3) {
  if (score === null || score === undefined) return "is-dim";
  if (games >= 3 && score < 40) return "bad";
  if (games >= 3 && score < 48) return "warn";
  return "";
}

function dcLapseClass(laps) {
  if (!laps) return "is-dim";
  if (laps >= 4) return "bad";
  if (laps >= 2) return "warn";
  return "";
}

// Compact memory length: "3.2d", "18d", "4.1mo" (as srs.format_stability on the server)
function formatStability(days) {
  if (days < 1) return `${Math.max(1, Math.round(days * 24))}h`;
  if (days < 10) return `${days.toFixed(1)}d`;
  return days < 90 ? `${Math.round(days)}d` : `${(days / 30).toFixed(1)}mo`;
}

function dcStabClass(stabDays, mastered = false) {
  if (stabDays === null || stabDays === undefined) return "is-dim";
  if (mastered || stabDays >= 21) return "mastered";
  if (stabDays < 1) return "warn";
  return "";
}

function dcRecallClass(retr) {
  if (retr === null || retr === undefined) return "is-dim";
  if (retr < 0.8) return "bad";
  if (retr < 0.9) return "warn";
  return "";
}

// ------------------------------------------------------------- 5-Review Micro-Trajectory Pips
const RATING_NAMES = { 1: "Again", 2: "Hard", 3: "Good", 4: "Easy" };

// "Good · Hard · Again", oldest first
const ratingsText = (ratings) => ratings.slice(-5).map((r) => RATING_NAMES[r] || r).join(" · ");

function recentPipsHtml(ratings, { withTitle = true } = {}) {
  const list = Array.isArray(ratings) ? ratings.slice(-5) : [];
  const padded = new Array(Math.max(0, 5 - list.length)).fill(0).concat(list);
  const label = list.length
    ? `Last ${list.length}: ${ratingsText(list)}`
    : "No reviews yet";
  const pips = padded.map((r) => `<i class="pip-sq p${r}"></i>`).join("");
  const attr = withTitle ? ` title="${escapeHtml(label)}"` : "";
  return `<span class="pips" aria-label="${escapeHtml(label)}"${attr}>${pips}</span>`;
}

// ------------------------------------------------------------- Hover popup
// An element with data-hud shows its figures in the popup in place of its title. Chart marks and grid
// tiles open it at once. data-hud-wait holds it back a moment, for anything the pointer often crosses
// on its way elsewhere; data-hud-above keeps it off the chart. "@name" in place of the figures asks a provider for them when it opens.
// Every other title shows in the popup too, as plain text, with a key at its end ("Undo (Ctrl+Z)") set apart.
const HUD_WAIT_MS = 350;
const TIP_WAIT_MS = 500;
const HUD_FOR = '[data-hud], [title]:not([title=""]), [data-_saved-title]';

function encodeHud(payload) {
  return escapeHtml(typeof payload === "string" ? payload : JSON.stringify(payload));
}

// The attributes of an element whose popup waits, and the title it replaces
function hudAttrs(payload, title) {
  return `title="${escapeHtml(title)}" data-hud="${encodeHud(payload)}" data-hud-wait`;
}

// The same, on an element already on the page (its title may be put away while the popup is open)
function setHud(el, payload, title = "") {
  el.dataset.hud = typeof payload === "string" ? payload : JSON.stringify(payload);
  el.dataset.hudWait = "";
  if ("_savedTitle" in el.dataset) el.dataset._savedTitle = title;
  else el.title = title;
}

// How well you know a group of cards, as the popup of a memory strip or a progress bar
function memoryHud(title, items, noun, note = "") {
  const total = items.length;
  const count = (test) => items.filter(test).length;
  const relearn = count((ex) => ex.status === "failed");
  const mastered = count((ex) => ex.mastered && ex.status !== "failed");
  const fresh = count((ex) => !ex.status);
  const share = (n) => (100 * n < total ? "<1" : Math.round((100 * n) / total));
  return {
    title,
    badge: `${total} ${noun}${total === 1 ? "" : "s"}`,
    rows: [
      ["Mastered", mastered, "var(--mat-mastered)"],
      ["Learned", total - mastered - relearn - fresh, "linear-gradient(90deg, var(--hm-s1), var(--hm-s2), var(--hm-s3))"],
      ["To relearn", relearn, "var(--bad)"],
      ["New", fresh, "var(--seam)"],
    ].filter(([, n]) => n).map(([k, n, dot]) => ({ k, v: `${n} · ${share(n)}%`, dot })),
    note,
  };
}

// providers: { name: (element) => figures }, for elements whose data-hud is "@name"
function initHoverHud(providers = {}) {
  const hud = document.getElementById("hover-hud");
  if (!hud || hud.dataset.bound) return;
  hud.dataset.bound = "1";
  let activeEl = null;
  let shown = false;
  let shownRaw = "";
  let timer = 0;
  let waitedUntil = 0; // when a popup that had waited was last open: the next one then opens at once
  let pointer = [0, 0];

  // In the top layer, so that it shows over an open dialog as well
  hud.popover = "manual";

  const restoreTitle = (el) => {
    if (el && el.dataset && "_savedTitle" in el.dataset) {
      if (el.title) { /* it was given a new one meanwhile */ }
      else if (el.dataset._savedTitle) el.setAttribute("title", el.dataset._savedTitle);
      else el.removeAttribute("title");
      delete el.dataset._savedTitle;
    }
  };

  const waits = (el) => !el.dataset.hud || el.hasAttribute("data-hud-wait");

  const close = () => {
    clearTimeout(timer);
    waitedUntil = shown && activeEl && waits(activeEl) ? performance.now() : 0;
    shown = false;
    hud.classList.add("hidden");
    hud.setAttribute("aria-hidden", "true");
    if (hud.matches(":popover-open")) hud.hidePopover();
  };

  const hide = () => {
    close();
    if (activeEl) restoreTitle(activeEl);
    activeEl = null;
  };

  const tipHtml = (text) => {
    const [, words, key] = text.match(/^(.*?)\s*\(((?:Ctrl\+)?(?:[A-Z]|Home|End|Delete|Esc|Space|[←→↑↓/]))\)$/s) || [null, text, ""];
    return `<div class="hud-tip"><span>${escapeHtml(words)}</span>${key ? `<kbd>${escapeHtml(key)}</kbd>` : ""}</div>`;
  };

  const position = (x, y) => {
    const pad = 12;
    const gap = 14;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = hud.getBoundingClientRect();
    let left = x + gap;
    let top = y + gap;
    if (activeEl.hasAttribute("data-hud-above")) { // over the whole of a chart, so as not to cover it
      left = x - rect.width / 2;
      top = Math.max(pad, activeEl.getBoundingClientRect().top - rect.height - 6);
    }
    if (left + rect.width + pad > vw) left = Math.max(pad, x - rect.width - gap);
    if (top + rect.height + pad > vh) top = Math.max(pad, y - rect.height - gap);
    hud.style.left = `${Math.round(left)}px`;
    hud.style.top = `${Math.round(top)}px`;
  };

  const renderHud = (el) => {
    const raw = el.dataset.hud;
    hud.classList.toggle("is-tip", !raw);
    if (!raw) {
      const text = (el.dataset._savedTitle || "").trim();
      // The whole of a text that is cut off, but not one that's there to read already
      if (!text || (text === el.textContent.trim() && el.scrollWidth <= el.clientWidth)) return false;
      hud.innerHTML = tipHtml(text);
      return true;
    }
    let data;
    try {
      data = raw.startsWith("@") ? providers[raw.slice(1).split(" ")[0]]?.(el) : JSON.parse(raw);
    } catch (_) {
      return false;
    }
    if (!data || !data.title) return false;
    const badgeHtml = data.badge
      ? `<span class="hud-badge${data.badgeCls ? ` is-${escapeHtml(data.badgeCls)}` : ""}">${escapeHtml(data.badge)}</span>`
      : data.value ? `<span class="hud-v">${escapeHtml(data.value)}</span>` : "";
    const barHtml = Array.isArray(data.bar) && data.bar.length
      ? `<div class="hud-bar">${data.bar.map((seg) => `<i style="width:${Number(seg.pct) || 0}%;background:${seg.color}"></i>`).join("")}</div>`
      : "";
    const rowsHtml = (data.rows || []).map((r) => {
      const val = Array.isArray(r.pips)
        ? recentPipsHtml(r.pips, { withTitle: false })
        : `<span class="hud-v${r.cls ? ` ${escapeHtml(r.cls)}` : ""}">${escapeHtml(r.v)}</span>`;
      const dot = r.dot ? `<i class="hud-dot" style="background:${r.dot}"></i>` : "";
      return `<div class="hud-row"><span class="hud-k">${dot}${escapeHtml(r.k)}</span>${val}</div>`;
    }).join("");
    const noteHtml = data.note ? `<div class="hud-note">${escapeHtml(data.note)}</div>` : "";
    const footHtml = (data.footLeft || data.footRight)
      ? `<div class="hud-foot"><span>${escapeHtml(data.footLeft || "")}</span>` +
        `<span${data.footRightCls ? ` class="${escapeHtml(data.footRightCls)}"` : ""}>${escapeHtml(data.footRight || "")}</span></div>`
      : "";
    hud.innerHTML = `<div class="hud-top"><span class="hud-title">${escapeHtml(data.title)}</span>${badgeHtml}</div>${barHtml}${rowsHtml}${noteHtml}${footHtml}`;
    shownRaw = raw;
    return true;
  };

  const show = () => {
    if (!document.contains(activeEl)) {
      hide();
      return;
    }
    if (!renderHud(activeEl)) {
      close();
      return;
    }
    shown = true;
    hud.classList.remove("hidden");
    if (!hud.matches(":popover-open")) hud.showPopover();
    hud.setAttribute("aria-hidden", "false");
    position(...pointer);
  };

  document.addEventListener("pointerover", (e) => {
    let el = e.target.closest?.(HUD_FOR);
    if (el && !el.dataset.hud && e.pointerType === "touch") el = null;
    pointer = [e.clientX, e.clientY];
    if (el === activeEl) return;
    if (activeEl) hide();
    if (!el) return;
    activeEl = el;
    // An empty title rather than none, or the browser would show a parent's
    el.dataset._savedTitle = el.getAttribute("title") || "";
    el.setAttribute("title", "");
    if (waits(el) && performance.now() - waitedUntil > 250) timer = setTimeout(show, el.dataset.hud ? HUD_WAIT_MS : TIP_WAIT_MS);
    else show();
  });

  document.addEventListener("pointermove", (e) => {
    pointer = [e.clientX, e.clientY];
    if (activeEl?.title) { // it was given a new one while the pointer is on it
      activeEl.dataset._savedTitle = activeEl.title;
      activeEl.title = "";
      if (shown) renderHud(activeEl);
    }
    if (!shown && !activeEl?.dataset.hud?.startsWith("@graph")) return;
    if (!document.contains(activeEl)) {
      hide();
      return;
    }
    if (activeEl.dataset.hud && activeEl.dataset.hud !== shownRaw) show();
    else position(...pointer);
  });

  document.addEventListener("pointerout", (e) => {
    if (!activeEl) return;
    const to = e.relatedTarget?.closest?.(HUD_FOR);
    if (to !== activeEl) hide();
  });

  // Until the pointer has left it, and without the browser showing the title instead
  const dismiss = () => {
    close();
    waitedUntil = 0;
  };
  document.addEventListener("pointerdown", dismiss, true);
  document.addEventListener("scroll", dismiss, true);
  window.addEventListener("blur", hide);
  document.addEventListener("keydown", dismiss, true);
}
