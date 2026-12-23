# Plan: the Explorer (version 1)

Written 23 December 2026. The design is the second mockup, `audit/explorer-mockup/explorer.html`.

## What version 1 does

You load a big database, such as Lumbra's Gigabase, and explore it on a new **Explorer** page in the app. Everything there is linked to your repertoire, your card memory and your Lichess games. SCID isn't needed for any of it.

**Included**
- Import from PGN or `.si5` on the Library page, with progress, time left and a Cancel button, and **Update** for a newer version of a database
- The page from the mockup: Table and Tree, popularity by year and by rating, top games, a game viewer, and rating and year filters
- Stockfish running live on the position in front of you
- **Drill these lines**, which opens your repertoire lines through the position on the Openings page
- **Open in Explorer** from an opening line or a drill
- Use from your laptop, like the rest of the app (importing stays on the PC)

**Left for version 2:** the buttons that save something. "Add to repertoire", "Save to a collection" and "Make an exercise here" need books the app can edit, and today your books live in SCID files that the app never writes to. Until then, the Explorer has **Copy line**, which copies the moves as PGN to paste into SCID.

## How it works

There are three parts.

**1. The importer** is a separate program that runs only during an import. It reads the games, builds the app's own database, and closes.

It's written in C# (`src/importer.cs`). The app builds it with the compiler that comes with Windows the first time you import, so there is nothing to install.

**2. The database** is a folder in `data/databases/`, inside the app's own folder. Its files are sorted once and then only read:

| Contents | Size for the Gigabase |
|---|---|
| The 13.7 million positions reached in 3 or more games: results by rating and period, and which games reached them | 1.3 GB |
| The moves of every game | 2.1 GB |
| Players, ratings, dates, events and results | 0.6 GB |
| **Total** | **3.9 GB** |

An update needs the same again while it runs, because the old copy stays in use until the new one is complete.

**3. The app** looks positions up directly in those files. Nothing extra stays running, and the database isn't loaded into memory.

**Rare positions.** Positions reached in one or two games are 96% of all positions, and storing them would take about 16 GB more. Instead, the app searches every game for them when you get to one. That takes 0.2 to 2 seconds, because most games can be ruled out after a few moves, and it finds games that arrived by another move order too.

## Decisions I've made

You can change any of these.

- **PGN and `.si5` both work.** PGN is the main format. `.si5` is the quick route for the Gigabase.
- **Updating means importing again.** The new copy is built next to the old one and replaces it only when it's complete, so a failed or cancelled import changes nothing.
- **Several databases can be loaded**, and you look at one at a time.
- **Engine games are left out:** 7,026 in the Gigabase. An earlier version of this plan said about 38,000, but most of those are games with an unnamed player ("NN"), many of them people, so they stay in. The number skipped shows when you hover the game count on the Sources page.
- **Opening names come from Lichess's list**, which is free to reuse. Some differ from SCID's: "Ruy Lopez" instead of "Spanish".
- **Main lines only.** Comments and variations inside database games aren't shown in version 1.
- **The Gigabase stays on your computer.** Its licence is non-commercial, so it never goes into the project's repository.

## The live engine

- It uses the Stockfish path and thread count already in Settings.
- It starts when you turn the switch on, and follows you from position to position.
- It stops at the depth in Settings (first built as 60 seconds on one position), closes, and keeps the result on screen.
- It closes when you turn it off, leave the page, hide the window or quit the app. It also closes 10 seconds after the page stops asking for results, for example when a laptop goes to sleep.
- Only one copy runs, even with two devices open: the last one to choose a position has it, and the other says so.

## Steps

Each step ends with something that works, and gets its own commit when you say so.

| Step | What gets built | Finished when |
|---|---|---|
| **1. Importer for `.si5`** (built) | C# importer, the database files, and a Reference databases section on the Library page with progress, Cancel, Update and Remove | Every count for the start position equals SCID's index, and 1,000 random positions match a separate count made with python-chess |
| **2. Looking things up** (built) | Positions, tree, filters, game lists and games, in Python | The numbers match a game-by-game recount, and a typical position takes under 0.1 seconds (it takes about 3 ms). They come out slightly higher than the mockup's, which left out games that reached a position late or through an unusual move order |
| **3. The Explorer page** (built) | The mockup's design, with a board of its own so a drill in progress isn't disturbed | You can use it on the Gigabase on both your PC and your laptop |
| **4. Links to your training** (built) | Repertoire marks, coverage, memory, your results, Drill these lines, Open in Explorer | The marks agree with the Openings page. A move counts as yours whenever it reaches a position in your lines, whatever the move order |
| **5. Live engine** (built) | The switch, evaluation bar, lines and arrow | No Stockfish process is left after any way of stopping it |
| **6. PGN import** (built) | A PGN reader for the same importer | The same games give the same database from PGN and from `.si5` (they do, byte for byte). A PGN file with 3.2 million games takes 26 seconds |

After step 3 you'd have an Explorer worth using. PGN comes last because the Gigabase already works through `.si5`, and the page doesn't depend on it.

Every step also gets automated tests that use a small sample database, so they run on GitHub without the Gigabase.

## Risks

- **Real PGN files are messy**, with odd text encodings, broken games and unusual starting positions. The importer skips what it can't read and reports it, as the app does for your books now.
- **Memory during an import** peaks at 2.3 GB, over the 1 GB I was aiming for. That's fine on a PC with 32 GB and it's all freed at the end, but it would need trimming for a small laptop.

Import time was a risk too. The Gigabase takes about 2 minutes, with every move of every game in the index.

## After version 1

2. **Your own books in the app:** add, edit and remove exercises with a board editor or a FEN, edit repertoire lines, and turn on the save buttons. This has to start with permanent card ids. A card's id is currently made from its book and position, so editing a position would lose its history.
3. **Full database tools:** search by player, event, position or material, find duplicates, and show comments and variations.
4. **The new name**, once you've chosen one. It can happen at any point and nothing above depends on it.
