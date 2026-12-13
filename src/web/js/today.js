/* Daily queues use the same drill and game controllers as manual reviews. */
mixinMethods(ScidDrillsApp, class Today {
  _initToday() {
    const el = id=>document.getElementById(id);
    el("study-options").onclick=()=>this.openSettings("drills");
    el("today-content").onclick=e=>this._todayAction(e).catch(err=>this.showToast(err.message,"bad"));

    setInterval(()=>{
      const clock=el("thinking-clock");
      if (clock && this.study) clock.textContent=this._duration((Date.now()-this.study.started)/1000);
      if (this.activePage==="today" && !document.hidden && this.state && Date.now()-this._lastDashboard>30000)
        this._refreshToday();
    },1000);
  }

  _duration(sec) {
    const n=Math.max(0,Math.floor(sec));
    return Math.floor(n/60)+"m "+String(n%60).padStart(2,"0")+"s";
  }

  _kind(row) { return row.personal?"personal":row.kind; }

  _left(kind) {
    const limit=this.state?.training?.limits?.[kind];
    if (!limit) return 0;
    const cap=kind==="exercise"?this.state.settings.new_per_day:
      kind==="opening"?this.state.settings.opening_new_per_day:limit.cap;
    const allowed=this._training().adaptive?Math.min(cap,limit.recommended):cap;
    return Math.max(0,allowed-limit.started);
  }

  _smartScore(row) {
    const data=this.state.training;
    const overdue=(Date.now()/1000-row.due)/86400;
    const priority=data?.inbox?.filter(r=>r.source===row.id && !["dismiss","intentional"].includes(r.decision)) || [];
    const score=priority.reduce((n,r)=>n+(r.decision==="priority"?100:10)+r.weight*r.count/r.exposure,0);
    return (row.status==="failed"?10000:0)+(overdue>=2?1000:0)+Math.min(50,overdue)+
      Math.min(200,score)+Math.min(8,row.lapses||0)+Math.min(4,data?.exposure?.[row.id]||0);
  }

  _planRows(preset) {
    const groups=["opening","exercise","personal"];
    const rows=[...this.state.openings,...this.state.exercises];
    const pool=groups.map(k=>rows.filter(e=>this._kind(e)===k));
    const plans=[];
    const smart=this._training().order!=="recall";
    const score=smart ? r=>this._smartScore(r) : r=>(r.status==="failed"?2:1)-(r.retrievability??0);
    for (const status of ["due","new"]) {
      if ((preset==="reviews" && status==="new") || (preset==="new" && status==="due")) continue;
      const blocks=pool.map((p,i)=>{
        if (groups.includes(preset) && preset!==groups[i]) return [];
        let list=p.filter(e=>e.state===status);
        if (status==="new") return list.slice(0,this._left(groups[i]));
        list.sort((a,b)=>score(b)-score(a));
        if (i===0 && smart) {
          for (let j=1;j<list.length;j++) {
            if (list[j-1].event!==list[j].event) continue;
            const idx=list.findIndex((e,k)=>k>j && e.event!==list[j].event &&
              this._smartScore(list[j])-this._smartScore(e)<3);
            if (idx>0) [list[j],list[idx]]=[list[idx],list[j]];
          }
        }
        return list;
      });
      while (blocks.some(b=>b.length)) {
        blocks.sort((a,b)=>status==="new"?0:(b.length?score(b[0]):-1)-(a.length?score(a[0]):-1));
        for (const b of blocks) plans.push(...b.splice(0,this._training().interleave?1:4));
      }
    }
    return plans;
  }

  async _refreshToday() {
    this._lastDashboard=Date.now();
    try {
      const fresh=await apiGet("/api/state");
      if (this.activePage!=="today") return;
      this.applyServerState(fresh);
      this._renderToday();
    } catch (err) {this.showToast(err.message,"bad");}
  }

  openInbox() {
    this.showPage("today");
    this._showInbox = true;
    this._renderToday();
  }

  _renderToday() {
    if (!this.state?.training || this.activePage!=="today") return;
    const el=document.getElementById("today-content");
    const {limits,inbox}=this.state.training;
    const rows=[...this.state.openings,...this.state.exercises];
    const labels={opening:"Openings",exercise:"Book exercises",personal:"Personal cards"};
    const descriptions={opening:"Repertoire lines",exercise:"Imported drill books",personal:"Games and recurring training mistakes"};
    const retries=rows.filter(r=>r.status==="failed" && r.state==="later").sort((a,b)=>a.due-b.due);
    const selected=this._preset || "daily";
    const plan=this._planRows(selected);
    const due=plan.filter(r=>r.state==="due").length;
    const fresh=plan.length-due;
    const counts=[due && due+" due",fresh && fresh+" new"].filter(Boolean).join(" · ");
    const title=plan.length?counts:"Nothing available for this selection";
    const cards=Object.entries(labels).map(([k,label])=>{
      const group=rows.filter(r=>this._kind(r)===k);
      const count=group.filter(r=>r.state==="due").length;
      const waiting=group.filter(r=>r.state==="new").length;
      const can=Math.min(waiting,this._left(k));
      return `<div class="overview-row">
        <div><strong>${label}</strong><small>${descriptions[k]}</small></div>
        <div class="overview-count">${count} due &nbsp; <span>+ ${can} new</span></div>
        <div class="study-actions">
        <button data-start="${k}" title="Study due and available new cards in this category, regardless of the plan selected above." class="btn btn-secondary btn-sm" aria-label="Study ${label}" ${count+can?"":"disabled"}>Study</button>
        ${waiting && !can?`<button data-extra="${k}" title="Study extra new cards in this category without changing your daily limit." class="btn btn-ghost btn-sm">Keep going</button>`:""}</div></div>`;
    }).join("");
    const allowances=Object.entries(labels).map(([k,label])=>{
      const l=limits[k];
      const reason=l.heavy?"Heavy review load":l.sample<20?"Building recall history":l.recall+"% adjusted recall · "+l.sample+" reviews";
      return `<p>${label} · ${l.started} / ${l.cap} new started · Suggested ${l.recommended} · ${reason}</p>`;
    }).join("");
    const open=inbox.filter(r=>!r.decision && r.recent>0);
    const reviewed=inbox.filter(r=>r.decision);
    const decisions = {
      drill: "Save this position in Opening weaknesses and practise it now without grading. The card stays in Drills for future reviews.",
      priority: "Give this line more weight when it’s due in Today’s Smart review. Its due date stays the same.",
      intentional: "Mark this move as deliberate and stop boosting the line for this deviation. Your repertoire stays unchanged.",
      dismiss: "Set this aside without marking it deliberate. Like Intentional, this removes the deviation’s review boost.",
      restore: "Clear the decision. The deviation returns to the inbox if seen in the last 30 days."
    };
    const inboxRow=r=>`<div class="decision"><div><b>${escapeHtml(r.side+" · "+r.path)}</b>
      <p>${escapeHtml(r.move)} instead of ${escapeHtml(r.expected)} · ${r.count} / ${r.exposure} games · ${r.recent} in 30 days</p></div>
      <div class="study-actions" data-inbox="${r.id}">${(r.decision?[["restore","Undo "+r.decision]]:[
        ["drill","Drill position"],["priority","Prioritize"],["intentional","Intentional"],["dismiss","Dismiss"]])
        .map(([k,v])=>`<button class="btn btn-secondary btn-xs" data-decide="${k}" title="${decisions[k]}${r.decision==="drill"?" The saved drill card stays in Drills.":""}">${v}</button>`).join("")}</div></div>`;
    const inboxTitle="Opening inbox · "+open.length;
    const heading=document.querySelector("#page-today h1");
    heading.textContent=this._showInbox?"Opening inbox":"Today";
    document.getElementById("nav-today").classList.toggle("active",!this._showInbox);
    document.getElementById("nav-inbox").classList.toggle("active",!!this._showInbox);
    if(this._showInbox){
      const expanded=el.querySelector("#reviewed-inbox")?.open;
      el.innerHTML=`<div class="overview-head"><h3>${inboxTitle}</h3><button class="btn btn-secondary btn-sm" data-return title="Return to the review overview without starting a card.">Back to Today</button></div>
        <div class="study-card"><p>Repeated deviations played at least once in the last 30 days.</p>
        ${open.map(inboxRow).join("")||"<p>No recent deviations waiting for review.</p>"}
        ${reviewed.length?`<details id="reviewed-inbox" ${expanded?"open":""}><summary>Reviewed decisions</summary>${reviewed.map(inboxRow).join("")}</details>`:""}</div>`;
      return;
    }
    const expanded=el.querySelector("#allowances")?.open;
    const presetHelp = {
      reviews: "Preview only cards due for review. No new cards will be introduced.",
      daily: "Preview due cards followed by new cards within today’s limits.",
      new: "Preview only new cards within today’s limits. Due reviews will wait."
    };
    const revisit=el.querySelector("#history-panel")?.open;
    el.innerHTML=`<div class="overview-head"><small>${escapeHtml(this.state.study_day)} · ${this._training().adaptive?"Using suggested limits":"Using your daily limits"}</small>
      <div class="overview-choices" id="study-preset" role="group" aria-label="Review selection">
      ${Object.entries({reviews:"Due only",daily:"Due + new",new:"New only"}).map(([k,v])=>
        `<button class="btn btn-ghost btn-sm" aria-pressed="${selected===k}" data-preset="${k}" title="${presetHelp[k]}">${v}</button>`).join("")}</div></div>
      <div class="study-hero"><div><small>${this._training().order==="recall"?"Lowest recall first":"Smart review"}</small>
      <h2>${title}</h2>
      <p>${Object.keys(labels).map(k=>[labels[k],plan.filter(r=>this._kind(r)===k).length]).filter(([,n])=>n).map(([name,n])=>name+" · "+n).join("　")}</p>
      ${retries.length?"<p>"+retries.length+" retries pending · next in "+escapeHtml(retries[0].due_text)+"</p>":""}</div>
      <button class="btn btn-primary" data-start="preset" title="Start the selected plan. Each graded review saves as you go." ${plan.length?"":"disabled"}>${selected==="new"?"Start new cards":"Start review"}</button></div>
      <div class="overview-head"><h3>Study by category</h3><small>All available cards</small></div>
      <div class="study-card overview-list">${cards}</div>
      <details class="study-card" id="allowances" ${expanded?"open":""}><summary>Daily limits and suggestions</summary>${allowances}</details>
      <details class="study-card" id="history-panel" ${revisit?"open":""}><summary>Revisit difficult positions</summary>${this._historyHtml()}</details>
      <h3>From your games</h3><div class="study-card overview-list"><div class="overview-row">
      <div><strong>${inboxTitle}</strong><small>Repeated deviations seen in the last 30 days</small></div>
      <button data-inbox-open title="Review repeated departures from your repertoire and choose how to handle each one." class="btn btn-secondary btn-sm">Open inbox</button></div></div>`;
  }

  _historyHtml() {
    const {errors,repair=[]}=this.state.training;
    const weak=repair.map(id=>this._findRow(id)).filter(Boolean);
    return `<h3>Recurring decisions</h3>${errors.filter(e=>e.count>1 && this._findRow(e.id)).map(e=>
        `<button class="btn btn-secondary btn-xs" title="Practise this position without changing its grade or due date." data-repair="${escapeHtml(e.id)}" data-ply="${e.ply}">${escapeHtml(this._findRow(e.id).event)} · ply ${e.ply+1} · ${e.count}×</button>`).join(" ")||"<p>No repeated errors recorded yet.</p>"}
      ${weak.length?"<p>Practice today's difficult positions without grading</p>":""}
      ${weak.map(r=>`<button class="btn btn-secondary btn-xs" title="Practise this position without changing its grade or due date." data-repair="${escapeHtml(r.id)}">${escapeHtml(r.event+" · "+r.ref)}</button>`).join(" ")}`;
  }

  _findRow(id) {return [...this.state.exercises,...this.state.openings].find(e=>e.id===id);}

  async _todayAction(e) {
    const btn=e.target.closest("button");
    if (!btn) return;
    const d=btn.dataset;
    if ("inboxOpen" in d) return this.openInbox();
    if ("return" in d) return this.showPage("today");
    if (d.preset) {
      this._preset=d.preset;
      this._renderToday();
      document.querySelector('[data-preset="'+d.preset+'"]')?.focus();
      return;
    }
    if (d.decide) {
      const result=await apiPost("/api/training",{action:d.decide,id:btn.parentElement.dataset.inbox});
      await this._refreshToday();
      if (d.decide==="drill") return this._practice(result.id);
    } else if (d.repair) return this._practice(d.repair, d.ply != null ? Number(d.ply) : null);
    else if (d.start || d.extra) {
      const preset=d.start==="preset"?(this._preset||"daily"):d.start;
      const list=d.extra?[...this.state.exercises,...this.state.openings].filter(r=>this._kind(r)===d.extra && r.state==="new"):
        this._planRows(preset);
      if (!list.length) return this.showToast("Nothing available in this preset.","info");
      this._plan=list.map(r=>r.id);
      this._nextPlan();
    }
  }

  async _practice(id, ply = null) {
    const row = this._findRow(id);
    if (!row) return;
    this._plan = null;
    this.showPage(row.kind === "opening" ? "openings" : "drills", true);
    this.filtered = this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();
    if (ply == null) {
      this._practicePly = null;
    } else {
      const startsBlack = row.kind === "opening" && row.fen.split(" ")[1] === "b";
      const first = (row.side === "Black") === startsBlack ? 0 : 1;
      this._practicePly = row.kind === "opening" && ply % 2 !== first ? row.branch_ply : ply;
    }
    this._practiceUngraded = true;
    await this.loadExercise(row);
    this._practicePly = null;
    this._practiceUngraded = false;
  }

  _openSource() {
    const id=this.currentDetail.source_id;
    this._practicePosition(id,this.currentDetail.fen);
  }

  _practicePosition(id,position) {
    const row=this._findRow(id);
    if (!row) return;
    const fen=position.split(" ").slice(0,4).join(" ");
    const page=this.activePage;
    apiGet("/api/"+row.kind+"/"+encodeURIComponent(id)).then(detail=>{
      if (this.activePage!==page) return;
      let n=detail.tree;
      while (n && n.fen.split(" ").slice(0,4).join(" ")!==fen) n=getMainlineChild(n);
      this._practice(id,n?.ply||0);
    }).catch(err=>this.showToast(err.message,"bad"));
  }

  _nextPlan() {
    let row;
    while (this._plan?.length && !row) {
      const candidate=this._findRow(this._plan.shift());
      if (candidate && ["due","new"].includes(candidate.state)) row=candidate;
    }
    if (!row) return this.showPage("today");
    this.showPage(row.kind==="opening"?"openings":"drills",true);
    this.filtered=this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();
    this.loadExercise(row);
  }
});

mixinMethods(ScidDrillsApp, class TrainingPreferences {
  _renderTrainingSettings() {
    const cfg=this._training();
    const books=new Map(this.state.exercises.filter(r=>!r.personal).map(r=>[r.db_name,r.db_label]));
    const select=(key,val,choices)=>`<select aria-label="${key}" data-rule="${key}">${Object.entries(choices).map(([k,label])=>
      `<option value="${k}" ${k===val?"selected":""}>${label}</option>`).join("")}</select>`;
    const panel=document.getElementById("settings-modal");
    panel.querySelectorAll("[data-pref]").forEach(el=>{
      const key=el.dataset.pref;
      if(el.type==="checkbox") el.checked=key.startsWith("speed-")?cfg.speeds.includes(key.slice(6)):cfg[key];
      else el.value=cfg[key];
    });
    const list=document.getElementById("training-options");
    list.innerHTML=`<div class="book-head"><span>Book</span><span>Grading</span><span>Alternatives</span></div>`+
      [...books].sort(([a],[b])=>Number(!!cfg.books[b])-Number(!!cfg.books[a])).map(([key,label])=>
        `<div class="book-head" data-book-rule="${escapeHtml(key)}"><b>${escapeHtml(label)}</b>
        ${select("grade",cfg.books[key]?.grade,{hybrid:"Hybrid",first:"First move",strict:"Strict"})}
        ${select("alternative",cfg.books[key]?.alternative,{retry:"Equivalent · retry",author:"Author only",accept:"Equivalent · accept"})}</div>`).join("");
    const search=document.getElementById("book-search");
    search.value="";
    search.oninput=()=>list.querySelectorAll("[data-book-rule]").forEach(row=>{
      row.classList.toggle("hidden",!row.querySelector("b").textContent.toLowerCase().includes(search.value.trim().toLowerCase()));
    });
    const start=document.getElementById("set-opening-start");
    const preview=()=>{
      const value=selector=>Number(panel.querySelector(selector).value)||0;
      const books=value("#set-new-cap"),personal=value('[data-pref="personal"]');
      document.getElementById("limits-preview").textContent=
        `Drills · up to ${books} book + ${personal} personal. Including openings · up to ${books+personal+value("#set-opening-new-cap")} new cards per day.`;
      panel.querySelector('[data-pref="full"]').closest("label").classList.toggle("hidden",start.value==="start");
    };
    panel.oninput=preview;
    preview();
  }

  _readTrainingSettings() {
    const cfg=structuredClone(this._training());
    cfg.speeds=[];
    document.querySelectorAll("#settings-modal [data-pref]").forEach(el=>{
      const k=el.dataset.pref;
      if (k.startsWith("speed-")) {
        if (el.checked) cfg.speeds.push(k.slice(6));
      } else cfg[k]=el.type==="checkbox"?el.checked:el.type==="number"?Number(el.value):el.value;
    });
    document.querySelectorAll("[data-book-rule]").forEach(el=>{
      cfg.books[el.dataset.bookRule]=Object.fromEntries([...el.querySelectorAll("select")].map(s=>[s.dataset.rule,s.value]));
    });
    return cfg;
  }
});
