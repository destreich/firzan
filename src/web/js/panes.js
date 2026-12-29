// The lines between the panes, on every page: dragged, moved with the arrow keys, or put back with a double
// click. A pane's size is a percentage of what the panes share, in a CSS variable that its page's styles use.
// While it isn't set, the styles decide.

// `root`: the element with the lines ([data-split="name"]) and the variables. `sizes`: { name: [usual, least, most] }.
// `saved`: the sizes chosen so far, changed here. `keep`: remember them. `moved`: after every change.
// Returns a function that puts every line where the sizes it is given say.
function paneSplits(root, sizes, saved, { prefix, keep, moved = () => {} }) {
  const lines = [...root.querySelectorAll("[data-split]")];
  const place = (el, value) => {
    const name = el.dataset.split;
    const [usual, least, most] = sizes[name];
    if (Number.isFinite(value)) saved[name] = Math.max(least, Math.min(most, value));
    else delete saved[name];
    if (name in saved) root.style.setProperty(`${prefix}${name}`, `${saved[name]}%`);
    else root.style.removeProperty(`${prefix}${name}`);
    el.setAttribute("aria-valuenow", String(Math.round(saved[name] ?? usual)));
    moved();
  };
  for (const el of lines) {
    const rows = el.classList.contains("is-row");
    // The size that puts the line at a point: that of the pane before it. With data-from-end the pane after it
    // gets the size, and the variable holds what that leaves of the whole.
    const sizeAt = (point) => {
      const [start, end, length] = rows ? ["top", "bottom", "height"] : ["left", "right", "width"];
      const all = el.parentElement.getBoundingClientRect();
      if (el.hasAttribute("data-from-end")) {
        const ends = [...el.parentElement.children].filter((e) => e.getClientRects().length).map((e) => e.getBoundingClientRect()[end]);
        const after = Math.max(...ends) - el.nextElementSibling.getBoundingClientRect()[end]; // what stands below that pane
        return 100 * (point + after - all[start]) / all[length];
      }
      let pane = el.previousElementSibling;
      while (pane.dataset.split || !pane.getClientRects().length) pane = pane.previousElementSibling;
      return 100 * (point - pane.getBoundingClientRect()[start]) / all[length];
    };
    place(el, saved[el.dataset.split]);
    el.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      el.classList.add("is-dragged");
    });
    el.addEventListener("pointermove", (e) => {
      if (el.hasPointerCapture(e.pointerId)) place(el, sizeAt(rows ? e.clientY : e.clientX));
    });
    el.addEventListener("lostpointercapture", () => {
      el.classList.remove("is-dragged");
      keep();
    });
    el.addEventListener("dblclick", () => {
      place(el, NaN);
      keep();
    });
    el.addEventListener("keydown", (e) => {
      const by = { [rows ? "ArrowUp" : "ArrowLeft"]: -2, [rows ? "ArrowDown" : "ArrowRight"]: 2 }[e.key];
      if (!by) return;
      e.preventDefault();
      e.stopPropagation();
      const at = el.getBoundingClientRect();
      place(el, sizeAt(rows ? at.top : at.left) + by); // from where it is, which the window may have limited
      keep();
    });
  }
  return (panes) => lines.forEach((el) => place(el, panes[el.dataset.split]));
}

// The pages other than Games, which keeps its panes with the rest of its layout (viewer.js).
// %: usual, least, most. "board" and "solution" are for Drills, Openings and Guess the Move, "focus" for focus mode.
const PANE_SIZES = {
  board: [45, 20, 78], focus: [72, 35, 80], solution: [40, 8, 85],
  explorer: [44, 22, 72], stats: [45, 25, 75], lichess: [54, 25, 75],
};

mixinMethods(FirzanApp, class PanesMethods {
  // As on the Games page, the browser keeps the sizes for this window, and the settings for the next start
  _initPanes() {
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem("pane_sizes")) || {};
    } catch (_) {}
    let timer = 0;
    const keep = () => {
      localStorage.setItem("pane_sizes", JSON.stringify(saved));
      if (SCID_REMOTE) return; // your other devices each keep their own
      clearTimeout(timer);
      timer = setTimeout(() => apiPost("/api/settings", { pane_sizes: saved }).catch(() => {}), 300);
    };
    const moved = () => this._updateBoardSize();
    const placers = [".drill-grid", "#xp-grid", "#stats-split-workspace", "#stats-lichess"].map((root) =>
      paneSplits(document.querySelector(root), PANE_SIZES, saved, { prefix: "--split-", keep, moved: root === ".drill-grid" ? moved : undefined }));
    this._placePanes = (sizes) => placers.forEach((place) => place(sizes));
  }

  // The app has started: the sizes as they were left the last time
  _restorePanes() {
    const reloaded = sessionStorage.getItem("panes_restored"); // then the window's own copy is the latest
    sessionStorage.setItem("panes_restored", "1");
    if (SCID_REMOTE || reloaded) return;
    const kept = this.state.settings.pane_sizes || {};
    localStorage.setItem("pane_sizes", JSON.stringify(kept));
    this._placePanes(kept);
  }
});
