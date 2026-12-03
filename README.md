# SCID Drills

Modern spaced-repetition chess exercise trainer for exercises stored in SCID 5 (`.si5`/`.sg5`/`.sn5`) databases.

## Features
- **Strictly read-only SCID sync**: Copies selected `.si5`/`.sg5`/`.sn5` databases into an isolated temporary folder before SCID 5.2 exports them to local cached PGNs. Your original SCID files are never modified or locked.
- **Automatic startup sync**: Scans your selected SCID databases on every launch, re-exports only databases that changed since the last sync, and automatically imports newly added exercises while preserving all spaced-repetition progress.
- **Smart exercise parsing**:
  - Handles standard FEN-setup exercises starting directly at the puzzle position.
  - Handles full games with `DIAGRAM POSITION` / `EVALUATION POSITION` / `EXERCISE POSITION` markers — including single games containing multiple diagram positions (such as *300 Most Important Chess Positions*).
- **Book-faithful variation drilling with FSRS-5**:
  - **FSRS-5 spaced repetition** (target retention, max interval, relearn delay, and interval fuzz configurable in Settings) grades automatically on **move 1** (`Clean` = Good, `Hint` = Hard, `Miss/Reveal` = Again).
  - Once you find move 1, the opponent replies (auto after configurable delay or manual advance) and you play through the rest of the mainline variation — hints and misses on moves 2+ do not affect FSRS.
  - Move comments stay hidden while solving (headers and pre-move prompts are shown); once finished or revealed, the full interactive Variation & Comments Explorer (mainline, nested sidelines, En Croissant-colored NAGs, and book comments) unlocks.
- **Modern native desktop UI**:
  - Opens in a native Windows Edge WebView2 desktop window via `pywebview` (or pass `--browser` to open in your default browser).
  - HiDPI SVG chess pieces served offline from `python-chess`, smooth piece-slide animations, drag-and-drop + click-to-move, inline promotion chooser, Lichess-style right-click calculation arrows & circles, toggleable Web Audio sounds, and three themes (*Midnight Slate*, *Solarized Dark*, *Warm Paper Light*).

## Setup & Running
Install dependencies:
```powershell
pip install -r requirements.txt
```

Launch the desktop app using **`SCID Drills.exe`** (native Windows launcher with the cropped Bishop icon baked in — right-click it to **Pin to taskbar**, **Pin to Start**, or send to your Desktop), by double-clicking **`SCID Drills.pyw`**, or from a terminal:
```powershell
python src/app.py
# Or open in your default web browser instead:
python src/app.py --browser
```

To build or reinstall `SCID Drills.exe` on any Windows machine (using Windows' built-in `.NET` compiler, with optional `-Desktop` / `-StartMenu` flags):
```powershell
.\Build Launcher.ps1
# or:
.\Build Launcher.ps1 -Desktop -StartMenu
```

## Keyboard Shortcuts
- `H` — Hint (highlights the piece to move)
- `R` — Restart current exercise from move 1
- `S` — Show answer (reveals mainline, sidelines & book comments)
- `Space` / `Enter` — Next exercise (once completed/revealed)
- `F` — Flip board
- `←` / `→` / `Home` / `End` — Step through unlocked variations
- Right-click / right-drag on board — Draw calculation circles & arrows (`Shift` red, `Alt` blue, `Ctrl` amber)

## Running Tests
```powershell
python -m unittest discover -s tests -v
```
