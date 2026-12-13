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
    await expect(page.locator("#btn-start-queue")).toBeDisabled();
    await page.fill("#queue-search","");
    await page.evaluate(()=>window.app._takeFreshState(structuredClone(window.app.state)));
    await expect(page.locator("#btn-start-queue")).toBeEnabled();
    expect(await page.evaluate(()=> {
      const {fen,flipped,interactive}=window.app.board;
      return {fen,flipped,interactive};
    })).toEqual({fen:"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",flipped:false,interactive:false});
    expect(await page.evaluate(()=>[window.app.currentRow,window.app.currentDetail,window.app.study])).toEqual([null,null,null]);
  }
  expect(requests).toEqual([]);
  await page.click("#btn-start-queue");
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

test("Today saves reviews without session tracking or idle prompts",async({app:page})=>{
  const requests=[];
  page.on("request",req=>{if (req.url().endsWith("/api/training")) requests.push(req.postDataJSON().action);});
  await page.click("#nav-today");
  await expect(page.locator("#session-end,#end-study,#study-preset option[value=time]")).toHaveCount(0);
  await page.click('[data-start="opening"]');
  await page.waitForFunction(()=>window.app.drillState==="learning_opening");
  await expect(page.locator("#pre-prompt")).toBeVisible();
  await page.click("#btn-drill-now");
  await expect(page.locator("#coach-breadcrumb")).toBeVisible();
  await expect(page.locator(".queue-card")).toBeVisible();
  await expect(page.locator("#pre-prompt")).toBeVisible();
  await page.evaluate(()=>{
    const now=Date.now();
    Date.now=()=>now+10*60*1000;
  });
  await page.click("#btn-hint");
  await page.click("#btn-hint");
  await solveCurrent(page);
  expect(await page.evaluate(()=>window.app.study.rating)).toBe(1);
  await expect(page.locator("#feedback-box")).toHaveClass(/\bwarn\b/);
  await page.click("#nav-today");
  await expect(page.locator("#today-content")).not.toContainText(/session/i);
  await expect(page.locator("#history-panel [data-repair]")).toHaveCount(1);
  expect(requests).toEqual([]);
  await expect(page.locator("#today-content")).toContainText("pending");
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
  await page.keyboard.press("3");
  await expect(page.locator("#feedback-box")).toContainText("Good");
  let regradePosts = 0;
  page.on("request", (req) => { if (req.url().includes("/record/easy")) regradePosts++; });
  await page.keyboard.press("3");
  await page.waitForTimeout(200);
  expect(regradePosts).toBe(0);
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

test("training preferences survive reload and a planned drill is visible despite due-only filters",async({app:page})=>{
  await page.click("#nav-today");
  await page.click("#study-options");
  await page.click('[data-settings-tab="devices"]');
  await page.check('[data-pref="home"]');
  await page.click('[data-settings-tab="appearance"]');
  await page.check('[data-pref="timer"]');
  await page.click('[data-settings-tab="drills"]');
  await page.selectOption('[data-pref="order"]',"recall");
  await page.check('[data-pref="interleave"]');
  await page.fill('[data-pref="hour"]',"3");
  await page.click("[data-settings-tab=books]");
  await page.selectOption('[data-rule="grade"]',"strict");
  await page.click("#btn-save-settings");
  await expect(page.locator("#settings-modal")).toBeHidden();
  await page.reload();
  await expect(page.locator("#page-today")).toBeVisible();
  const settings=await page.evaluate(()=>window.app.state.settings.training);
  expect(settings.hour).toBe(3);
  expect(settings.order).toBe("recall");
  expect(settings.interleave).toBe(true);
  expect(settings.books.Endgames.grade).toBe("strict");
  await page.click("#nav-drills");
  await page.selectOption("#filter-status","due");
  await page.click("#nav-today");
  await page.click('[data-start="exercise"]');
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

test("Opening inbox keeps actions aligned across short and long lines",async({app:page})=>{
  await page.setViewportSize({width:1450,height:900});
  await page.click("#nav-today");
  await expect(page.locator("#today-content")).toContainText("Opening inbox");
  await page.evaluate(()=>{
    const a=window.app;
    const row={side:"White",move:"Qd2",expected:"f3",count:2,exposure:2,recent:1};
    a.state.training.inbox=[
      {...row,id:"short",path:"1.e4"},
      {...row,id:"long",path:"1.e4 c5 2.Nf3 d6 3.d4 cxd4 4.Nxd4 Nf6 5.Nc3 a6 6.Be3 e5 7.Nb3 Be6 8.f3 Be7 9.Qd2 O-O 10.O-O-O Nbd7 11.g4 b5"}
    ];
    a._renderToday();
  });
  await page.evaluate(()=>{window.app._showInbox=true;window.app._renderToday();});
  const rows=page.locator("#today-content .decision");
  await expect(rows).toHaveCount(2);
  for (const [key, explanation] of Object.entries({
    drill:/Opening weaknesses.*without grading/, priority:/Smart review.*due date/,
    intentional:/deliberate/, dismiss:/removes the deviation/
  })) {
    const action=rows.first().locator(`[data-decide="${key}"]`);
    await action.hover();
    await expect(action).toHaveAttribute("title",explanation);
  }
  await page.keyboard.press("Tab");
  await rows.first().locator('[data-decide="drill"]').focus();
  await expect(page.locator(".keyboard-tip")).toContainText("without grading");
  await page.keyboard.press("Escape");
  await expect(page.locator(".keyboard-tip")).toBeHidden();
  await expect(rows).toHaveCount(2);
  for (const narrow of [false,true]) {
    const positions=await rows.evaluateAll((items,compact)=>items.map(item=>{
      if (compact) item.style.width="26rem";
      const [moves,actions]=item.children;
      const box=actions.getBoundingClientRect();
      return {left:box.left,below:box.top>=moves.getBoundingClientRect().bottom,
        overflow:item.scrollWidth>item.clientWidth};
    }),narrow);
    expect(positions[0]).toMatchObject({below:narrow,overflow:false});
    expect(positions[1]).toEqual(positions[0]);
  }
});

test("Today filters old deviations without hiding reviewed decisions or changing limits", async ({app:page})=>{
  await page.evaluate(()=>{
    const a=window.app;
    const row={side:"White",path:"1.e4",move:"Bc4",expected:"Bb5",count:3,exposure:5,recent:0};
    a.state.training.inbox=[{...row,id:"old"},{...row,id:"new",recent:1},{...row,id:"done",decision:"dismiss"}];
    a.activePage="today";
    a._renderToday();
  });
  const today=page.locator("#today-content");
  await expect(today).toContainText("Opening inbox · 1");
  await expect(today.locator(".decision")).toHaveCount(0);
  await expect(today).toContainText("Using your daily limits");
  await page.evaluate(()=>{window.app._showInbox=true;window.app._renderToday();});
  await expect(today.locator('[data-inbox="old"]')).toHaveCount(0);
  await expect(today.locator('[data-inbox="new"]')).toHaveCount(1);
  await expect(today.locator('[data-inbox="done"]')).toHaveCount(1);
  await page.evaluate(()=>{
    const a=window.app;
    a._showInbox=false;
    a.state.settings.training.adaptive=true;
    a.state.training.inbox=a.state.training.inbox.slice(0,1);
    a._renderToday();
  });
  await expect(today).toContainText("Using suggested limits");
  await expect(today).toContainText("Opening inbox · 0");
  await expect(today).not.toContainText("Reviewed decisions");
});

test("Overview previews the selected plan and Library keeps browsing separate",async({app:page})=>{
  await page.click("#nav-today");
  await page.click('[data-preset="reviews"]');
  await expect(page.locator('[data-start="preset"]')).toBeDisabled();
  await page.click('[data-preset="new"]');
  await expect(page.locator(".study-hero h2")).toHaveText("4 new");
  await page.click("[data-inbox-open]");
  await expect(page.locator("#page-today h1")).toHaveText("Opening inbox");
  await page.click("[data-return]");
  await page.click("#btn-toggle-sidebar");
  await page.click("#library-toggle");
  await expect(page.locator("#nav-openings")).toBeHidden();
  await page.click("#library-toggle");
  await page.click("#nav-openings");
  await expect(page.locator("#btn-start-queue")).toBeVisible();
});


test("Stats compares matching periods and carries the personal filter into Exercises", async ({app:page})=>{
  await page.route(/\/api\/stats\?scope=(all|exercises|openings)$/,async route=>{
    const response=await route.fetch();
    const json=await response.json();
    if (json.insights) {
      const pair={current:{total:5,clean:4,hint:1},previous:{total:10,clean:6}};
      json.insights[7].groups={"All":pair,"Openings":pair,"Personal cards":pair};
      json.insights[7].sources=[{group:"Personal cards",label:"Missed moves",chapter:"Example",...pair}];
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
  await panel.locator("[data-filter='Personal cards']").click();
  await expect(panel.locator("[data-group='Personal cards']")).toHaveAttribute("aria-pressed","true");
  await expect(panel).toContainText("Missed moves");
  await panel.locator("[data-group='Book exercises']").click();
  await expect(panel).not.toContainText("Missed moves");
  await panel.locator("[data-days='90']").click();
  await expect(panel).toContainText("Prior 90 days");
  await page.click('[data-stats-scope="openings"]');
  await panel.locator("[data-compare='lichess']").click();
  await expect(page.locator('[data-stats-scope="lichess"]')).toHaveClass(/active/);
  // The tab highlights before its request completes. Keep the fixture alive until it renders.
  await expect(page.locator("#stats-lc-chapters [data-lc-settings]")).toBeVisible();
});


test("Startup sync goes straight to Today without opening a drill", async ({app:page})=>{
  const state=await page.evaluate(()=>window.app.state);
  state.settings.training.home=true;
  state.settings.auto_sync_on_startup=true;
  const cards=[];
  page.on("request",r=>{ if (/\/api\/(exercise|opening)\//.test(r.url())) cards.push(r.url()); });
  await page.route("**/api/state",route=>route.fulfill({json:state}));
  let finish;
  const gate=new Promise(resolve=>{finish=resolve;});
  await page.route("**/api/sync",async route=>{
    await gate;
    await route.fulfill({json:state});
  });
  await page.reload();
  try {
    await expect(page.locator("#launch-status")).toHaveText("Syncing SCID databases…");
    await expect(page.locator("#page-drills")).toBeHidden();
    await page.keyboard.press("Space");
  } finally {
    finish();
  }
  await expect(page.locator("#page-today")).toBeVisible();
  await expect(page.locator("#launch")).toHaveCount(0);
  await expect(page.locator("#today-content")).toContainText("Study by category");
  expect(cards).toEqual([]);
  await page.click("#nav-openings");
  await expect(page.locator("#page-drills.browsing")).toBeVisible();
});

test("A failed library load offers retry and a failed sync keeps the initial library", async ({app:page})=>{
  const state=await page.evaluate(()=>window.app.state);
  state.settings.training.home=true;
  state.settings.auto_sync_on_startup=true;
  let first=true;
  await page.route("**/api/state",route=>{
    if (!first) return route.fulfill({json:state});
    first=false;
    return route.fulfill({body:"invalid response"});
  });
  await page.route("**/api/sync",route=>route.fulfill({body:"invalid response"}));
  await page.reload();
  await expect(page.locator("#launch-status")).toContainText("Couldn’t open your library");
  await page.click("#launch-retry");
  await expect(page.locator("#page-today")).toBeVisible();
  await expect(page.locator("#toast-stack")).toContainText("Sync failed");
  await expect(page.locator("#today-content")).toContainText("Study by category");
});


for (const view of ["list","grid"]) {
  test(`Stats opens the exact highest D and most lapsed leech in ${view} view`,async({app:page})=>{
    await page.click("#nav-openings");
    await page.fill("#queue-search","no results");
    await page.click("#nav-stats");
    await page.click('[data-stats-scope="openings"]');
    await page.waitForFunction(()=>window.app.statsData?.scope==="openings");
    await expect(page.locator("#btn-drill-hardest")).toBeDisabled();
    const ids=await page.evaluate(view=>{
      const a=window.app;
      a.state.settings.opening_queue_view=view;
      const [first,second]=a.state.openings;
      Object.assign(first,{difficulty:6,lapses:4,leech:true,status:"failed",state:"later"});
      Object.assign(second,{difficulty:9,lapses:0,leech:false,status:"solved",state:"later"});
      Object.assign(a.statsData,{hardest:[second,first],leeches:[first],leech_count:1});
      a.renderStats();
      return [first.id,second.id];
    },view);
    await expect(page.locator("#stats-hardest-body tr").first()).toContainText("9.0");
    await expect(page.locator("#stats-leeches-body tr")).toHaveCount(1);
    await page.click("#btn-drill-hardest");
    await page.waitForFunction(id=>window.app.currentDetail?.id===id,ids[1]);
    await expect(page.locator("#queue-search")).toHaveValue("");
    await expect(page.locator("#filter-order")).toHaveValue("hardest");
    expect(await page.evaluate(()=>window.app._neighbour(1)?.id)).toBe(ids[0]);
    await page.click("#nav-stats");
    await page.waitForFunction(()=>window.app.statsData?.scope==="openings" && !window.app.statsData.hardest.length);
    await page.evaluate(()=>{
      const a=window.app;
      Object.assign(a.statsData,{leeches:[a.state.openings[0]],leech_count:1});
      a.renderStats();
    });
    await page.click("#btn-drill-leeches");
    await page.waitForFunction(id=>window.app.currentDetail?.id===id,ids[0]);
    await expect(page.locator("#filter-status")).toHaveValue("leeches");
    await expect(page.locator("#filter-order")).toHaveValue("lapses");
    expect(await page.evaluate(()=>window.app.filtered.map(r=>r.id))).toEqual([ids[0]]);
    await page.click("#btn-drill-now");
    await expect(page.locator("#review-tools button", { hasText: "Back to Stats" })).toBeVisible();
    // Navigating away via sidebar clears the Back to Stats return flag
    await page.click("#nav-today");
    await page.click("#nav-openings");
    await page.click("#btn-start-queue");
    await page.waitForFunction(() => window.app.currentDetail != null);
    if (await page.locator("#btn-drill-now").isVisible()) await page.click("#btn-drill-now");
    await expect(page.locator("#review-tools button", { hasText: "Back to Stats" })).toHaveCount(0);
  });
}
