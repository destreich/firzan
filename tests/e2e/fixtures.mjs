// Playwright fixtures: a fresh SCID Drills server per test, and a check that the page logs no errors.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test as base, expect } from "@playwright/test";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PYTHON = process.env.PYTHON || "python";

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON, [path.join(HERE, "serve_fixture.py"), "0"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => reject(new Error(`fixture server did not start:\n${err}`)), 20_000);
    proc.stdout.on("data", (d) => {
      out += d;
      const m = out.match(/^(http:\/\/\S+)/m);
      if (m) {
        clearTimeout(timer);
        resolve({ proc, url: m[1] });
      }
    });
    proc.stderr.on("data", (d) => (err += d));
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`fixture server exited (${code}):\n${err}`));
    });
  });
}

async function stopServer(proc) {
  const exited = new Promise((r) => proc.once("exit", r));
  proc.stdin.end(); // the server stops and removes its data folder when stdin closes
  const timeout = new Promise((r) => setTimeout(r, 5_000, "timeout"));
  if ((await Promise.race([exited, timeout])) === "timeout") proc.kill();
}

export const test = base.extend({
  // Opens the app on a fresh server and fails the test if the page logged any error
  app: async ({ page }, use) => {
    const { proc, url } = await startServer();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`console: ${m.text()}`);
    });
    await page.goto(url);
    await page.waitForFunction(() => window.app?.state && !window.app._starting && window.app._browsing);
    // Start the queue with the default filters (the Review button narrows them to due or new)
    await page.evaluate(() => window.app.startQueue());
    // Wait for the first item to finish loading, not just for its queue row to be selected
    await page.waitForFunction(() => {
      const a = window.app;
      return a?.state && a.currentRow && a.currentDetail?.id === a.currentRow.id && a.drillState === "awaiting_first";
    });
    try {
      await use(page);
      expect(errors, "page errors").toEqual([]);
    } finally {
      await stopServer(proc);
    }
  },
});

export { expect };

// Click from one square to another on the board (click-to-move)
export async function clickMove(page, uci) {
  for (const sq of [uci.slice(0, 2), uci.slice(2, 4)]) {
    const box = await page.locator(`#chess-board .sq[data-sq="${sq}"]`).boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  }
}

// Wait until it is the user's turn (returns the expected move) or the drill, or a new line's learn
// step, is over (returns null)
async function nextExpectedMove(page) {
  const handle = await page.waitForFunction(() => {
    const a = window.app;
    if (a.drillState === "completed" || a.drillState === "learned_opening") return { done: true };
    const exp = getMainlineChild(a.currentNode);
    if (a.board.interactive && exp && !a.awaitingReply) return { uci: exp.uci };
    return false;
  });
  const v = await handle.jsonValue();
  return v.done ? null : v.uci;
}

// Play the current exercise or opening line through to the end with the book moves (for a new
// opening line, this walks through its learn step)
export async function solveCurrent(page) {
  for (let i = 0; i < 40; i++) {
    const uci = await nextExpectedMove(page);
    if (!uci) return;
    await clickMove(page, uci);
  }
  throw new Error("drill did not finish");
}

// A legal move for the side to move that is not the book move
export async function wrongMove(page) {
  return page.evaluate(() => {
    const a = window.app;
    const expected = getMainlineChild(a.currentNode).uci;
    for (const f of "abcdefgh") {
      for (let r = 1; r <= 8; r++) {
        const from = f + r;
        for (const to of a.board._legalTargetsFrom(from)) {
          if (from + to !== expected.slice(0, 4)) return from + to;
        }
      }
    }
    return null;
  });
}

export const currentId = (page) => page.evaluate(() => window.app.currentRow.id);

// Wait until a different item than prevId is loaded and waiting for the first move. The queue row
// changes before the position finishes loading, so the row id alone is not enough.
export async function waitForNewDrill(page, prevId) {
  await page.waitForFunction(
    (id) => window.app.currentRow?.id !== id && window.app.currentDetail?.id === window.app.currentRow?.id &&
      window.app.drillState === "awaiting_first",
    prevId,
  );
}
