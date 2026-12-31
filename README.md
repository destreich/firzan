# Firzan

[![CI](https://github.com/destreich/firzan/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/destreich/firzan/actions/workflows/ci.yml)

A chess training app for Windows, built around spaced repetition. It drills your opening repertoire and the exercises you've saved from books, and it lets you explore databases of millions of games.

![The Openings page: a repertoire line to play on the board, and every line coloured by how well it's remembered (sample data)](docs/images/openings.png)

## Why I built it
I wanted a way to drill my opening repertoire, and to review the exercises I'd saved from chess books. It grew from there into a full chess program in the spirit of SCID, ChessBase and En Croissant, with Lichess integration and a focus on spaced repetition for learning.

## What it does
- **Drills** for exercises and opening lines, scheduled with FSRS-5 so each one comes back around when you're about to forget it.
- **An explorer** for big game databases: what's played in any position, how it scores, and where your own repertoire has gaps.
- **Lichess integration:** see which of your lines you actually meet, and turn your blunders into cards.
- **Guess the Move** on annotated master games, a game and book editor, and Stockfish analysis throughout.

![The Explorer on a main line of the Ruy Lopez, in a database of 13.4 million games: the moves played, how they score, their popularity over time, and the top-rated games](docs/images/explorer.png)

## How it's built
Python on the back end, plain JavaScript on the front end (no framework or build step), SQLite for training records, and a C# importer for the big databases.

I designed and directed Firzan, and AI coding agents (Claude Code and Gemini) wrote the code. I decide what it should do, test it, and use it every day. My friend [mckeimic](https://github.com/mckeimic) worked on parts of it with me.

A few design choices:
- **Big databases get their own file format.** The importer reads a PGN or SCID 5 file once and writes indexed files that are looked up straight from disk. 13.4 million games took just under two minutes on my PC.
- **Two PCs can't overwrite each other's data.** Each one writes only its own file to a shared folder and reads the others', so a sync service never has two versions of a file to choose from.
- **Your books stay ordinary PGN files,** so you can take them to any other chess program.
- **It's tested:** over 400 unit tests, and over 140 browser tests that use the real interface.

To try it, go to [Setup & running](#setup--running). The rest of this page is the user guide, and [AGENTS.md](AGENTS.md) is for working on the code.

The *firzan* is the counsellor of medieval Arabic chess, the piece that later became the queen. Until December 2026 the app was called SCID Drills.

## Daily training

The app opens in browse mode on **Drills** (and selecting **Drills**, **Openings** or **Guess the Move** in the sidebar returns to browsing, unless a game is paused or under way) alongside the standard starting position. Browsing leaves the board inactive and uses no hints. Select a row or tile to start there, or press **Review N due** in the top bar (**Learn N new** when nothing is due) to work through today's queue. The button hides while you drill. On **Guess the Move**, **Start queue** opens the next game.

Use **Settings → Daily limits** for new material and study-day rollover. Use **Settings → Scheduling** for FSRS parameters. **Practice & grading** holds how opening lines start and the per-book rules, and **Board & replies** the board look and opponent replies.

- **Study day.** Hard, Good and Easy come due at the start of a future study day (04:00 on the main PC by default). Existing reviews align once on upgrade. Changing the start hour moves them to the new boundary on their scheduled study date, at least one study day after the attempt. Again uses elapsed minutes, even across the boundary. Seeing a card again on the same study day counts as a repeat and lengthens its interval only a little; from the next study day on it is a full review. The laptop follows the PC's study day.
- **Workload.** Book, repertoire and Game mistakes limits are independent. Game mistakes get two new cards a day by default. Advice starts from your configured maximum and reduces it when, over at least 20 delayed reviews in the last 30 days, you passed fewer than 85% (Hard counts as a pass), or when the due cards of a kind would take more than 30 minutes. Enable Apply suggested limits for automatic reduction. Keep going opts into extra work. The top bar says about how long today's cards will take, from your average time from one grade to the next, so with the time you take to read the answer. A gap of two minutes or more counts as a break and is left out. It needs five such times for a kind of card. The popups of a book, of the strip over the queue and of Coverage in Stats give the day you'll have started every card at today's limit.
- **Recall trends.** Stats compares the last 7, 30 or 90 days with the preceding period of equal length. Delayed recall uses the first attempt per card per study day at least 12 hours after the previous attempt. Clean recall requires Good or Easy with no hints or errors. Older reviews without recorded assistance remain in the activity history. First-move and opening-start breakdowns use reviews that captured those details. **Mistakes you repeat**, beside the table, lists the moves you got wrong or needed help with in at least two delayed reviews of the period, with what you played instead. Click one to find the right move, without changing its grade or due date. Two reviews in a row without the mistake take it off the list.
- **Exploring Stats.** Select a category on All to open its breakdown. Exercises can separate book exercises from Game mistakes. Games distinguishes first plays from replays. Openings links to Lichess, where chapter results use the configured import period alongside the selected recall period. The date and source controls in the recall panel leave the schedule and activity charts unchanged.
- **Ungraded practice.** Stats offers a practice link after errors on the same decision in two delayed reviews in the selected period, and Lichess recent games open ungraded practice on the matching repertoire line.
- **Review order.** Among due opening lines, the ones you just failed come first, then lines where your Lichess games left the repertoire (recent games weigh more, with a 60-day half-life), then the ones you're most likely to have forgotten. Due dates stay unchanged. The speed filter applies to games in the local cache.
- **Game mistakes.** One book on the Drills page holds the cards made from your own mistakes: a chapter each for Opening, Middlegame and Endgame blunders in your Lichess games, and Master games for moves you missed in guess-the-move. A mistake gets a card only if no repertoire line or book exercise already has you study the position. Blunders count from a configurable win-probability drop in percentage points (default 10). Existing cached analyses may lack smaller mistakes. Incremental sync revisits the most recent week relative to the last imported game.
- **Save recovery.** If a save is unconfirmed, keep the window open and use Retry save. The same request can safely be retried. A conflicting edit in another window requires reloading the card.

## Features

### Library
- **Everything in one place, by what it's for:** opening repertoires, exercise books, master games, my games and reference databases. Click one to open it: exercise books and repertoires in the editor, games on the Games page. **Drill** in the ⋯ menu shows only that book on the Drills or Openings page.
- **Your books are ordinary PGN files** in `data/library/`, one folder for each kind. **Add to library…** makes a book from a PGN file, or an empty one to fill in the editor (a PGN file you put in one of the folders yourself is a book from the next start); the ⋯ menu renames it, adds games to it, shows its file, or deletes it. A deleted book can be brought back from the bottom of the page, with its review history.
- **History:** before the first change of each day, the app keeps the book as it was (the last 30 versions). Going back to one keeps the current version too.
- **Drill switch:** a book or repertoire that is off stays in the library, out of your drills.
- **My games** (Online and OTB) also count in the Explorer's column of your games, next to your Lichess games. A game that is in both counts once.
- **Master games and my games** open on the Games page.
- **Unreadable games are reported.** If a game contains an illegal or unreadable move, the app says so when it starts, and the Library marks the book with a ⚠ count. Hover it to see which games to fix.

### Coming from SCID
The app doesn't need SCID. To bring a SCID database in, export it to PGN there and add that file to the library. Earlier versions of the app copied changed SCID databases into the library by themselves; those books are now ordinary books of the library, and SCID's files are neither read nor changed.

### Reference databases (Library page)
- **Import** adds a big game collection, such as Lumbra's Gigabase, from a PGN file or a SCID 5 database into the app's own indexed files in `data/databases/`. The original is only read, and the app doesn't need it afterwards.
- **Progress** shows the stage, time so far, time left and a Cancel button; the Library entry in the sidebar shows the percentage. 13 million games take about 2 minutes and 4 GB, a little longer from PGN. An import carries on while you use the app, and stops if you quit.
- **Update** imports a newer version. The old copy stays in use until the new one is complete, so cancelling changes nothing. **Remove** deletes only the app's copy.
- **Left out:** games by chess engines, deleted games, games from a custom starting position, and games with a move that can't be played. Hover the game count to see how many.
- Imports can be watched and cancelled from another device, but only started on the PC. The importer (`src/importer.cs`) is built into `data/bin/` with Windows' C# compiler the first time.

### Explorer (Explorer page)
- **Any position in a reference database:** the moves played, how often, how they scored for White or Black, the players' average rating, when each was popular, and the highest-rated games. The opening names are [Lichess's list](https://github.com/lichess-org/chess-openings) (public domain).
- **Filters** for the players' average rating and the years apply to every figure on the page.
- **Table or Tree.** The tree lays out up to ten of the most played lines, four moves deep. Click a move to go there.
- **Your repertoire:** each move shows how many of your lines it leads to and how well you remember them, including lines that get there by another move order. The bar under the moves says how much of what's played your repertoire answers, and the biggest gap. **Drill these lines** opens just those lines on the Openings page, the ones giving you most trouble first.
- **Your games:** the You column has your own score with each move, from the Lichess games the app already uses.
- **From a drill:** when you finish an exercise or an opening line, **Explorer** (`X`) next to Restart opens its position there. **Back to the drill** (`X`) returns to it as you left it. **Open in Explorer** is also in the right-click menu of every card.
- **Move around** by playing on the board, clicking a move, or with `←` `→` `Home` `End` and the scroll wheel. `→` at the end of your line plays the most popular move. `F` switches sides. **Copy line** copies the moves as PGN.
- **Type or paste moves** in the field under the board: a move, a line, a whole PGN or a position (FEN). They carry on from the board, or go where their move number says (`3. Bc4` replaces move 3 and what follows it).
- **Live engine:** the switch under the board (`L`) has your Stockfish think about the position: an evaluation bar, the three best lines and a green arrow for the best move. Click a move in a line to play up to it. It goes to the depth in `Settings → Stockfish` (26 by default) and shows how far it is, and closes when you switch it off, leave the page, hide the window or quit.
- **Clear** removes every move, `Backspace` takes back the last one, and the ✕ after the current move removes the ones that follow it.
- **Games** open where they reached your position. **Explore this position** carries on from any move of a game, and `Esc` goes back.
- **Rare positions** (one or two games) are found by searching the whole database, which takes up to a couple of seconds.

### Exercise drills (Drills page)
- **Two exercise formats:**
  - FEN-setup exercises that start directly at the puzzle position.
  - Full games with `DIAGRAM POSITION` / `EVALUATION POSITION` / `EXERCISE POSITION` markers. One game can contain several diagrams (e.g. *300 Most Important Chess Positions*). The marker pattern is editable in Settings.
- **Hybrid grading** gives Again for a first-move miss or reveal, Hard after assistance or a continuation error, and Good for a clean solution. In **Settings → Practice & grading**, choose First move or Strict instead, per book. Each book also sets what happens to a sideline the book gives for your move (retry without penalty by default, retry only if it's marked !, or count it as a miss; a ?-marked sideline is always a miss) and to a move Stockfish rates as good as the book's (retry by default, accept, or count it as a miss). The default compares off-book moves with a quick (about 1 s) Stockfish check.
- **Calculate** lets you enter both sides before checking the predicted main line. Undo move takes back the last move you entered. Enter or Check line compares it to the book and says at which move the two differ. This mode uses the written line, including the opponent's replies.
- **Repair** repeats a missed decision without grading. Restart preserves unfinished assistance and replays a recorded attempt ungraded. Use the four grade buttons or keys 1–4 to correct the latest result.
- **Comments stay hidden while you solve.** Afterwards, the explorer shows the main line, sidelines, NAG symbols and book comments, and you can play free moves from any position.
- **Undo slip** reverses an accidental first move and restores the previous schedule.

### Opening repertoire trainer (Openings page)
- **Hints and alternatives:** one hint earns Hard and two earn Again. A recognized alternative repertoire move lets you retry. The default mix starts 20% of due branch reviews from move one.
- **Every opponent variation becomes its own line to drill**, from the start to the end of the line. Your side (White/Black) is detected from the `Site`/player headers (e.g. `Rep_White`) or the filename.
- **Start mode:** *From branch* starts where a line splits off from the ones before it; *From move 1* plays the whole line. From branch, a main line you have started skips up to three first moves that you know: ones you got right without a hint on each of the last three days they came up, in any line. A miss in a full review brings the move back.
- **New lines are walked through first.** The first time a line comes up, each of your moves is shown with an arrow: play it, press `Space` to have it played with the opponent's reply, or step backward and forward with `←` / `→` / `Home` / `End` (or scroll over the board). **Restart** replays the walkthrough from the start. Nothing is graded until you click **Drill it** (or press `Space` at the end), which starts the graded run from memory. You can turn this off in Settings.
- **Traps:** moves on your turn annotated `?`, `??` or `?!` are treated as traps. If you play one, you see your note and the refutation.
- **Edits keep progress.** If you extend, trim or reorder lines, their progress moves to the new version. Each carry-over is logged to `data/repertoire_migrations.jsonl`.

### Editing exercise books and repertoires
- **The editor** has the book's exercises or chapters on the left, coloured by how well you remember them, next to the board, the engine, the moves with their notes, and the Explorer. **Edit in the book** in the right-click menu of a card on the Drills or Openings page opens it there. Moves, notes and marks are changed as on the Games page, and saved at once.
- **+ Exercise** sets up a position: place the pieces or paste a FEN, choose who is to move and **the number of the first move**, then play the solution. For an exercise from a game, use the start position, play the game's moves and choose **Start exercise here** where it begins; one game can have several. The note at the start is the question you see before solving.
- **+ Chapter** adds a chapter to a repertoire. Every line you play in it is one to drill; the end of each shows how long you'll remember it.
- **What you learned stays.** An exercise has a permanent id in the PGN file (`TrainerId`, or `[%id]` next to the mark of its start), so its history stays whatever you change. A line you make longer or shorter keeps its history. If a line you had started goes, the app says so, and undo brings it back with its history.
- The ⋯ menu moves an exercise or chapter up or down in the book, or deletes it.

### Games (Games page)
- **Your master games and your own games (Online and OTB)** in one place, with everything on screen: the board, the engine, the list of games, the moves with their notes, and the Explorer. Drag the lines between the panes to resize them; double-click one to put it back. The lines on Drills, Openings, Guess the Move, Explorer, Stats and in the book editor work the same way, and focus mode has a board width of its own. The sizes are kept for the next start, on each PC separately.
- **The list sorts and filters by any field.** Click a column's name to sort (a third click goes back to the book's order) and type under it to filter: `1800+` or `1500-1800` for numbers, `2026-08`, `2010-2019` or `<1950` for dates, any part of a text. **Columns** chooses the fields to show, from every field your PGN files have. While you haven't chosen any, a narrow list leaves out Event, then ECO and the ratings. The search box looks through all of them. `↑` and `↓` in the list go through the games.
- **+ Game** adds a game to enter move by move. **Details** shows everything the PGN says about a game: change it, add fields or remove them, or delete the game.
- **Edit the moves:** play a move on the board to add it. Where the game has another move, it becomes a side line; **Make main move** and **Move up** change the order, and **Delete from…** removes a move and what follows. Under the moves are the note and the marks (`!`, `?!`, `±` and so on) of the move on the board. Everything is saved at once in the book's PGN file, `Ctrl` `Z` and `Ctrl` `Y` undo and redo, and the book's **History** in the Library has the version from before the day's first change.
- **Editing keeps your history.** A game keeps its guessing history and cards when you edit it: the app writes a `TrainerId` tag in its PGN. A Game mistakes card is hidden while its move isn't in the game.
- **Analyze game** has Stockfish go through the main line: an evaluation next to each move, a graph, and each side's blunders, mistakes and inaccuracies by Lichess's thresholds (hover one for the better move). The results are kept by position, so they're there next time and only new moves need analyzing after an edit. Every move is searched to the depth in `Settings → Stockfish`; once they all have that, the button offers four more. A move the live engine looked at more deeply keeps the deeper result.
- **Engine** (`L`) thinks about the position on the board, as on the Explorer page. Its best line is kept too. Click a move in a line to add the line to the game.
- **The Explorer pane** follows the board: the reference database's moves as a table or a tree, with your repertoire and your own results. It shares its filters with the Explorer page. Click a move to play it; **Open page** goes to the Explorer page and back.

### Guess the Move
- **Annotated master games** come from the library's Master games. Your own games (My games) can be played through as well: choose them under **Collection**.
- **Find a game.** Above the list, **Collection**, **Era** (the decades the games come from) and **Status** (not played yet, played, or **Worth another go**: played with a best score under 75%) narrow it down. **Order** sorts it: collection order, oldest or newest first, shortest first, most annotated (comments plus side lines), lowest best score, least recently played (never played first), or random (shuffled once, then it holds still). The search box works on top of these and matches players, event, site, year, ECO code, annotator and result, so "Kasparov 1-0" finds his games that White won. `Space` after a game opens the next one in the list. The choices are kept between sessions.
- **Pick a side and a starting move.** The winner's side is chosen by default (White for a draw), from move 1. Moves before the start are played for you.
- **Or start where your repertoire ends.** **Where my repertoire ends** skips the moves your opening repertoire for that side already covers: guessing starts at the first position where the game's move isn't one of your repertoire moves (or the opponent has left your preparation). The choice is remembered for later games until you switch it off; typing a move number overrides it for that game only. It's greyed out without a repertoire for that side, or when the game never leaves it.
- **Guess each move.** A match gets a ✓ and the annotator's comment, then the opponent replies when you press `Space`. Replies on this page are manual by default so you have time to read the note; the **Auto / Manual** button (or Settings) switches them for Games only. A miss gets one more try; after that, or when you press `S`, the game move is played with an arrow on it and the game carries on.
- **Stockfish checks the other moves.** When your move isn't the game move, the engine compares the two (to depth 16 by default, about a second). A move **as good as the game move** gets full credit and a **decent alternative** half. One the engine clearly **prefers to the game move** also gets full credit (no bonus) and its own mark; it's worded as the engine's preference because the search can misjudge a master's deeper idea. In each case the game move is then played (green arrow, yours in blue) and the game carries on. Anything worse is a miss as before. The feedback gives both evaluations from White's side and the engine's own pick when it's a third move. Moves are compared by how much of your winning chance they give up (Lichess's win % curve): up to 4 points counts as as good, up to 10 as decent, and gaining more than 4 counts as preferred (with the default Normal strictness), so being half a pawn worse matters less in a position that's already won. Without Stockfish, only the game move counts.
- **The annotator's side lines.** If your guess is a move the annotator gave as a side line, the feedback says so. Once the move is settled (found, credited or shown), the feedback shows that line and its first comment, such as "The annotator considered 15. Bxf6 gxf6: …". It waits until then because the note might give the game move away during your retry. The move is underlined in the move list as one you tried. This doesn't change the score: the engine (or the game move) still decides that.
- **The move list fills in as you go**, with the note on the latest move in the note panel. Each move shows ✓ (first try), amber ✓ (second try), ✓ with a plus (another move the engine preferred), ≈ (another move as good, or amber for a decent alternative; hover it to see what you played) or ✗ (missed). The annotator's side lines appear once the game reaches the move they branch from. You can click back through them while the game waits; `Esc` or **Back to game** returns to the live position.
- **At the end** you get your score, the whole game with every side line, and your misses as links. The score is points per move: the game move, or one as good or better, on the first try is 1; a decent alternative or the game move on the second try is ½; an alternative found on the second try earns half its usual points. Each game's best score shows in the queue, and your scores over time on the Stats page.
- **Missed moves become exercises.** Each move you miss in a finished game (wrong on both tries and, with Stockfish, not close) becomes a card on the Drills page, in the **Game mistakes** book, chapter Master games. A card shows the position before the game move, with the opponent's last move highlighted; the game move solves it, and so does a move Stockfish rates as good as the game move or better. "Decent" moves count as a miss there. The annotator's side lines from that position give a free retry, and the answer shows the game move's note and those lines. Cards are scheduled like any other exercise and count toward your daily Game mistakes limit. Missing the same move again doesn't add a second card. Moves you'd already missed before this existed are added the first time the app starts. A game unfinished when you leave it adds nothing.
- **Guessing itself is practice:** attempts are kept in `data/guess_history.json` and never touch spaced repetition or the review log; only the missed-move cards do, once you drill them.

### The explorer (all three pages)
- **The main line reads as a score:** move numbers, then White's and Black's moves in two columns. A comment or a side line breaks in as a full-width row under its move, and the score carries on below.
- **Every side line is shown in full**, indented under the move it branches from; lines inside it are indented one step further.
- **The note panel** above the list shows the selected move's comment in full; the list itself shows only each comment's first line. Click a comment row to select its move.

### Daily queue
- **The Review order** serves items that are due first (ones you just failed, then, for openings, lines your Lichess games went wrong on, then the ones you're most likely to have forgotten), then new items up to the daily limit (**New ex / day** and **New lines / day**, set separately for each mode).
- **New opening lines** are mixed in while lines are still due: one after every five reviewed that day, within the limit. With a Lichess username set, the first ones are those your games reach most and no line you've started covers, each chapter's main line before its sidelines. The rest follow in book order.
- **When you reach the limit,** a *Daily new limit reached* panel shows how many new items are waiting. **Keep going** lifts the limit for the rest of the day in that mode.
- **When nothing is left,** you see *All done for today* with the next due time. Items that aren't due yet are never served automatically, but you can click any row in the queue to practise ahead.
- **The list itself** shows what's due, then the new items you can still start today, then the ones you've started (soonest review first), then the rest of the new ones. Set Status to **Started** to leave out everything you haven't tried yet.
- **Other orders** (book, hardest first, most played on Lichess, random; hardest first ranks by Again and Hard ratings in the last five reviews, then weakest memory, or by lapses when Status is Leeches) and the targeted filters (failed, struggling, leeches, mastered, retired) browse the list as-is, without the limit.
- **Search** the queue with the box above it (`/` or `Ctrl` `F`): every word you type has to match the book, chapter, number or line name, or the players. The list narrows as you type without changing the item on the board; `Enter` opens the first match, `Next` steps through the matches, and `Escape` clears the search.
- **Next only shows between items**: once an exercise, opening line or game is over, never while one is under way (in manual reply mode, Reply is the only button for moving on). The queue still lets you switch at any time.

### Stats page
The **Trouble cards** panel switches between two lists, and **Drill these** works through the one shown. **Hardest** lists the cards in the selected Stats tab with an Again or Hard in their last five reviews, most trouble first (an Again counts double), then weakest memory; a card leaves the list once five reviews in a row go well. **Leeches** limits practice to cards with at least two lapses, or one lapse and difficulty ≥ 8.2, ordered by most lapses, then highest difficulty and lowest memory. Both can open cards before they are due. Grid groups tiles by chapter, but Next follows the overall ranking within the selected trainer.

A 21-day review forecast, an activity heatmap with streaks (a fixed, smooth colour scale from 1 review a day up to 100, then brightening towards white at 250+, so exercises and openings compare at a glance; it shows as many of the last 13 months as fit the width, and its squares follow the zoom, or shrink so the left column fits the window without scrolling), a memory-maturity funnel (new, learning, learned, mastered), recent form (**Struggling**: missed last time, or two of the last three reviews were Again or Hard; **Steady**: the last three were all Good or Easy; **Settling**: in between or fewer than three reviews; click Struggling to drill those cards), a per-book / per-chapter breakdown, and your hardest items and leeches. You can view exercises, openings, games, or all of them, and your Lichess games have a view of their own (see below).
- **Games on the heatmap:** each finished guess-the-move game counts 1 in the All view (shown separately in a day's tooltip), so a day spent on a master game keeps your streak going without weighing much. The review pass rate and FSRS numbers still count reviews only.
- **The Games view** shows your overall score and first-try match rate, recent form (your last 10 attempts against the 10 before), games played, a heatmap of finished games, your score per attempt, your score by phase of the game, and tables of the games you've played and your latest attempts (click one to play it again). For the phases, the opening is the first 12 moves and the endgame starts once at most 20 points of pieces are left (queen 9, rook 5, bishop or knight 3).

### Your Lichess games
Add your Lichess username under **Settings → Lichess** to see which of your repertoire lines you actually meet. By default it counts your rated blitz, rapid and classical games from the last 12 months; the period, the speeds and rated-only can be changed there.
- **Fetched when the app starts,** and with the round arrow beside Settings, in the background from Lichess's public game export: no password or token, and only your public games. The first fetch takes a while for a busy account (Lichess sends about 20 games a second); after that only new games are fetched.
- **How a game is matched:** it is followed through your repertoire for the colour you had, transpositions included, until it leaves book. A game counts for a **line** when it leaves book (or the line ends) at a position only that line reaches, and for a **chapter** once it reaches a position that belongs to that chapter alone. A line that ends where another chapter goes on (a transposition) doesn't stop the game there. A game that reaches an opening, where its chapters part (the Ruy Lopez after 3.Bb5), but leaves book before any one of them counts for that opening as **Before a chapter**.
- **On the Openings page,** each chapter shows how many of your games reached it, each line's tooltip says how often it was reached, and the **Most played on Lichess** order puts the lines (and in the grid, the chapters) you meet most first.
- **On the Stats page** (the **Lichess** view): headline figures (games, score, how often you played the book move in lines you had started and in lines new to you, over the last 30 days and the 30 before, and how often you or your opponents left book), your **games by opening** (each opening family, such as Ruy Lopez or Sicilian, adds up its chapters and opens to show them; a last row counts the games that left book before reaching any chapter), with games, moves from book, score, how often you or your opponent left book, your clean recall of its lines in training and the last game, **Where you left book** (the move you played and the repertoire move, grouped; click a row to drill the line) and **Where opponents left book** (moves your repertoire doesn't cover; click a row to inspect the position on Lichess analysis). The arrow on a row opens your last such game on Lichess at that move. **Both sides / As White / As Black** narrows the whole view to your games with one colour; with both, the openings are listed under "As White" and "As Black".
- **Keep a game.** The plus on a row of **Recent games** adds that game to your Online games database, where you can annotate and analyze it. A game that is already there has a tick, which opens it. **Rapid** and **Classical** show only those games. The other games stay out of your library.
- **Blunder cards.** Blunders come from your server-analyzed Lichess games (Rapid & Classical by default, skipping positions still inside your opening repertoire), and from **Scan unanalyzed** on `Stats → Lichess` or the Library page, which scans the other games in the background with local Stockfish (saving after each game, with a **Stop scan** button). Stockfish then checks each blunder once, and only the ones with a clear lesson become cards in Drills under **Game mistakes**: one move must be clearly best (15 win-% points ahead of the next) and win material or mate within three moves (four if each is a check or a capture). A card shows either the position before your move (find the win you missed) or the one after it, from the other side (find what your move allowed). Its line stops once the win is on the board. Any move Stockfish rates as good passes too, and the finished card links to that move on Lichess. The other blunders still count in Stats. **Remove card** in the context menu removes one for good. Speeds and toggling are in **Settings → Lichess**.

### Desktop UI
- Native Windows window using Edge WebView2 via `pywebview` (or `--browser` to open it in your default browser).
- Drag-and-drop or click-to-move (moving the king onto its rook castles), a promotion chooser, right-click arrows and circles, optional sounds.
- A dark slate UI, 4 board palettes, coordinate options, and UI zoom (`Ctrl` `+`/`−`/`0`; on your other devices the zoom is kept per device).
- One copy runs at a time: launching it again brings the running window up.
- **Updates on GitHub.** If the app is a git clone, it looks at startup whether its branch on GitHub has commits you don't have here, or the other way round. A strip above the page then says what to do. It never pulls by itself, and says nothing without a connection.

### Your laptop (and other devices), over Tailscale
Your PC stays the home of everything: your library, progress and settings. Your laptop opens the same app in its browser, so there's nothing to copy or sync.
1. Install [Tailscale](https://tailscale.com/download) on the PC and on the laptop, and sign in to both with the same account.
2. On the PC, in **Settings → App & devices**, turn on **Use Firzan from your other devices** (port 8765 unless you pick another). Settings then shows the address to open on the laptop, such as `http://your-pc.tail1234.ts.net:8765/`; the tray icon's menu copies it too.
3. Turn on **Keep running in the background** so the app stays up (as a tray icon) after you close its window, and optionally **Start with Windows** to have it there after a restart. Click the tray icon to open the window; right-click it to quit.

- **Who can reach it:** only your own devices. The app listens on the PC's Tailscale address alone (not on your home or school network, nor the internet), Tailscale encrypts the traffic, and each device is looked up with Tailscale: one signed in as someone else (a machine shared with you) or a tagged device is refused.
- **Every open window keeps up:** a drill done on the laptop shows on the PC (and the other way round) when you come back to that window, or within 20 seconds while it's showing. If the item on the board was drilled elsewhere and you haven't started it here, the window goes on to the next one.
- **While it's on, the PC doesn't go to sleep** (the display still turns off). It has to be on for the laptop to reach it.
- **On the laptop,** Lichess links open in its own browser; what acts on the PC's desktop (Browse buttons, opening the library's folder, importing a reference database) is hidden, and these device settings can only be changed on the PC.

### Your data on more than one PC, through OneDrive
To use the app on another PC while the first one is off (or to have a backup), let it keep your data in a OneDrive folder as well.
1. On the PC that has your data: **Settings → App & devices → Your data on more than one PC**. Pick a folder in OneDrive and choose **Turn on**.
2. On the other PC: get the app (see [Setup & running](#setup--running)), sign in to the same OneDrive, wait until the folder is there, and turn it on with the same folder. Your books, reviews and training settings are loaded.

Then use whichever PC you like, one at a time. **Let OneDrive finish syncing before you switch.** An app left running at home takes in what you did elsewhere by itself.

- **What is shared:** books with their earlier versions, reviews and progress, guess-the-move history, training and Lichess settings, your Lichess games with their blunder checks, and engine evaluations.
- **What stays on each PC:** reference databases (import them there too, or copy `data/databases` while the app is closed), Stockfish and its settings, window layout, sound and the Tailscale settings.
- **Why it can't break as a synced database can:** the app doesn't work in the shared folder. Each PC writes one zip there, whole, and only its own; it reads the others'. It saves about 15 seconds after your last change, and when you quit.
- **If you used both PCs while they were apart:** reviews from both are combined (for a card you reviewed on both, the later one counts). If you also changed books on both, a strip at the top asks which PC's books to keep.
- **A loss isn't passed on:** if the books or reviews on one PC suddenly disappear (a disk problem, a folder deleted by hand), they are restored from the shared folder, and the app tells you.
- **Nothing is lost by loading:** before another PC's data goes in, a copy of this PC's is kept in `data/backups/before-sharing-*.zip` (the last ten).

## Setup & running
Install dependencies (a project `.venv` is supported and preferred by the launcher):
```powershell
pip install -r requirements.txt
```

Launch with **`Firzan.exe`** (right-click → *Pin to taskbar* / *Pin to Start*), by double-clicking **`Firzan.pyw`**, or from a terminal:
```powershell
python src/app.py
# or open in your default web browser:
python src/app.py --browser
```

Build or rebuild `Firzan.exe` with Windows' built-in .NET compiler (optionally adding Desktop / Start Menu shortcuts):
```powershell
.\Build Launcher.ps1
.\Build Launcher.ps1 -Desktop -StartMenu
```
If you pinned `SCID Drills.exe` before the app was renamed, pin `Firzan.exe` instead and delete the old file. **Start with Windows** moves over by itself.

The launcher looks for Python in this order: a project `.venv`/`venv`, `pythonw.exe` on `PATH`, then the newest install under `%LOCALAPPDATA%\Programs\Python`.

### Stockfish
The app finds Stockfish by itself: the newest `stockfish*` folder under Program Files, else the one in SCID's `engines` folder. To use another, give a folder or the `.exe` in **Settings → Stockfish**; its name must start with `stockfish`.

Stockfish always searches to a fixed depth, never for a fixed time, so every move of a game gets the same look. Two more takes about twice as long.
- **Move checks** (16): a move in a drill or a guess in a game that isn't the expected one. You wait for it, about a second at depth 16.
- **Game analysis and scans** (18): whole games, Lichess blunder scans and checks, in the background.
- **Live engine** (26): where the engine under the board stops, on the Explorer and Games pages.
- **Live lines:** 1, 2 or 3 (the default) principal variations for the live engine. One line reaches the same depth much faster than three.
- **Threads:** 1 (the default) up to half your computer's cores. More threads reach the same depth sooner.
- **Background workers:** Auto (up to 4 parallel 1-thread workers, capped at half your cores) for whole-game analysis and Lichess blunder scans; pauses automatically while move checks or the live engine run.
- **Strictness:** how many win-% points a move may give up and still count as as good / decent: Strict 2 / 6, Normal 4 / 10 (the default), Lenient 6 / 15. Changing it re-uses earlier searches.
- **Syzygy tablebases (optional):** folder containing `.rtbw` / `.rtbz` endgame tablebase files for instant endgame evaluations.

These apply to guess-the-move and to the missed-move cards. Stockfish stays warm for 60 seconds between checks (and closes automatically when idle or when the app exits) so consecutive checks stay snappy. Checks run one at a time and are cached, so a repeated question doesn't re-run the engine. Evaluations in drills and games read from your side: + is good for you.

### Your data
The app keeps training records in `data/training.sqlite3`. First launch imports the progress, reviews, game attempts and missed moves and checks the round trip before committing. The original JSON files are copied to `data/before-sqlite/`. The app maintains readable JSON exports in `data/`, including `training-extra.json` for daily limits and inbox choices. The SQLite database takes precedence on subsequent launches. Ten daily SQLite snapshots are kept in `data/backups/`.

**Restore or rollback.** Quit the app from the tray and save a separate copy of the entire data directory. To restore a snapshot, put a copy of the desired SQLite backup at `data/training.sqlite3` while the app is closed. To return to the older JSON build, keep the matching JSON exports or restore the archived pre-import originals and use the previous application revision. Keep the SQLite file aside when returning to this version if you want a fresh import of changes made in the old build. Never run the two versions against the same folder at once.

Other local files and exports include
- `drill_progress.json` / `repertoire_progress.json`: your scheduling progress.
- `backups/`: 10 rolling daily snapshots of each progress file.
- `review_log.jsonl`: every review.
- `repertoire_migrations.jsonl`: progress carried over to edited opening lines.
- `guess_history.json`: your guess-the-move attempts (up to 50 per game).
- `missed_moves.json`: the game moves that became **Game mistakes** cards (their progress is in `drill_progress.json`). A card whose game leaves your collections is hidden, with its history kept.
- `library/`: your books, with their earlier versions and the deleted ones.
- `sync_state.json`, `repertoire_sync_state.json`, `games_sync_state.json` and `my_games_sync_state.json`: which cards each book had when it was last read, to notice new ones.
- `pgn_cache/`, `repertoire_cache/` and `games_cache/`: left from versions before the library. No longer used.
- `evaluations.sqlite3`: what Stockfish found about the positions of your games. The app can work it out again if it's deleted.
- `lichess_games.json`: your fetched Lichess games (moves and server-analyzed blunders).
- `lichess_blunders.json`: locally Stockfish-scanned Lichess blunders, Stockfish's check of each blunder and permanently removed blunder card IDs.
- `sharing.json`: the folder you share your data through, and which changes of each PC this one has.
- `instance.json`: while the app runs, where a second launch finds it.

If a progress file is ever damaged, it's renamed to `*.corrupt-<timestamp>`, the newest valid backup is restored, and you get a warning on startup.

## Keyboard shortcuts
| Key | Action |
|---|---|
| `H` | Hint (highlights the piece to move) |
| `R` | Restart the current item |
| `1`, `2`, `3`, `4` | After a graded drill, set Again, Hard, Good or Easy (after a miss or an assisted solve, only Again or Hard) |
| `S` | Show answer (main line, sidelines and comments). Games: show the game move |
| `Space` / `Enter` | Opponent reply (manual mode) / next item. While learning a new line: play your move, then start the drill. Games: start guessing |
| `Esc` | Games: back to the game position after looking at earlier moves |
| `F` | Flip board |
| `L` | Engine on or off (Explorer, Games and the editor) |
| `Ctrl` `Z` / `Ctrl` `Y` | Games page and editor: undo and redo |
| `Delete` | Games page and editor: delete the move on the board and what follows |
| `/` or `Ctrl` `F` | Search the queue (`Enter` opens the first match, `Escape` clears). Games page: search the games. Editor: find an exercise or chapter |
| `←` / `→` / scroll | Step through the unlocked variation, or through a new opening line while learning it |
| `↑` / `↓` (or `Home` / `End`) | Start and end of the game or line |
| `Shift` `↑` / `↓` | Switch sidelines |
| Right-click / right-drag | Circles and arrows (`Shift` red, `Alt` blue, `Ctrl` amber) |
| `Ctrl` `+` / `−` / `0` | UI zoom in / out / reset |

## Running tests
```powershell
python -m unittest discover -s tests -v
```
They use sample books in temporary folders, never your `data/`.

### Browser tests
[Playwright](https://playwright.dev/) runs the real frontend in headless Chromium. It solves exercises, hits the daily new limit and clicks **Keep going**, steps through Show answer, walks through a new opening line and then drills it, guesses the moves of a master game, and opens the Stats, Library and Settings pages. Any console error fails the test. Each test starts its own server on the sample databases in `tests/e2e/fixtures` (via `tests/e2e/serve_fixture.py`), so your `data/` is never touched:
```powershell
npm install
npx playwright install chromium
npm run test:e2e
```
To watch the browser while the tests run, use `npx playwright test --headed`.

## Linting
Python uses [Ruff](https://docs.astral.sh/ruff/) (config in `pyproject.toml`); the frontend uses ESLint (needs Node.js; config in `eslint.config.mjs`):
```powershell
pip install -r requirements-dev.txt
ruff check src tests
npm install
npm run lint
```
`.github/workflows/ci.yml` has GitHub Actions run both linters, the unit tests and the browser tests on every push to `main` and on pull requests. It takes several minutes, so run them yourself before you push.

## Working on the code
[AGENTS.md](AGENTS.md) has what to know before changing the app, for people and coding agents alike: which file does what, how to try things without touching your data, and what to watch out for.

## Frontend layout
The frontend in `src/web/js/` is plain `<script>` files with no build step. `core.js` defines the `FirzanApp` class, and each feature file (`panes.js`, `queue.js`, `drill.js`, `explorer.js`, `games.js`, `stats.js`, `stats_games.js`, `stats_lichess.js`, `settings.js`, `sharing.js`, `updates.js`, `library.js`, `refdb.js`, `dbexplorer.js`, `xpengine.js`, `viewer.js`, `gamelist.js`, `bookeditor.js`, `evalgraph.js`, `insights.js`, `recall.js`, `today.js`) adds its methods to it via `mixinMethods()` in `util.js`. `board.js` is the board widget, and `main.js` starts the app. `index.html` sets the load order.

## Licence and credits
Firzan is copyright © 2026 Devon Streich and contributors. It is free software under the [GNU General Public License](LICENSE), version 3 or (at your option) any later version, and comes with no warranty.

- **Contributor:** [mckeimic](https://github.com/mckeimic).
- **[python-chess](https://github.com/niklasf/python-chess)** (GPL-3.0-or-later) handles the rules, PGN files and engine communication, and draws the pieces.
- **[pywebview](https://pywebview.flowrl.com/)** (BSD 3-Clause) shows the app's window.
- **Opening names** come from [Lichess's list](https://github.com/lichess-org/chess-openings), which is in the public domain.
- **Fonts:** [Inter](https://github.com/rsms/inter) and [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono), both under the SIL Open Font License 1.1. The licence texts are next to the fonts in `src/web/fonts/`.
