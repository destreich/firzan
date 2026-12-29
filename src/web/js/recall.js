/* Review identity, assistance and calculation are scoped to a single board load. */
mixinMethods(FirzanApp, class Recall {
  _uid() {
    return Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
  }

  _training() { return this.state?.settings.training || {}; }

  _bookRules() {
    return this._training().books?.[this.currentDetail?.db_name] || {};
  }

  // A sideline the book gives for your move: ?, ?! and ?? are always a miss. The book's Sidelines
  // rule decides the rest: retry (default) lets !, !!, !? and unmarked ones retry without penalty,
  // marked lets only !, !!, !? retry, miss counts them all. Game mistakes always use retry.
  _sidelineRetries(sideline) {
    if (!sideline) return false;
    const kind = classifySideline(sideline);
    const rules = this.currentDetail?.personal ? {} : this._bookRules();
    const mode = rules.sideline || (rules.alternative === "author" ? "miss" : "retry");
    return kind === "good" ? mode !== "miss" : kind === "unmarked" && mode === "retry";
  }

  _newAttempt(detail, manual) {
    const cfg = this._training();
    this.study = {
      started: Date.now(), id: this._uid(), version: detail.version || "",
      hints: 0, errors: [], manual, acquisition: detail.state === "new",
      full: detail.kind === "opening" && detail.state === "due" &&
        Math.random() * 100 < (cfg.full ?? 20),
      practicePly: this._practicePly,
      replay: Boolean(this._practiceUngraded) || this._practicePly != null || detail.status === "failed" && detail.state === "later",
    };
    this._calc = null;
    this._savingToken = null;
    this._pendingSave = null;
  }

  _missAt(type, move = "", node = this.currentNode) {
    if (!node || !this.study || this.study.replay) return;
    const expected = getMainlineChild(node);
    if (!expected) return;
    this.study.errors.push({type, move, fen:node.fen, expected:expected.uci, ply:node.ply, last:node.uci});
  }

  _recallControls() {
    const box = document.getElementById("review-tools");
    box.replaceChildren();
    const chips = document.getElementById("study-chips");
    chips.replaceChildren();
    if (!this.currentDetail || this._isLearning() || ["loading", "idle"].includes(this.drillState)) return;
    if (this.isGamesMode()) {
      if (this.currentDetail.temporary) {
        const c = document.createElement("span");
        c.className = "study-chip is-ungraded";
        c.textContent = this.currentDetail.savedToBook ? "Saved" : "Temporary";
        c.title = "Opened from the Explorer as a temporary game; results aren't recorded unless you save it.";
        chips.append(c);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-secondary btn-xs";
        btn.textContent = this.currentDetail.savedToBook ? "Save to another book…" : "Save to a book…";
        btn.title = "Copy this Explorer game into one of your Master Games or My Games books";
        const detail = this.currentDetail;
        btn.onclick = () => this._xpSaveGameDialog(detail.pgn, detail.players || "this game", () => {
          if (this.currentDetail === detail) {
            detail.savedToBook = true;
            this._recallControls();
          }
        });
        box.append(btn);
      }
      return;
    }
    // What kind of attempt this is, beside the title: a full review or ungraded practice
    const chip = (label, title, cls) => {
      const c = document.createElement("span");
      c.className = `study-chip ${cls}`;
      c.textContent = label;
      c.title = title;
      chips.append(c);
    };
    if (this.study?.full && this.currentDetail.kind === "opening") {
      chip("Full line", "A full review: this one starts at move 1 instead of the branch point (or past the first moves you know), so you rehearse the whole line. " +
        "Set how often under Settings → Practice & grading → Full reviews.", "is-full");
    }
    if (this.study?.replay) {
      chip("Ungraded", "Ungraded practice: this attempt doesn't change the line's schedule or grade.", "is-ungraded");
    }
    const button = (label, fn, title = "") => {
      const b = document.createElement("button");
      b.className = "btn btn-secondary btn-xs";
      b.textContent = label;
      b.title = title;
      b.onclick = fn;
      box.append(b);
      return b;
    };
    if (this.drillState === "awaiting_first" && !this.drillRecorded && !this._calc &&
        !this.currentDetail.personal && !this.study?.hints) {
      button("Calculate", () => this._startCalculation(), "Play out the whole line on the board, your moves and the replies, then check it against the solution. It is graded once, on the line you entered.");
    }
    if (this._calc) {
      button("Undo move", () => this._calcUndo(), "Take back the last move you entered, for either side");
      button("Check line", () => this._checkCalculation(), "Compare your line with the solution and grade the attempt");
      button("Cancel", () => {this._calc = null; this.actionRestart();}, "Drop the line you entered and go back to the start");
    }
    if (this.drillState === "completed" && this.drillRecorded && !this.study?.replay) {
      // After a miss or an assisted review only Again or Hard: seeing the answer isn't recalling it
      const ceiling = this._regradeCeiling();
      const gradeLbl = document.createElement("span");
      gradeLbl.className = "review-grade-label";
      gradeLbl.textContent = "Grade:";
      gradeLbl.title = `Recorded FSRS grade (press 1–${ceiling} to override)`;
      box.append(gradeLbl);
      for (const [i,label] of ["Again","Hard","Good","Easy"].entries()) {
        if (i+1 > ceiling) continue;
        const btn = button((i+1)+" "+label, () => this.actionMarkEasy(i+1), ["Mark as missed and schedule relearning.", "Record a difficult or assisted recall.", "Record a successful recall.", "Record an effortless recall."][i]);
        const selected = this.study.rating === i+1;
        btn.setAttribute("aria-pressed", String(selected));
        if (i===3 && this.canMarkEasy) {
          btn.id="btn-mark-easy";
          btn.onclick=()=>this.actionMarkEasy();
          if (selected) btn.textContent="4 Marked Easy";
          btn.title=selected?"Revert to Good (E)":"Mark Easy (E)";
        }
        btn.disabled = this._easySaving || (selected && i!==3);
      }
      if (this.study.errors.length) button("Repair", () => this._repair(), "Retry the first mistake without changing the saved grade.");
    }
    if (this._statsReturn) button("Back to Stats", () => {
      this._statsReturn = false;
      this._restoreModeFiltersFromSettings();
      this.showPage("stats");
    }, "Return to the previous Stats tab.");
    if (this._training().timer && this.drillState !== "completed") {
      const clock = document.createElement("span");
      clock.id = "thinking-clock";
      box.append(clock);
    }
  }

  // The highest grade you can give this review by hand (the server checks it too)
  _regradeCeiling() {
    return (this.study?.autoRating ?? 3) >= 3 ? 4 : 2;
  }

  _repair() {
    const error = this.study.errors[0];
    const node = [...this.nodeIndex.values()].find(n => n.fen === error.fen);
    if (!node) return;
    this.actionRestart();
    this.currentNode = node;
    this.study.repair = true;
    this._renderBoardForNode(node, {interactive:true});
    this.setFeedback("neutral","Try that decision again.","Ungraded practice");
    this._updateActionButtons();
  }

  _startCalculation() {
    this._calc = [this.currentNode];
    this._drillTouched = true;
    this._showCalculation();
  }

  _showCalculation() {
    const node = this._calc.at(-1);
    this._renderBoardForNode(node,{interactive:true,showBadge:false});
    this.setFeedback("neutral","Play the moves of both sides, then check your line.",
      this._calc.slice(1).map(n=>n.move_label).join(" "));
    this._recallControls();
    document.getElementById("btn-hint").disabled = true;
  }

  async _calcMove(uci) {
    const list = this._calc, node = list.at(-1);
    this.board.lock();
    try {
      const next = await apiPost("/api/board/step",{fen:node.fen,uci});
      if (this._calc === list && list.at(-1) === node) {
        list.push({...next,nid:-list.length});
        this._showCalculation();
      }
    } catch (err) {
      if (this._calc === list) this._showCalculation();
      this.showToast(err.message,"bad");
    }
  }

  _calcUndo() {
    if (this._calc.length>1) this._calc.pop();
    this._showCalculation();
  }

  async _checkCalculation() {
    if (!this._calc || this._calc.length < 2) return;
    const line = this._calc;
    let node = line[0], i = 1;
    this._calc = null;
    while ((i === 1 || !this._isLineCompleteAfter(node)) && getMainlineChild(node)?.uci === line[i]?.uci) {
      node = getMainlineChild(node);
      i++;
    }
    const complete = i > 1 && this._isLineCompleteAfter(node);
    this.study.prediction = line.slice(1).map(n=>n.uci);
    if (!complete) this._missAt("calculation",line[i]?.uci,node);
    const pass = complete || (i>1 && this._bookRules().grade !== "strict");
    this.drillHinted = pass && !complete && this._bookRules().grade !== "first";
    const token = this._drillToken;
    const res = await this._recordMove1(pass);
    if (token !== this._drillToken || !res) return;
    const head = complete ? "Full line found." : i >= line.length ? "Right so far, but the line goes on." : `Your line differs at move ${node.fullmove}.`;
    this._enterCompleted(complete?"good":"warn",head,
      (complete?"":"Expected "+getMainlineChild(node).move_label+". ")+"Your line · "+line.slice(1).map(n=>n.san).join(" "),node);
  }

  // Keep the original continuation suspended on a transient failure. Retrying
  // the same request ID is safe even if the acknowledgement was lost.
  async _reliablePost(path, body) {
    const payload = {...body,request_id:this._uid()};
    const bar = document.createElement("div");
    bar.className = "save-notice";
    bar.setAttribute("role","status");
    document.getElementById("save-status").append(bar);
    try {
      for (;;) {
        bar.textContent = "Saving…";
        try {
          return await apiPost(path,payload);
        } catch (err) {
          if (/changed in another|no longer current|Cannot update|Nothing to undo|not found|Again or Hard only/i.test(err.message)) {
            this.showToast(err.message,"bad",10000);
            this._checkForChanges();
            return null;
          }
          bar.textContent = "Save unconfirmed · "+err.message+" ";
          const retry = document.createElement("button");
          retry.textContent = "Retry save";
          retry.title = "Resend this attempt without recording a second review.";
          retry.className = "btn btn-primary btn-xs";
          bar.append(retry);
          await new Promise(resolve=>{retry.onclick=resolve;});
        }
      }
    } finally { bar.remove(); }
  }

  async _saveReview(solved, opening) {
    const token = this._drillToken, study = this.study;
    if (!study || !this.currentDetail) return null;
    if (study.replay) {
      this.drillRecorded = true;
      return {due_text:"practice"};
    }
    if (opening) {
      study.start_ply = this.openingStartPly;
      study.start = this.openingStartPly <= (this.currentDetail.side==="Black"?1:0) ? "full" : "branch";
    } else {
      // Record the first decision independently from the eventual continuation grade.
      study.first_clean = !study.errors.some(err=>err.ply===0) &&
        !!(solved || study.errors.some(err=>err.ply>0));
    }
    if (opening && study.hints >= 2) solved = false;
    const key = opening?"line_id":"exercise_id";
    const hinted = this.drillHinted;
    const body = {[key]:this.currentDetail.id,solved,hinted,version:study.version,attempt_id:study.id,
      study:{...study,seconds:Math.round((Date.now()-study.started)/1000),
        personal:this.currentDetail.personal, grade:this._bookRules().grade, moves:opening?this._openingMoves(this.currentDetail):this.currentDetail.solver_moves}};
    this._memoryBefore = {id: this.currentRow.id, stability: this.currentRow.stability};
    this._savingToken = token;
    this.board.lock();
    const res = await this._reliablePost(opening?"/api/opening/record":"/api/record",body);
    if (token !== this._drillToken) {
      this._checkForChanges();
      return null;
    }
    this._savingToken = null;
    if (!res) {
      this.loadExercise(this.currentRow);
      return null;
    }
    this.drillRecorded = true;
    if (res.training) this.state.training = res.training;
    this.drillGrade = solved?"pass":"miss";
    study.rating = solved?(hinted?2:3):1;
    study.autoRating = study.rating;
    this._patchExerciseFromServer(res.opening || res.exercise,res.summary,opening);
    return res;
  }
});
