// Delayed recall is a separate population from all attempts and the live schedule.
mixinMethods(ScidDrillsApp, class InsightMethods {
  _renderInsights() {
    const host = document.getElementById("insights");
    const {scope, games, insights, lichess, summary} = this.statsData;
    const days = this.recallDays || 30;
    const data = insights?.[days] || {groups:{}, sources:[], mistakes:[]};
    const filters = scope === "exercises" ? ["All", "Book exercises", "Personal cards"] : [];
    const group = filters.length && filters.includes(this.exerciseGroup) ? this.exerciseGroup : "All";
    const choices = (items, selected, key) => items.map(v =>
      `<button class="scope-btn" data-${key}="${v}"
        title="${key==="group" ? "Filter delayed recall to this group. The schedule below stays unchanged." :
          scope==="lichess" ? "Use the last "+v+" days of training. The imported game period stays unchanged." :
          "Compare the last "+v+" days with the preceding "+v+" days."}" aria-pressed="${v===selected}">${v}${key==="days"?" days":""}</button>`).join("");
    const switcher = `<div class="insight-controls">${choices(filters,group,"group")}</div>
      <div class="insight-controls">${choices([7,30,90],days,"days")}</div>`;
    const percent = (n,d) => d ? Math.round((n||0)*100/d)+"%" : "—";
    const share = (n,d) => d ? `${percent(n,d)} · ${n||0}/${d}` : "—";
    const rate = m => share(m?.clean,m?.total);
    const meter = m => `<span class="recall-meter"><i style="--pct:${m.total ? Math.round((m.clean||0)*100/m.total) : 0}%"></i></span>`;
    const metric = (label,value,note) => `<div><span>${label}</span><strong>${value}</strong><small>${note}</small></div>`;
    const panel = (heading,content,options="") => `<header><h2>${heading}</h2>${options}</header>${content}`;
    const inbox = '<button class="btn btn-secondary btn-xs" title="Decide which recurring opening deviations to practise or set aside." data-inbox>Opening inbox →</button>';
    host.onclick = e => {
      const button = e.target.closest("button");
      if (!button) return;
      const d = button.dataset;
      if ("games" in d) return this.showPage("games");
      if ("missed" in d) {
        this.showPage("drills",false,true);
        document.getElementById("queue-search").value = "";
        this.state.settings.filter_chapter = "__all__";
        document.getElementById("filter-status").value = "all";
        const book = document.getElementById("filter-db");
        book.value = d.missed;
        book.dispatchEvent(new Event("change"));
        return;
      }
      if ("inbox" in d) return this.openInbox();
      if (d.compare) {
        if (d.compare === "exercises") this.exerciseGroup = d.filter || "All";
        return this.setStatsScope(d.compare);
      }
      if (d.practice) {
        this._statsReturn = true;
        return this._practice(d.practice,Number(d.ply));
      }
      if (d.days) this.recallDays = Number(d.days);
      if (d.group) this.exerciseGroup = d.group;
      this._renderInsights();
      host.querySelector(d.days ? "[data-days][aria-pressed=true]" : "[data-group][aria-pressed=true]")?.focus();
    };

    if (scope === "games") {
      const missed = this.state.exercises.find(r=>r.db_name==="__missed_game_moves__");
      const links = (missed ? `<button class="btn btn-secondary btn-xs" title="Browse the missed moves book without starting a drill." data-missed="${escapeHtml(missed.db_label)}">Missed game moves →</button>` : "") +
        '<button class="btn btn-secondary btn-xs" title="Open the master game collection for guess-the-move practice." data-games>Browse games →</button>';
      const score = (title, row) => metric(title,row?.count ? row.score+"%" : "—", `${row?.count||0} attempts`);
      host.innerHTML = panel("Guess the move", `<div class="insight-values">
        ${score("First plays",games.first_plays)}${score("Replays",games.replays)}
        ${metric("Engine-approved alternatives",games.approved||0,"Equal or better on the first try")}
        </div><small>Average attempt scores across recorded games. Each game's earliest scored attempt counts as its first play.</small>`,links);
      return;
    }
    if (scope === "lichess") {
      const an = lichess?.analysis;
      if (!an?.games) {
        host.innerHTML = "";
        return;
      }
      const side = this.lcSide || "all";
      const key = (db,r) => JSON.stringify([db,r.side,r.chapter]);
      const training = new Map(data.sources.map(r=>[key(r.db,r),r.current]));
      const chapters = (an.chapters || []).filter(r=>side==="all" || r.side===side)
        .sort((a,b)=>b.you-a.you || b.games-a.games);
      const months = this.state.settings?.lichess_months ?? 12;
      const rows = chapters.map(r=>{
        const m = training.get(key(r.db_name,r));
        return `<tr><td>${escapeHtml(r.side+" · "+r.chapter)}</td><td>${m?.total?meter(m):""}${rate(m)}</td>
          <td>${r.games}</td><td>${r.you||0}</td><td>${r.opp||0}</td><td>${r.score==null?"—":r.score+"%"}</td></tr>`;
      });
      host.innerHTML = panel("Repertoire in play", `<p>Clean recall over ${days} days alongside ${months?"the last "+months+" months of":"all"} imported games.
        Departures show who left the repertoire first. Only games matched to a chapter appear here.</p>
        ${this._insightTable(["Chapter","Clean recall","Games","You left","They left","Score"],rows,"No matching chapters yet.")}`,switcher+inbox);
      return;
    }

    const {current:c={}, previous:p={}} = data.groups[group] || {};
    const delta = c.total && p.total ? Math.round(100*((c.clean||0)/c.total-(p.clean||0)/p.total)) : null;
    const change = delta===null ? "—" : `${delta>0?"+":""}${delta} pp`;
    const sources = data.sources.filter(r=>group==="All" || r.group===group);
    const ids = new Set(sources.map(r=>r.db));
    const repeat = data.mistakes.find(m=>ids.has(this._findRow(m.id)?.db_name));
    const sourceName = (label,side,chapter) => {
      if (scope!=="all") return escapeHtml(chapter ? (side||label)+" · "+chapter : label);
      const target = label==="Openings" ? "openings" : "exercises";
      return `<button class="btn btn-ghost btn-xs" title="Open the detailed recall breakdown for this category." data-compare="${target}" data-filter="${label}">${label} →</button>`;
    };
    const rows = (scope==="all" ? ["Openings","Book exercises","Personal cards"].map(label=>({
      label,...data.groups[label]
    })) : sources.slice().sort((a,b)=>(b.current.total||0)-(a.current.total||0))).filter(r=>r.current?.total || r.previous?.total)
      .map(({label,side,chapter,current:m,previous})=>`<tr>
        <td>${sourceName(label,side,chapter)}</td>
        <td>${m.total?meter(m):""}${rate(m)}</td><td>${rate(previous)}</td><td>${m.hint||0}</td><td>${m.miss||0}</td></tr>`);
    const extra = scope==="openings" ?
      metric("From move one",rate(data.groups.full?.current),"Clean recall")+
      metric("From branch",rate(data.groups.branch?.current),"Clean recall") :
      scope==="exercises" ? metric("First move",share(c.first_clean,c.first_n),"Unassisted")+
      metric("Full solution",share(c.complete,c.lines),"Multi-move exercises") :
      metric("Assisted",c.hint||0,"Hint, correction or Hard")+metric("Missed",c.miss||0,"Rated Again");
    const practice = repeat ? `<div class="insight-tip">${escapeHtml(this._findRow(repeat.id).event)} ·
      ${repeat.count} delayed reviews with an error at ply ${repeat.ply+1}
      <button class="btn btn-secondary btn-xs" title="Retry this decision without changing its grade or due date." data-practice="${escapeHtml(repeat.id)}" data-ply="${repeat.ply}">Practise ungraded →</button></div>` : "";
    host.innerHTML = panel("Delayed recall", `<div class="insight-values">
      ${metric("Clean recall",percent(c.clean,c.total),`${c.clean||0} of ${c.total||0} reviews`)}
      ${metric("Change",change,`Prior ${days} days · ${rate(p)}`)}
      ${extra}${scope==="all" ? metric("Due now",summary.due||0,`${summary.ex_due||0} exercises · ${summary.op_due||0} openings`) :
        metric("Median time",c.seconds?this._duration(c.seconds):"—","Per timed review")}
      </div>
      ${this._insightTable([scope==="all"?"Training":"Source","Clean recall","Previous","Assisted","Missed"],rows,
        "No delayed reviews in either period. New cards and same-day retries are excluded.")}
      ${practice}
      <details><summary>How recall is counted</summary>First attempt per card per study day, at least 12 hours after the last review.
      Clean means Good or Easy without help or errors. Change is in percentage points. Missing measurements are shown as a dash.
      First moves and starting positions are only available for newly recorded reviews. Filters apply to this panel. The schedule below includes all sources in this tab.</details>`,
      switcher+(scope==="openings"?'<button class="btn btn-secondary btn-xs" title="Compare chapter recall with departures in your imported games." data-compare="lichess">Compare with Lichess →</button>':""));
  }

  _insightTable(labels, rows, empty) {
    if (!rows.length) return `<p>${empty}</p>`;
    const table = items => `<div class="insight-scroll"><table><thead><tr>${labels.map(t=>`<th>${t}</th>`).join("")}</tr></thead>
      <tbody>${items.join("")}</tbody></table></div>`;
    return table(rows.slice(0,3)) + (rows.length>3 ?
      `<details><summary>Show ${rows.length-3} more</summary>${table(rows.slice(3))}</details>` : "");
  }
});
