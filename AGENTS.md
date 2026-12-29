# Working on Firzan

For coding agents and people new to the code. [README.md](README.md) describes what the app does; this file is about changing it safely.

Firzan is a chess trainer for one user on Windows: a Python server (standard library, python-chess and pywebview) and a plain JavaScript page in an Edge WebView2 window. There is no build step, web framework or bundler. The owner uses it daily, on more than one PC, so **`data/` is real and irreplaceable** and `main` is what they run.

## Rules
1. **Never test on `data/`.** Tests make their own folders. To look at the app with real content, use a copy ([below](#trying-things-out)).
2. **Never copy `data/sharing.json` along.** It ties a data folder to the owner's shared OneDrive folder, and a copy that has it writes there under this PC's name.
3. **Don't write files in `data/` by hand while the app may be running.** One copy of the app runs at a time (`desktop.SingleInstance`), and it keeps the state in memory.
4. **Commit and push only when asked.** Work goes straight to `main`, without branches or pull requests, unless the owner says otherwise.
5. **Keep to the request.** Mention other problems you notice rather than fixing them along the way.

## Commands
```powershell
python src/app.py                              # the app, on the real data (--browser: in the default browser)
python -m unittest discover -s tests           # all unit tests
python -m unittest discover -s tests -p "test_sharing.py"   # one file
pip install -r requirements-dev.txt            # once
ruff check src tests
npm ci; npx playwright install chromium        # once
npm run lint
npx playwright test --fully-parallel --workers=5   # all browser tests: about 2 minutes (npm run test:e2e: 6)
npx playwright test -g "part of a test's name"  # add --repeat-each=10 to see if it is flaky
```
- Use `discover`: `python -m unittest tests.test_server` can't find the shared helpers in `tests/`.
- CI may be switched off on GitHub (it was in December 2026, to save minutes). **A push without a red cross proves nothing, so run the checks yourself:** both linters and the unit tests for every change, and the browser tests that touch what you changed. Run all of them for changes to `core.js`, `util.js`, `drill.js`, `index.html` or shared styles.
- The code must work on Python 3.12 (ruff's target) as well as the newest version, which CI uses.

## Where things are
| Files in `src/` | What they do |
|---|---|
| `app.py`, `desktop.py`, `launcher.cs` | Window, tray, single instance, start with Windows. `Firzan.exe` is built from `launcher.cs` and isn't in git |
| `server.py`, `http_api.py`, `dialogs.py` | `AppState` (in-memory state & lock), HTTP/JSON API handler, native file/folder pickers |
| `ledger.py`, `srs.py`, `training.py` | Saving reviews (SQLite), FSRS-5 scheduling, the daily plan |
| `library.py`, `books.py` | The PGN files of the books, their earlier versions, and reading them into cards |
| `exercises.py`, `repertoire.py`, `games.py` | PGN to exercises, opening lines and master games |
| `gameedit.py`, `bookedit.py` | Changing one game of a book, and keeping the progress of its cards |
| `refdb.py`, `importer.cs`, `explore.py`, `links.py`, `opening_names.py` | Reference databases and the Explorer |
| `engine.py`, `blunders.py`, `lichess.py`, `stats.py` | Stockfish, blunder cards, Lichess games, Stats |
| `sharing.py`, `remote.py`, `updates.py` | Data on several PCs, access over Tailscale, commits on GitHub |
| `settings.py`, `common.py` | Defaults of the settings; paths, atomic writes, comments and NAGs |

Most files start with a docstring or comment that explains their design. Read it first. The frontend's layout is in the README. `docs/explorer-plan.md` is the original plan of the Explorer, not a description of today's app.

## What to watch out for

### Progress belongs to card ids
- An exercise's id is a hash of its book's file name and position (or an id written in the PGN). An opening line's id is a hash of the file name and its **last position**. So renaming a book's file, or changing how ids are made, orphans its progress. Names shown to the user are separate (`db_display_names`).
- Making a line longer or shorter moves its progress to the new id (`repertoire.plan_line_migrations`). Changing the moves in the middle makes a new, unlearned line. Tell the owner when an edit does that.
- Reviews go through the `@atomic` methods of `AppState`, which save everything or nothing. Don't write to a `Progress` directly.
- SQLite is the truth. The JSON files next to it are exports, overwritten after every change.

### Editing books
- Go through `bookedit.edit`, never the file itself. It keeps the version from before, moves progress, and makes the cards again. (`app.library.change` only does the first; `app.load_books()` has to follow.)
- python-chess 2 has a **list**, `node.comments`. Setting `node.comment` does nothing, without an error. Write with `gameedit._note`, read with `common.pgn_comment`.
- In a repertoire, a side line on the user's own turn marked `?`, `??` or `?!` is a trap to warn about, not a line to learn. Every opponent move that branches off becomes a line of its own.
- Notes in the owner's repertoires are short and practical: what the move does, "After 12.g4 play 12...h6", and at the end of a line "Idea: … Plan: … White wants …". Check every move and claim with Stockfish, and what people play in the reference database.

### Server
- Hold `app.lock` to read or change state; it's reentrant. `sharing._round_lock` is always taken before it, never after. Don't wait for the network, git or an engine while holding it.
- A new setting needs a default in `settings.py` (others are dropped on load), its name and validation in `AppState.update_settings`, and a decision: is it shared between PCs (`sharing.SHARED_SETTINGS`), or only changeable on the PC itself (`LOCAL_ONLY_SETTINGS`)?
- A new POST route that changes what windows show goes in `CHANGING_ROUTES`. One that acts on the PC's desktop goes in `LOCAL_ONLY_ROUTES`, so other devices can't call it.
- Background work that finishes later calls `app.bump_revision()`. Open pages notice within 20 seconds; for sooner, see `looking` in `updates.js`.
- Changing what the shared zip contains so that older copies would misread it means raising `sharing.FORMAT`. Older copies then leave the file alone and ask to be updated.
- Write files whole, with `common.atomic_write_*`. Sync programs and virus scanners can hold them for a moment.
- Start programs with `CREATE_NO_WINDOW`, a timeout and no standard input, or a console flashes up or the app hangs.
- Some names still say SCID (`X-SCID-Token`, `scid_ui_scale`, the mutex). Pages, saved data and older copies depend on them, so leave them.

### Page
- All scripts share one global scope. A feature file adds methods with `mixinMethods(FirzanApp, class …)`, which throws if a name is taken. A new file needs a `<script>` in `index.html` before `main.js` and a mention in the README. A name used across files must be listed in `eslint.config.mjs`.
- `applyServerState` runs again whenever something changed elsewhere, also in the middle of a drill. Rendering has to be repeatable and must not lose what the user is doing.
- Put text from books, games or the server through `escapeHtml`.
- **Sizes are in `rem`**, because the UI zoom (75–150%) scales the root font size. Pixel sizes inside `rem` columns break at some zooms. Check 75%, 100% and 150%, and a window about 1000 px wide.
- Colours, type sizes and corners come from the variables at the top of `src/web/css/base.css` (page styles are split across `src/web/css/{base,drills,stats,explorer,library,viewer}.css`). Card states have one colour each across the app. Search across `src/web/css/` for every rule of a selector before changing it.
- The page is also used from other devices (`SCID_REMOTE`). Hide there what only works on the PC (class `local-only`).

### Tests
- Name them as a sentence about behaviour. Fix a bug together with a test that fails without the fix, where that is practical.
- Tests never use the network, Tailscale, the real Lichess or an installed Stockfish. Pass in a fake, as `test_remote.py` and `test_updates.py` do.
- Nothing a test runs may touch `data/`: give what you write the folder to use, as `common.log_event(message, data_dir)` asks for.
- In browser tests, wait for what a click leads to before you read or go on, and pick a row by its `data-id` rather than its place: lists are sorted again when background work ends.
- A browser test fails on any console error. `tests/e2e/serve_fixture.py` is its server.

## Trying things out
Copy the data, without the reference databases and what connects it to other places, and serve the copy. `AppState` puts everything next to `progress_path`:
```python
# python try_copy.py <a new folder>     Run it from the repository's root; put the script outside it
import json, os, shutil, sys, time
sys.path.insert(0, "src")
import server

copy = os.path.abspath(sys.argv[1])
shutil.copytree("data", copy, ignore=shutil.ignore_patterns(
    "sharing.json", "instance.json", "databases", "webview_cache", "backups"))
path = os.path.join(copy, "settings.json")
with open(path, encoding="utf-8") as f:
    settings = json.load(f)
settings.update(lichess_username="", remote_access=False, start_with_windows=False)
with open(path, "w", encoding="utf-8") as f:
    json.dump(settings, f)

app = server.AppState(settings_path=path, progress_path=os.path.join(copy, "drill_progress.json"),
                      sync_state_path=os.path.join(copy, "sync_state.json"))
app.load_books()
srv = server.DrillsServer(app_state=app)
print(srv.start(), flush=True)
try:
    while True:
        time.sleep(1)
except KeyboardInterrupt:
    srv.stop()
```
Rehearse a change to the owner's books on such a copy first, and compare the cards and progress before and after. For the real one, close the app, hold `desktop.SingleInstance()`, use `server.AppState()` without arguments, and finish with `app.sharing.close()` so the other PCs get it.

## Style
- Python: 120 columns, ruff's rules in `pyproject.toml`, only the packages in `requirements.txt`. Ask before adding one.
- Comments say why, in plain sentences. Text in the app is short, addresses the user as "you", and says what to do next.
- Update the README in the same commit when behaviour the user can see changes, and this file when something here stops being true.
- Commit messages: a subject that says what changed for the user ("Fit the history squares in their column at every zoom"), then a short body with the reason.
- Rebuild `Firzan.exe` with `Build Launcher.ps1` after changing `launcher.cs` or the icon.
