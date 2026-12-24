/**
 * Firzan: your data on more than one computer, through a folder that OneDrive syncs
 * (sharing.py). The setting for the folder, and the strip above the page when the app needs you.
 */
mixinMethods(FirzanApp, class Sharing {
  _bindSharing() {
    document.getElementById("btn-browse-sharing").onclick = async () => {
      await this.browseFolder("set-sharing-folder");
      this._renderSharing();
    };
    document.getElementById("btn-sharing").onclick = () => {
      const on = this.state?.desktop?.sharing?.folder;
      if (on && !window.confirm(`Stop sharing?\n\nYour data stays on this PC, and the files in ${on} stay there too. They are no longer kept up to date.`)) return;
      this._postSharing("folder", { folder: on ? "" : document.getElementById("set-sharing-folder").value.trim() });
    };
    document.getElementById("sharing-bar").addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (btn?.dataset.keep) this._chooseBooks(btn.dataset.keep);
      else if (btn) this.openSettings("devices");
    });
  }

  async _postSharing(what, body) {
    this._sharingBusy = true;
    this._renderSharing();
    try {
      const res = await apiPost(`/api/sharing/${what}`, body);
      if (res.error) {
        this.showToast(res.error, "bad", 7000);
        return;
      }
      this._takeFreshState(res);
    } catch (err) {
      this.showToast(err.message, "bad");
    } finally {
      this._sharingBusy = false;
      this._renderSharing();
    }
  }

  _chooseBooks(keep) {
    const c = this.state?.desktop?.sharing?.conflict;
    if (!c) return;
    const [kept, lost] = keep === "mine" ? ["this PC", c.name] : [c.name, "this PC"];
    if (!window.confirm(`Keep the books from ${kept}?\n\nThey replace the ones on ${lost}, which are kept as a copy in the app's data\\backups folder there. Your reviews from both PCs are combined.`)) return;
    this._postSharing("choose", { id: c.id, keep });
  }

  // Settings > App & devices
  _renderSharing() {
    const s = this.state?.desktop?.sharing;
    document.getElementById("settings-sharing").classList.toggle("hidden", !s);
    if (!s) return;
    const input = document.getElementById("set-sharing-folder");
    const btn = document.getElementById("btn-sharing");
    btn.disabled = Boolean(this._sharingBusy);
    if (this._sharingBusy) {   // the status is of no use until it is done
      document.getElementById("sharing-status").innerHTML = `<div class="field-hint">Reading the folder…</div>`;
      return;
    }
    const on = Boolean(s.folder);
    input.disabled = on || SCID_REMOTE;
    if (on) input.value = s.folder;
    else if (!input.value && document.activeElement !== input) input.value = s.suggested;
    document.getElementById("btn-browse-sharing").classList.toggle("hidden", on);
    btn.textContent = on ? "Stop sharing" : "Turn on";
    btn.className = `btn ${on ? "btn-ghost" : "btn-secondary"} btn-sm local-only`;
    const lines = [];
    if (s.error) lines.push(["err", s.error]);
    if (s.conflict) lines.push(["err", `Your books were changed on ${s.conflict.name} too. Close Settings to choose which to keep.`]);
    if (on && !s.error) {
      lines.push(["", s.waiting || !s.saved ? "Your latest changes will be saved in a moment." : `This PC (${s.computer}): saved ${formatRelativeTime(s.saved)}.`]);
      for (const o of s.others) lines.push(["", `${o.name}: last saved ${formatRelativeTime(o.saved)}.`]);
      if (!s.others.length) lines.push(["", "No other PC yet. Choose the same folder in the app there."]);
      if (s.note) lines.push(["", s.note]);
      const r = s.restored;
      if (r) lines.push(["", `${this._restoredText(r.parts, r.name || "this PC’s last copy")} (${formatRelativeTime(r.at)})`]);
    }
    document.getElementById("sharing-status").innerHTML =
      lines.map(([cls, text]) => `<div class="field-hint ${cls}">${escapeHtml(text)}</div>`).join("");
  }

  _restoredText(parts, from) {
    const what = parts.map((p) => (p === "library" ? "books" : "reviews")).join(" and ");
    return `Your ${what} had gone missing on this PC. They were restored from ${from}.`;
  }

  // Above the page: only when something needs you
  _renderSharingBar() {
    const s = this.state?.desktop?.sharing;
    const bar = document.getElementById("sharing-bar");
    const c = s?.conflict;
    bar.classList.toggle("hidden", !c && !s?.error);
    if (c) {
      const names = c.books.slice(0, 3).map((b) => b.name + (b.only ? ` (only on ${b.only === "mine" ? "this PC" : c.name})` : ""));
      const more = c.books.length > 3 ? ` and ${c.books.length - 3} more` : "";
      bar.innerHTML = `<p><strong>Your books were changed on this PC and on ${escapeHtml(c.name)}.</strong>
          Different: ${escapeHtml(names.join(", ") + more)}. Which ones do you want to keep?</p>
        <button type="button" class="btn btn-secondary btn-sm" data-keep="mine" title="Last changed ${escapeHtml(formatRelativeTime(c.mine))}">This PC’s books</button>
        <button type="button" class="btn btn-secondary btn-sm" data-keep="theirs" title="Last changed ${escapeHtml(formatRelativeTime(c.theirs))}">${escapeHtml(c.name)}’s books</button>`;
    } else if (s?.error) {
      bar.innerHTML = `<p><strong>Your data isn’t being shared right now.</strong> It is saved on this PC. ${escapeHtml(s.error)}</p>
        <button type="button" class="btn btn-secondary btn-sm">Settings</button>`;
    }
    const at = s?.taken?.at || 0;
    if (at > (this._sharingSeen ?? 0) && Date.now() / 1000 - at < 120) {
      const from = s.taken.name || "this PC’s last copy";
      if (s.taken.restored?.length) this.showToast(this._restoredText(s.taken.restored, from), "good", 12000);
      else this.showToast(`Loaded your latest changes from ${from}.`, "good", 5000);
    }
    this._sharingSeen = Math.max(at, this._sharingSeen ?? 0);
  }
});
