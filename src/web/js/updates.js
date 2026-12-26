/**
 * Firzan: the strip above the page when this copy of the app is behind GitHub, or has commits that aren't
 * there yet (updates.py). It stays until you close it, and comes back at the next start if it still holds.
 */
mixinMethods(FirzanApp, class Updates {
  _bindUpdates() {
    document.getElementById("update-bar").addEventListener("click", (e) => {
      if (!e.target.closest("button")) return;
      this._updatesClosed = true;
      this._renderUpdateBar();
    });
  }

  _renderUpdateBar() {
    const u = this.state?.desktop?.updates;
    const bar = document.getElementById("update-bar");
    clearTimeout(this._updatesTimer);
    // Found a moment after the page opened: ask for it, rather than wait for the next look at what changed
    if (u?.looking && !SCID_REMOTE) this._updatesTimer = setTimeout(() => this._checkForChanges(), 3000);
    const show = Boolean(u) && !u.looking && !this._updatesClosed && !SCID_REMOTE;   // only the PC itself can do something about it
    bar.classList.toggle("hidden", !show);
    if (!show) return;
    const commits = (n) => `${n} commit${n === 1 ? "" : "s"}`;
    let title, text;
    if (u.behind) {
      title = `${u.behind} update${u.behind === 1 ? "" : "s"} on GitHub.`;
      const then = [
        u.packages && "run pip install -r requirements.txt",
        u.launcher && "run Build Launcher.ps1",
      ].filter(Boolean);
      text = `Pull ${u.behind === 1 ? "it" : "them"}, ${then.length ? `${then.join(", ")}, ` : ""}then restart the app.`;
      if (u.ahead) text += ` This PC also has ${commits(u.ahead)} that ${u.ahead === 1 ? "isn’t" : "aren’t"} on GitHub, so the two will need merging.`;
      if (u.uncommitted) text += " You have uncommitted changes here.";
    } else {
      title = `${commits(u.ahead)} on this PC ${u.ahead === 1 ? "isn’t" : "aren’t"} on GitHub yet.`;
      text = `Push ${u.ahead === 1 ? "it" : "them"} before you go on with the app on another PC.`;
    }
    bar.innerHTML = `<p><strong>${title}</strong> ${text}</p>
      <button type="button" class="btn btn-ghost btn-sm">Close</button>`;
  }
});
