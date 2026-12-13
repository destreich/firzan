/** SCID Drills: start the app once every script has loaded. */
window.addEventListener("DOMContentLoaded", () => {
  window.app = new ScidDrillsApp();
});


// Native title tooltips handle the mouse. Show the same descriptions when tabbing.
window.addEventListener("DOMContentLoaded", () => {
  const tip = document.createElement("div");
  tip.className = "keyboard-tip";
  tip.setAttribute("aria-hidden", "true"); // The button already exposes its title.
  document.body.append(tip);
  let timer;
  function hide() {
    clearTimeout(timer);
    tip.hidden = true;
  }
  hide();
  document.addEventListener("focusin", e => {
    hide();
    const button = e.target.closest("button[title]");
    if (!button) return;
    timer = setTimeout(() => {
      if (!button.title || !button.matches(":focus-visible") || !button.getClientRects().length) return;
      const rect = button.getBoundingClientRect();
      tip.textContent = button.title;
      tip.hidden = false;
      const x = rect.left + (rect.width - tip.offsetWidth) / 2;
      const y = rect.bottom + 8;
      tip.style.left = Math.max(8, Math.min(x, innerWidth - tip.offsetWidth - 8)) + "px";
      tip.style.top = Math.max(8, y + tip.offsetHeight + 8 <= innerHeight ? y : rect.top - tip.offsetHeight - 8) + "px";
    }, 450);
  });
  for (const event of ["focusout", "pointerdown", "pointermove", "scroll", "resize", "blur"]) {
    window.addEventListener(event, hide, true);
  }
  window.addEventListener("keydown", e => {
    if (e.key === "Escape" && !tip.hidden) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
    hide();
  }, true);
});
