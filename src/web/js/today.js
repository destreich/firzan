/* Daily sessions use the same drill and game controllers as manual reviews. */
mixinMethods(ScidDrillsApp, class Today {
  _initToday() {
    const el = id=>document.getElementById(id);
    el("study-options").onclick=()=>this.openSettings("drills");
    el("end-study").onclick=()=>this._finishPlan();
    el("session-end").onclick=()=>this._finishPlan();
    el("today-content").onclick=e=>this._todayAction(e).catch(err=>this.showToast(err.message,"bad"));
    el("study-trends").onclick=()=>{this.showPage("today"); this._showHistory=true; this._renderToday();};
    this._lastActivity=0;
    this._lastPulse=0;
    setInterval(()=>{
      const clock=el("thinking-clock");
      if (clock && this.study) clock.textContent=this._duration((Date.now()-this.study.started)/1000);
      if (this.activePage==="today" && !document.hidden && this.state && Date.now()-this._lastDashboard>30000)
        this._refreshToday();
    },1000);
    window.addEventListener("pagehide",()=>this._pulse(false,true));
    document.addEventListener("visibilitychange",()=>{
      if (document.hidden && this._lastActivity) this._pulse(false,true);
    });
  }

  _duration(sec) {
    const n=Math.max(0,Math.floor(sec));
    return Math.floor(n/60)+"m "+String(n%60).padStart(2,"0")+"s";
  }

  _pulse(begin=false,closing=false) {
    const now=Date.now();
    if (!this._lastActivity && !begin) return;
    const elapsed=this._lastActivity ? (now-this._lastActivity)/1000 : 0;
    this._lastActivity=now;
    let active=elapsed;
    if (elapsed>Math.min(180,this._training().idle*60) &&
        (closing || !window.confirm("Were you still calculating? Include this pause in active study time?"))) {
      active=0;
      if (this.study) this.study.started+=elapsed*1000;
    }
    this._activeSeconds=(this._activeSeconds||0)+active;
    if (!closing && now-this._lastPulse<15000 && !begin) return;
    const seconds=this._activeSeconds;
    this._activeSeconds=0;
    this._lastPulse=now;
    const send=()=>apiPost("/api/training",{action:"touch",seconds},closing).catch(()=>{this._activeSeconds+=seconds;});
    this._pulseJob=(this._pulseJob||Promise.resolve()).then(send);
    return this._pulseJob;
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

  _planRows(preset,minutes) {
    const groups=["opening","exercise","personal"];
    const rows=[...this.state.openings,...this.state.exercises];
    const pool=groups.map(k=>rows.filter(e=>this._kind(e)===k));
    const plans=[];
    let remaining=minutes*60 || Infinity;
    const take=(row)=>{
      const duration=this.state.training.limits[this._kind(row)].seconds;
      if (minutes && plans.length && duration>remaining) return;
      plans.push(row);
      remaining-=duration;
    };
    for (const status of ["due","new"]) {
      if ((preset==="reviews" && status==="new") || (preset==="new" && status==="due")) continue;
      const blocks=pool.map((p,i)=>{
        if (groups.includes(preset) && preset!==groups[i]) return [];
        let list=p.filter(e=>e.state===status);
        if (status==="new") return list.slice(0,this._left(groups[i]));
        list.sort((a,b)=>this._smartScore(b)-this._smartScore(a));
        if (i===0) {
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
        blocks.sort((a,b)=>status==="new"?0:(b.length?this._smartScore(b[0]):-1)-(a.length?this._smartScore(a[0]):-1));
        for (const b of blocks) b.splice(0,preset==="mix"?1:4).forEach(take);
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

  _renderToday() {
    if (!this.state?.training || this.activePage!=="today") return;
    const el=document.getElementById("today-content");
    const {limits,inbox,sessions}=this.state.training;
    const rows=[...this.state.openings,...this.state.exercises];
    const labels={opening:"Openings",exercise:"Book exercises",personal:"Personal weaknesses"};
    const retries=rows.filter(r=>r.status==="failed" && r.state==="later").sort((a,b)=>a.due-b.due);
    const selected=document.getElementById("study-preset")?.value || "daily";
    const plan=this._planRows("daily");
    const mins=Math.ceil(plan.reduce((s,r)=>s+limits[this._kind(r)].seconds,0)/60);
    const due=rows.filter(r=>r.state==="due").length;
    const cards=Object.entries(labels).map(([k,label])=>{
      const group=rows.filter(r=>this._kind(r)===k);
      const l=limits[k],count=group.filter(r=>r.state==="due").length;
      const fresh=group.filter(r=>r.state==="new").length;
      const can=Math.min(fresh,this._left(k));
      const reason=l.heavy?"Heavy review load":l.sample<20?"Building recall history":l.recall+"% adjusted recall · "+l.sample+" reviews";
      return `<article class="study-card"><h3>${label}</h3>
        <div class="study-count">${count} <small>due</small> <span>+ ${can} new</span></div>
        <progress max="${l.cap||1}" value="${Math.min(l.started,l.cap)}"></progress>
        <p>${l.started} / ${l.cap} new started · ${fresh} waiting</p>
        <p>Suggested ${l.recommended} · ${reason}</p>
        <button data-start="${k}" class="btn btn-secondary btn-sm" ${count+can?"":"disabled"}>Study ${label.toLowerCase()}</button>
        ${fresh && !can?`<button data-extra="${k}" class="btn btn-ghost btn-sm">Keep going</button>`:""}</article>`;
    }).join("");
    const open=inbox.filter(r=>!r.decision && r.recent>0);
    const reviewed=inbox.filter(r=>r.decision);
    const latest=sessions[0];
    const summary=latest?this._sessionHtml(latest):"";
    const inboxRow=r=>`<div class="decision"><div><b>${escapeHtml(r.side+" · "+r.path)}</b>
      <p>${escapeHtml(r.move)} instead of ${escapeHtml(r.expected)} · ${r.count} / ${r.exposure} games · ${r.recent} in 30 days</p></div>
      <div class="study-actions" data-inbox="${r.id}">${(r.decision?[["restore","Undo "+r.decision]]:[
        ["drill","Drill position"],["priority","Prioritize"],["intentional","Intentional"],["dismiss","Dismiss"]])
        .map(([k,v])=>`<button class="btn btn-secondary btn-xs" data-decide="${k}">${v}</button>`).join("")}</div></div>`;
    el.innerHTML=`<div class="study-hero">
      <div><small>${escapeHtml(this.state.study_day)} · ${this._training().adaptive?"Using suggested limits":"Using your daily limits"}</small>
      <h2>${due?due+" reviews due":plan.length?"Ready for new material":"No reviews due now"}</h2>
      <p>${plan.length} items · about ${mins} min ${retries.length?" · "+retries.length+" retries pending · next in "+escapeHtml(retries[0].due_text):""}</p></div>
      <div class="study-actions"><select id="study-preset" aria-label="Session preset">
      <option value="daily">Daily blocks</option><option value="reviews">Due only</option>
      <option value="mix">Interleave</option><option value="new">New only</option>
      <option value="time">About ${this._training().minutes} minutes</option>
      <option value="game">Master game</option></select>
      <button class="btn btn-primary" data-start="preset">Start training</button></div></div>
      ${this._finished?summary:""}
      <div class="study-grid">${cards}</div>
      ${!this._finished?summary:""}
      <details class="study-card" ${this._showHistory?"open":""} id="history-panel"><summary>Recall trends & session history</summary>${this._historyHtml()}</details>
      <div class="study-card"><h3>Opening inbox · ${open.length}</h3>
      <p>Repeated deviations played at least once in the last 30 days.</p>
      ${open.map(inboxRow).join("")||"<p>No recent deviations waiting for review.</p>"}
      ${reviewed.length?"<details><summary>Reviewed decisions</summary>"+reviewed.map(inboxRow).join("")+"</details>":""}</div>`;
    document.getElementById("study-preset").value=selected;
    document.getElementById("end-study").disabled=!latest?.current;
    el.querySelector("#history-panel").ontoggle=e=>{this._showHistory=e.target.open;};
  }

  _sessionHtml(s) {
    const weak=(s.weak||[]).map(id=>this._findRow(id)).filter(Boolean);
    return `<article class="study-card"><h3>${s.current?"Current session":"Last session"} · ${this._duration(s.active)} active / ${this._duration(s.last-s.start)} elapsed</h3>
      <p>${s.clean||0} clean · ${s.hint||0} assisted · ${s.miss||0} missed · ${s.acquisition||0} new</p>
      <p>${s.opening} lines (${s.opening_clean||0} clean) · ${(s.total||0)-s.opening-s.personal} exercises · ${s.personal} personal · ${s.games} games
      ${s.lines?" · "+(s.complete||0)+"/"+s.lines+" full variations":""}</p>
      ${weak.length?"<p>Repair without grading</p>":""}
      ${weak.map(r=>`<button class="btn btn-secondary btn-xs" data-repair="${escapeHtml(r.id)}">${escapeHtml(r.event+" · "+r.ref)}</button>`).join(" ")}</article>`;
  }

  _historyHtml() {
    const {windows,errors,sessions}=this.state.training;
    return `<p>First delayed attempt per study day, at least 12 hours after the last review. New material and short retries are excluded.</p>
      <table><thead><tr><th>Period</th><th>Mode</th><th>Clean recall</th><th>Assisted</th><th>Missed</th><th>Full lines</th><th>Median time</th></tr></thead>
      <tbody>${windows.map(w=>`<tr><td>${w.days} days</td><td>${w.kind}</td><td>${w.total?Math.round(100*(w.clean||0)/w.total)+"% · "+(w.clean||0)+"/"+w.total:"—"}</td>
      <td>${w.hint||0}</td><td>${w.miss||0}</td><td>${w.lines?(w.complete||0)+"/"+w.lines:"—"}</td><td>${w.seconds?this._duration(w.seconds):"—"}</td></tr>`).join("")}</tbody></table>
      <h3>Recurring decisions</h3>${errors.filter(e=>e.count>1 && this._findRow(e.id)).map(e=>
        `<button class="btn btn-secondary btn-xs" data-repair="${escapeHtml(e.id)}" data-ply="${e.ply}">${escapeHtml(this._findRow(e.id).event)} · ply ${e.ply+1} · ${e.count}×</button>`).join(" ")||"<p>No repeated errors recorded yet.</p>"}
      <h3>Recent sessions</h3>${sessions.map(s=>`<p>${new Date(s.start*1000).toLocaleString()} · ${this._duration(s.active)} active · ${s.total||0} reviews · ${s.games} games</p>`).join("")}`;
  }

  _findRow(id) {return [...this.state.exercises,...this.state.openings].find(e=>e.id===id);}

  async _todayAction(e) {
    const btn=e.target.closest("button");
    if (!btn) return;
    const d=btn.dataset;
    if (d.decide) {
      const result=await apiPost("/api/training",{action:d.decide,id:btn.parentElement.dataset.inbox});
      await this._refreshToday();
      if (d.decide==="drill") return this._practice(result.id);
    } else if (d.repair) return this._practice(d.repair,Number(d.ply||0));
    else if (d.start || d.extra) {
      const preset=d.start==="preset"?document.getElementById("study-preset").value:d.start;
      if (preset==="game") return this.showPage("games");
      const list=d.extra?[...this.state.exercises,...this.state.openings].filter(r=>this._kind(r)===d.extra && r.state==="new"):
        this._planRows(preset,preset==="time"?this._training().minutes:0);
      if (!list.length) return this.showToast("Nothing available in this preset.","info");
      this._finished=false;
      this._plan=list.map(r=>r.id);
      this._planTotal=list.length;
      this._pulse(true);
      this._nextPlan();
    }
  }

  async _practice(id,ply=0) {
    const row=this._findRow(id);
    if (!row) return;
    this._plan=null;
    this.showPage(row.kind==="opening"?"openings":"drills",true);
    this.filtered=this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();
    const startsBlack=row.kind==="opening" && row.fen.split(" ")[1]==="b";
    const first=(row.side==="Black")===startsBlack ? 0 : 1;
    this._practicePly=row.kind==="opening" && ply%2!==first ? row.branch_ply : ply;
    await this.loadExercise(row);
    this._practicePly=null;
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
    if (!row) return this._finishPlan();
    this.showPage(row.kind==="opening"?"openings":"drills",true);
    this.filtered=this._computeFilteredQueue();
    this.renderSummary();
    this.renderQueueTable();
    this.loadExercise(row);
  }

  async _finishPlan() {
    if (this._savingToken===this._drillToken || this._easySaving) return this.showToast("Finish saving the review first.","info");
    this._plan=null;
    if (this._lastActivity) await this._pulse(false,true);
    await apiPost("/api/training",{action:"end"});
    this._lastActivity=0;
    this._finished=true;
    this._lastPulse=0;
    this.showPage("today");
  }
});

mixinMethods(ScidDrillsApp, class TrainingPreferences {
  _renderTrainingSettings() {
    const cfg=this._training();
    const books=new Map(this.state.exercises.filter(r=>!r.personal).map(r=>[r.db_name,r.db_label]));
    const check=(key,label,on)=>`<label><input type="checkbox" data-pref="${key}" ${on?"checked":""}> ${label}</label>`;
    const number=(key,label,min,max)=>`<label>${label}<input type="number" data-pref="${key}" min="${min}" max="${max}" value="${cfg[key]}"></label>`;
    const select=(key,val,choices)=>`<select aria-label="${key}" data-rule="${key}">${Object.entries(choices).map(([k,label])=>
      `<option value="${k}" ${k===val?"selected":""}>${label}</option>`).join("")}</select>`;
    document.getElementById("training-options").innerHTML=`<div class="settings-group-head">Daily training</div>
      <div class="pref-row">${check("home","Start on Today",cfg.home)}${check("blind","Blind opening reviews",cfg.blind)}
      ${check("adaptive","Apply suggested limits",cfg.adaptive)}${check("timer","Show thinking timer",cfg.timer)}</div>
      <div class="pref-row">${number("hour","Study day starts (0–23)",0,23)}${number("full","From move one (%)",0,100)}
      ${number("personal","New personal cards",0,200)}${number("idle","End after idle (min)",5,120)}
      ${number("minutes","Short session (min)",5,300)}${number("drop","Min. win % loss",5,100)}</div>
      <div class="pref-row">Opening priorities ${["bullet","blitz","rapid","classical"].map(k=>check("speed-"+k,k,cfg.speeds.includes(k))).join("")}</div>
      <details><summary>Book grading & alternatives</summary>
      <p>Hybrid gives Hard for a missed continuation. Strict gives Again. Equivalent alternatives use Stockfish.</p>
      ${[...books].map(([key,label])=>`<div class="pref-row" data-book-rule="${escapeHtml(key)}"><b>${escapeHtml(label)}</b>
      ${select("grade",cfg.books[key]?.grade,{hybrid:"Hybrid",first:"First move",strict:"Strict"})}
      ${select("alternative",cfg.books[key]?.alternative,{retry:"Equivalent · retry",author:"Author only",accept:"Equivalent · accept"})}</div>`).join("")}</details>`;
  }

  _readTrainingSettings() {
    const cfg=structuredClone(this._training());
    cfg.speeds=[];
    document.querySelectorAll("#training-options [data-pref]").forEach(el=>{
      const k=el.dataset.pref;
      if (k.startsWith("speed-")) {
        if (el.checked) cfg.speeds.push(k.slice(6));
      } else cfg[k]=el.type==="checkbox"?el.checked:Number(el.value);
    });
    document.querySelectorAll("[data-book-rule]").forEach(el=>{
      cfg.books[el.dataset.bookRule]=Object.fromEntries([...el.querySelectorAll("select")].map(s=>[s.dataset.rule,s.value]));
    });
    return cfg;
  }
});
