import {test,expect,clickMove,solveCurrent,wrongMove} from "./fixtures.mjs";

test("Sidebar browsing keeps the starting board in place without loading a card",async({app:page})=>{
  const requests=[];
  page.on("request",req=>{
    if (/\/api\/(exercise\/|opening\/|record)/.test(req.url())) requests.push(req.url());
  });
  for (const mode of ["drills","openings"]) {
    await page.click("#nav-"+mode);
    await expect(page.locator(".board-column")).toBeVisible();
    await expect(page.locator("#chess-board")).toBeVisible();
    await expect(page.locator(".coach-card")).toBeHidden();
    await expect(page.locator(".queue-card")).toBeVisible();
    await page.selectOption("#filter-status","new");
    await page.fill("#queue-search","no such item");
    await page.fill("#queue-search","");
    await page.evaluate(()=>window.app._takeFreshState(structuredClone(window.app.state)));
    await expect(page.locator("#btn-start-queue")).toBeHidden();
    await expect(page.locator("#btn-review-due")).toBeEnabled();
    expect(await page.evaluate(()=> {
      const {fen,flipped,interactive}=window.app.board;
      return {fen,flipped,interactive};
    })).toEqual({fen:"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",flipped:false,interactive:false});
    expect(await page.evaluate(()=>[window.app.currentRow,window.app.currentDetail,window.app.study])).toEqual([null,null,null]);
  }
  expect(requests).toEqual([]);
  await page.click("#btn-review-due");
  await page.click("#btn-drill-now");
  await expect(page.locator(".queue-card")).toBeVisible();
  await page.click("#nav-openings");
  await expect(page.locator(".queue-card")).toBeVisible();
  expect(requests).toHaveLength(1);
  const board=page.locator("#chess-board");
  const before=await board.boundingBox();
  await page.locator("#queue-body tr[data-id]").first().click();
  await expect(page.locator(".board-column")).toBeVisible();
  await page.waitForFunction(()=>window.app.study?.manual);
  expect(await board.boundingBox()).toEqual(before);
  expect(await page.evaluate(()=>window.app.study.hints)).toBe(0);
});

test("Opening drill keeps queue and labels visible, and two hints grade Again",async({app:page})=>{
  await page.click("#nav-openings");
  await page.click("#btn-review-due");
  await page.waitForFunction(()=>window.app.drillState==="learning_opening");
  await expect(page.locator("#pre-prompt")).toBeVisible();
  await page.click("#btn-drill-now");
  await expect(page.locator("#coach-breadcrumb")).toBeVisible();
  await expect(page.locator(".queue-card")).toBeVisible();
  // The chapter note could give the moves away: hidden while graded, shown once the line is done
  await expect(page.locator("#pre-prompt")).toBeHidden();
  await page.click("#btn-hint");
  await page.click("#btn-hint");
  await solveCurrent(page);
  expect(await page.evaluate(()=>window.app.study.rating)).toBe(1);
  await expect(page.locator("#feedback-box")).toHaveClass(/\bwarn\b/);
  await expect(page.locator("#pre-prompt")).toBeVisible();
});

test("Opening slips: a first slip after the branch move is Hard, a slip at the branch move is Again",async({app:page})=>{
  await page.click("#nav-openings");
  const ids=await page.evaluate(()=>window.app.state.openings.filter(r=>r.player_moves_branch>=2).slice(0,2).map(r=>r.id));
  expect(ids.length).toBe(2);
  const open=async id=>{
    await page.evaluate(id=>{
      const a=window.app;
      a._learnedLineId=id; // skip the walkthrough of a new line
      a.loadExercise(a.state.openings.find(r=>r.id===id));
    },id);
    await page.waitForFunction(id=>window.app.currentDetail?.id===id && window.app.drillState==="playing_opening" && window.app.board.interactive,id);
  };
  // The branch move right, then one slip: another try, nothing recorded yet, Hard at the end
  await open(ids[0]);
  await clickMove(page,await page.evaluate(()=>getMainlineChild(window.app.currentNode).uci));
  await page.waitForFunction(()=>{
    const a=window.app;
    return a.board.interactive && !a.awaitingReply && a.drillState==="playing_opening" && a._isMyTurnAt(a.currentNode);
  });
  await clickMove(page,await wrongMove(page));
  await expect(page.locator("#feedback-box")).toContainText("One slip");
  expect(await page.evaluate(()=>window.app.drillRecorded)).toBe(false);
  await solveCurrent(page);
  expect(await page.evaluate(()=>window.app.study.rating)).toBe(2);
  // A slip at the branch move: Again straight away
  await open(ids[1]);
  await clickMove(page,await wrongMove(page));
  await page.waitForFunction(()=>window.app.drillRecorded);
  await solveCurrent(page);
  expect(await page.evaluate(()=>window.app.study.rating)).toBe(1);
});

test("hybrid continuation, manual adjustment and ungraded repair",async({app:page})=>{
  await page.evaluate(()=>window.app.loadExercise(window.app.state.exercises[1]));
  await clickMove(page,"b8c6");
  await page.waitForFunction(()=>window.app.drillState==="playing_line" && window.app.board.interactive);
  expect(await page.evaluate(()=>window.app.currentRow.attempts)).toBe(0);
  await clickMove(page,await wrongMove(page));
  await expect(page.locator("#feedback-box")).toContainText("Hard");
  await solveCurrent(page);
  expect(await page.evaluate(()=>window.app.study.rating)).toBe(2);
  // After an assisted solve only Again or Hard: Good and Easy aren't offered
  await expect(page.locator("#review-tools")).not.toContainText("Good");
  let regradePosts = 0;
  page.on("request", (req) => { if (req.url().includes("/record/easy")) regradePosts++; });
  await page.keyboard.press("3");
  await page.waitForTimeout(200);
  expect(regradePosts).toBe(0);
  await page.keyboard.press("1");
  await expect(page.locator("#feedback-box")).toContainText("Again");
  expect(regradePosts).toBe(1);
  await page.keyboard.press("1");
  await page.waitForTimeout(200);
  expect(regradePosts).toBe(1);
  await page.getByRole("button",{name:"Repair",exact:true}).click();
  await clickMove(page,"d7d6");
  await expect(page.locator("#feedback-box")).toContainText("Ungraded");
  expect(await page.evaluate(()=>window.app.currentRow.attempts)).toBe(1);
});

test("calculation enters both colours without a premature grade",async({app:page})=>{
  await page.evaluate(()=>window.app.loadExercise(window.app.state.exercises[1]));
  await page.getByText("Calculate",{exact:true}).click();
  for (const [index,uci] of ["b8c6","b1c3","d7d6"].entries()) {
    await clickMove(page,uci);
    await page.waitForFunction(n=>window.app._calc.length===n,index+2);
  }
  expect(await page.evaluate(()=>window.app.currentRow.attempts)).toBe(0);
  await page.getByText("Check line",{exact:true}).click();
  await expect(page.locator("#feedback-box")).toContainText("Full line found");
  expect(await page.evaluate(()=>window.app.study.rating)).toBe(3);
});

test("failed acknowledgement retries the identical attempt exactly once",async({app:page})=>{
  await page.route("**/api/record",async route=>{await route.fetch();await route.fulfill({status:200,body:"{truncated"});},{times:1});
  await clickMove(page,"a1a8");
  await expect(page.locator("#save-status")).toContainText("Retry save");
  expect(await page.evaluate(()=>window.app.drillRecorded)).toBe(false);
  await page.getByText("Retry save").click();
  await expect(page.locator("#feedback-box")).toContainText("Variation complete");
  expect(await page.evaluate(()=>window.app.currentRow.attempts)).toBe(1);
});

test("delayed response cannot finish another board",async({app:page})=>{
  let resume;
  const hold=new Promise(r=>{resume=r;});
  await page.route("**/api/record",async r=>{await hold;await r.continue();});
  await Promise.all([page.waitForRequest("**/api/record"),clickMove(page,"a1a8")]);
  await page.evaluate(()=>window.app.loadExercise(window.app.state.exercises[1]));
  resume();
  await expect(page.locator("#save-status")).toBeEmpty();
  expect(await page.evaluate(()=>window.app.currentNode.fen===window.app.currentDetail.fen)).toBe(true);
  await expect(page.locator("#feedback-box")).toContainText("Black");
});

test("training preferences survive reload and strict book grading counts continuation errors as Again",async({app:page})=>{
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="appearance"]');
  await page.check('[data-pref="timer"]');
  await page.click('[data-settings-tab="drills"]');
  await page.check('[data-pref="adaptive"]');
  await page.fill('[data-pref="hour"]',"3");
  await page.click("[data-settings-tab=opening]");
  await page.selectOption('[data-rule="grade"]',"strict");
  await page.selectOption('[data-rule="sideline"]',"marked");
  await page.click("#btn-save-settings");
  await expect(page.locator("#settings-modal")).toBeHidden();
  await page.reload();
  await expect(page.locator("#page-drills.browsing")).toBeVisible();
  const settings=await page.evaluate(()=>window.app.state.settings.training);
  expect(settings.hour).toBe(3);
  expect(settings.adaptive).toBe(true);
  expect(settings.books.Endgames.grade).toBe("strict");
  expect(settings.books.Endgames.sideline).toBe("marked");
  await page.click("#btn-review-due");
  await expect(page.locator("#thinking-clock")).toBeVisible();
  await solveCurrent(page);
  await page.click("#btn-next");
  await page.waitForFunction(()=>window.app.currentDetail?.solver_moves===2);
  await clickMove(page,"b8c6");
  await page.waitForFunction(()=>window.app.drillState==="playing_line" && window.app.board.interactive);
  await clickMove(page,await wrongMove(page));
  await expect(page.locator("#feedback-box")).toContainText("Again");
});

test("restart preserves assistance before save and becomes ungraded after save",async({app:page})=>{
  await page.click("#btn-hint");
  await page.click("#btn-restart");
  await solveCurrent(page);
  expect(await page.evaluate(()=>window.app.study.rating)).toBe(2);
  await page.click("#btn-restart");
  await solveCurrent(page);
  await expect(page.locator("#feedback-box")).toContainText("Ungraded");
  expect(await page.evaluate(()=>window.app.currentRow.attempts)).toBe(1);
});

test("Keyboard focus tooltip shows button descriptions and dismisses on Escape",async({app:page})=>{
  await page.click("#nav-openings");
  await expect(page.locator("#nav-today,#nav-inbox,#library-toggle")).toHaveCount(0);
  await page.keyboard.press("Tab");
  await page.locator("#btn-review-due").focus();
  await expect(page.locator(".keyboard-tip")).toContainText("Start today's");
  await page.keyboard.press("Escape");
  await expect(page.locator(".keyboard-tip")).toBeHidden();
});


test("Stats compares matching periods and carries the Game mistakes filter into Exercises", async ({app:page})=>{
  await page.route(/\/api\/stats\?scope=(all|exercises|openings)$/,async route=>{
    const response=await route.fetch();
    const json=await response.json();
    if (json.insights) {
      const pair={current:{total:5,clean:4,hint:1},previous:{total:10,clean:6}};
      json.insights[7].groups={"All":pair,"Openings":pair,"Game mistakes":pair};
      json.insights[7].sources=[{group:"Game mistakes",label:"Missed moves",chapter:"Example",...pair}];
    }
    await route.fulfill({response,json});
  });
  await page.click("#nav-stats");
  const panel=page.locator("#insights");
  await panel.getByText("7 days",{exact:true}).click();
  await expect(panel).toContainText("+20 pp");
  await expect(panel).toContainText("4/5");
  // Clicking Openings -> must not poison the Exercises group filter
  await panel.locator("[data-filter='Openings']").click();
  await expect(page.locator('[data-stats-scope="openings"]')).toHaveClass(/active/);
  await page.click('[data-stats-scope="exercises"]');
  await expect(panel.locator("[data-group='All']")).toHaveAttribute("aria-pressed","true");
  await expect(panel).toContainText("4/5");
  await page.click('[data-stats-scope="all"]');
  await panel.locator("[data-filter='Game mistakes']").click();
  await expect(panel.locator("[data-group='Game mistakes']")).toHaveAttribute("aria-pressed","true");
  await expect(panel).toContainText("Missed moves");
  await panel.locator("[data-group='Book exercises']").click();
  await expect(panel).not.toContainText("Missed moves");
  await panel.locator("[data-days='90']").click();
  await expect(panel).toContainText("90d");
  await page.click('[data-stats-scope="openings"]');
  await panel.locator("[data-compare='lichess']").click();
  await expect(page.locator('[data-stats-scope="lichess"]')).toHaveClass(/active/);
  // The tab highlights before its request completes. Keep the fixture alive until it renders.
  await expect(page.locator("#stats-lc-chapters [data-lc-settings]")).toBeVisible();
});


test("Reading the books finishes behind the launch screen and opens Drills in browse mode", async ({app:page})=>{
  // The app reads its books once when it starts; a window opened meanwhile waits for it
  const state=await page.evaluate(()=>window.app.state);
  const cards=[];
  page.on("request",r=>{
    if (/\/api\/(exercise|opening)\//.test(r.url())) cards.push(r.url());
  });
  let loading=true;
  await page.route("**/api/state",route=>route.fulfill({json:{...state,loading}}));
  await page.route("**/api/revision",route=>route.fulfill({json:{revision:state.revision,study_day:state.study_day,loading}}));
  await page.reload();
  try {
    await expect(page.locator("#launch-status")).toHaveText("Reading your books…");
    await expect(page.locator("#page-drills")).toBeHidden();
    await page.keyboard.press("Space");
  } finally {
    loading=false;
  }
  await expect(page.locator("#page-drills.browsing")).toBeVisible();
  await expect(page.locator("#launch")).toHaveCount(0);
  expect(cards).toEqual([]);
  await page.click("#nav-openings");
  await expect(page.locator("#page-drills.browsing")).toBeVisible();
});

test("A failed library load offers retry", async ({app:page})=>{
  const state=await page.evaluate(()=>window.app.state);
  let first=true;
  await page.route("**/api/state",route=>{
    if (!first) return route.fulfill({json:state});
    first=false;
    return route.fulfill({body:"invalid response"});
  });
  await page.reload();
  await expect(page.locator("#launch-status")).toContainText("Couldn’t open your library");
  await page.click("#launch-retry");
  await expect(page.locator("#page-drills.browsing")).toBeVisible();
});


test("Show answer clicked while a miss is still saving shows it once saved",async({app:page})=>{
  let release;
  const held=new Promise(resolve=>{ release=resolve; });
  let saves=0;
  await page.route("**/api/record",async route=>{ saves++; await held; await route.continue(); });
  await clickMove(page,await wrongMove(page));
  await page.waitForFunction(()=>window.app._savingToken!==null);
  await page.click("#btn-answer");
  await page.click("#btn-answer");
  expect(await page.evaluate(()=>window.app.drillState)).toBe("awaiting_first");
  release();
  await page.waitForFunction(()=>window.app.drillState==="completed");
  await expect(page.locator("#page-drills")).toContainText("Book move:");
  expect(saves).toBe(1);
});

test("Recent form counts the cards by their last three reviews, and Struggling drills those",async({app:page})=>{
  const move=await wrongMove(page);
  await clickMove(page,move);
  await page.click("#btn-answer");
  await page.waitForFunction(()=>window.app.drillState==="completed");
  await page.evaluate(()=>window.app._pendingSave);
  const missed=await page.evaluate(()=>window.app.currentRow.id);
  await page.click("#nav-stats");
  const row=form=>page.locator(`[data-form="${form}"]`);
  await expect(row("struggling").locator(".diff-val")).toHaveText("1");
  await expect(row("settling").locator(".diff-val")).toHaveText("0");
  await expect(page.locator("#page-stats")).toContainText("1 struggling");
  await expect(row("settling")).not.toHaveClass(/clickable/);
  await row("struggling").click();
  await page.waitForFunction(id=>window.app.activePage==="drills" && window.app.currentDetail?.id===id,missed);
  await expect(page.locator("#filter-status")).toHaveValue("struggling");
  await expect(page.locator("#filter-order")).toHaveValue("hardest");
  expect(await page.evaluate(()=>window.app.filtered.map(r=>r.id))).toEqual([missed]);
});

for (const view of ["list","grid"]) {
  test(`Stats opens the card with the most recent trouble and the most lapsed leech in ${view} view`,async({app:page})=>{
    await page.click("#nav-openings");
    await page.fill("#queue-search","no results");
    await page.click("#nav-stats");
    await page.click('[data-stats-scope="openings"]');
    await page.waitForFunction(()=>window.app.statsData?.scope==="openings");
    await expect(page.locator("#btn-drill-trouble")).toBeDisabled();
    const ids=await page.evaluate(view=>{
      const a=window.app;
      a.state.settings.opening_queue_view=view;
      const [first,second]=a.state.openings;
      Object.assign(first,{difficulty:9,lapses:4,leech:true,status:"solved",state:"later",recent_ratings:[2,3,3],trouble:1,stability:2});
      Object.assign(second,{difficulty:6,lapses:1,leech:false,status:"solved",state:"later",recent_ratings:[1,2,3],trouble:3,stability:5});
      Object.assign(a.statsData,{hardest:[second,first],hardest_count:14,leeches:[first],leech_count:1});
      a.renderStats();
      return [first.id,second.id];
    },view);
    // Trouble cards: Hardest first, Leeches one click away
    await expect(page.locator("#stats-trouble-body tr").first()).toHaveAttribute("data-card-id",ids[1]);
    await expect(page.locator("#stats-acc-pill-trouble")).toHaveText("Top 2 of 14");
    await page.click('#stats-trouble-sort [data-trouble="leeches"]');
    await expect(page.locator("#stats-trouble-body tr")).toHaveCount(1);
    await page.click('#stats-trouble-sort [data-trouble="hardest"]');
    await page.click("#btn-drill-trouble");
    await page.waitForFunction(id=>window.app.currentDetail?.id===id,ids[1]);
    await expect(page.locator("#queue-search")).toHaveValue("");
    await expect(page.locator("#filter-order")).toHaveValue("hardest");
    expect(await page.evaluate(()=>window.app._neighbour(1)?.id)).toBe(ids[0]);
    await expect(page.locator("#srs-pill")).toContainText("Missed 1×");
    // Once it goes well it ranks lower, but a refresh of the list doesn't make Next skip the others
    // (nor do new Lichess games)
    expect(await page.evaluate(async()=>{
      const a=window.app;
      Object.assign(a.currentRow,{trouble:0});
      a._refreshFiltered();
      const next=a._neighbour(1)?.id;
      await a._refreshLichessCounts();
      const later=a._neighbour(1)?.id;
      a.filtered=a._computeFilteredQueue();
      return [next,later,a.filtered.map(r=>r.id)];
    })).toEqual([ids[0],ids[0],ids]);
    await page.click("#nav-stats");
    await page.waitForFunction(()=>window.app.statsData?.scope==="openings" && !window.app.statsData.hardest.length);
    await page.evaluate(()=>{
      const a=window.app;
      Object.assign(a.statsData,{leeches:[a.state.openings[0]],leech_count:1});
      a.renderStats();
    });
    await page.click('#stats-trouble-sort [data-trouble="leeches"]');
    await page.click("#btn-drill-trouble");
    await page.waitForFunction(id=>window.app.currentDetail?.id===id,ids[0]);
    await expect(page.locator("#filter-status")).toHaveValue("leeches");
    await expect(page.locator("#filter-order")).toHaveValue("hardest");
    expect(await page.evaluate(()=>window.app.filtered.map(r=>r.id))).toEqual([ids[0]]);
    await page.click("#btn-drill-now");
    await expect(page.locator("#review-tools button", { hasText: "Back to Stats" })).toBeVisible();
    // Navigating away via sidebar clears the Back to Stats return flag
    await page.click("#nav-drills");
    await page.click("#btn-review-due");
    await page.waitForFunction(() => window.app.currentDetail != null);
    await expect(page.locator("#review-tools button", { hasText: "Back to Stats" })).toHaveCount(0);
  });
}

test("Main lines start after the first moves you know, and a full review plays them all",async({app:page})=>{
  await page.click("#nav-openings");
  const open=full=>page.evaluate(async full=>{
    const a=window.app, row=a.state.openings.find(r=>r.ref==="main");
    const detail=await (await fetch("/api/opening/"+encodeURIComponent(row.id))).json();
    Object.assign(detail,{state:"due",start_ply:4,known_moves:2});
    a.currentRow=row; a.currentDetail=detail;
    a.study={full,errors:[],hints:0,slips:0,id:"t",started:Date.now()};
    a._startFreshOpeningDrill(detail);
    return {ply:a.currentNode.ply,moves:a._openingMoves(detail),all:detail.player_moves_full,
      text:document.getElementById("feedback-box").innerText,footer:document.getElementById("move-label")?.textContent};
  },full);
  const short=await open(false);
  expect(short.ply).toBe(4);
  expect(short.moves).toBe(short.all-2);
  expect(short.text).toContain(`You know the first 2 moves, so this starts at move 3. ${short.moves} moves to play.`);
  // A first slip here isn't at the line's branch move, so it still gets another try
  expect(await page.evaluate(()=>window.app._openingSlipForgiven())).toBe(true);
  const whole=await open(true);
  expect(whole.ply).toBe(0);
  expect(whole.moves).toBe(whole.all);
  expect(whole.text).not.toContain("You know");
});
