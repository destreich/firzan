"""Stockfish grading for guess the move (python-chess's UCI driver).

`Grader` keeps one warm engine process across consecutive guesses and closes it automatically
after `GRADER_IDLE_TIMEOUT` seconds of inactivity (or immediately when `close()` is called on
app shutdown), avoiding repeated NNUE startup overhead without leaving an engine running.
Grades run one at a time and are cached, so a repeated question never runs another search.

A guess that isn't the game move is graded by how much of the mover's winning chance it gives up
next to the game move (the win % curve Lichess uses), so being "0.5 worse" counts for less in a
position that is already won than in a level one. A guess that does clearly better than the game
move is "better": the engine prefers it (a short search can still misjudge a deep idea).
"""
import json
import math
import os
import re
import sqlite3
import subprocess
import threading
import time
from collections import OrderedDict
from contextlib import closing
from dataclasses import dataclass

import chess
import chess.engine

import common

OPEN_TIMEOUT = 10.0        # seconds for the engine to start and answer the UCI handshake
GRADER_IDLE_TIMEOUT = 60.0  # seconds of inactivity before closing the warm grader engine
EQUAL_LOSS = 4.0           # win-% points given up: up to this is "as good as the game move" (and
                           # a guess that gains more than this is "better")
DECENT_LOSS = 10.0         # up to this is "a decent alternative"; more is a miss
MATE_CP = 100_000
CACHE_SIZE = 512

# Settings (Settings > Engine & Lichess > Stockfish).
# Per preset: (search_seconds, hash_mb, scan_seconds, analysis_seconds)
# - search_seconds: checking a move in a drill or a guess (always the preset engine_check_think, so
#   a thorough scan setting doesn't make every off-book move in a drill wait)
# - scan_seconds: per-ply time during local Lichess blunder game scans
# - analysis_seconds: per-ply time for whole-game eval graphs
THINK_TIMES = {
    "quick":    (0.2,  16,  0.10, 0.15),
    "normal":   (0.35, 16,  0.15, 0.25),
    "deep":     (1.0,  64,  0.30, 0.40),
    "thorough": (2.5,  128, 0.50, 0.65),
}
# Strictness: the win-% points a move may give up and still count as "as good" / "decent"
STRICTNESS = {
    "strict": (2.0, 6.0),
    "normal": (EQUAL_LOSS, DECENT_LOSS),
    "lenient": (6.0, 15.0),
}
# Up to half the machine's cores, so the rest of the app (and the computer) stays responsive
MAX_THREADS = max(1, (os.cpu_count() or 2) // 2)
THREAD_CHOICES = sorted({n for n in (1, 2, 4, 8, MAX_THREADS) if n <= MAX_THREADS})


@dataclass(frozen=True)
class Options:
    """How hard Stockfish looks at a guess, and how close a move must be to count."""
    think: str = "normal"
    threads: int = 1
    strictness: str = "normal"
    check_think: str = "normal"

    @classmethod
    def from_settings(cls, cfg):
        think = cfg.get("engine_think")
        check = cfg.get("engine_check_think")
        strictness = cfg.get("engine_strictness")
        try:
            threads = int(cfg.get("engine_threads", 1))
        except (TypeError, ValueError):
            threads = 1
        return cls(
            think=think if think in THINK_TIMES else "normal",
            threads=max(1, min(MAX_THREADS, threads)),
            strictness=strictness if strictness in STRICTNESS else "normal",
            check_think=check if check in THINK_TIMES else "normal",
        )

    @property
    def check_seconds(self):
        """Per search when checking a move in a drill or a guess in a game."""
        return THINK_TIMES[self.check_think][0]

    @property
    def hash_mb(self):
        return THINK_TIMES[self.think][1]

    @property
    def scan_seconds(self):
        return THINK_TIMES[self.think][2]

    @property
    def analysis_seconds(self):
        return THINK_TIMES[self.think][3]

    @property
    def limits(self):
        return STRICTNESS[self.strictness]

# A tampered setting must not be able to start an arbitrary program: only files named like
# Stockfish are run
ENGINE_NAME_RE = re.compile(r"^stockfish[\w.\-]*(\.exe)?$", re.IGNORECASE)


def _engine_files(folder):
    try:
        names = sorted(os.listdir(folder), reverse=True)
    except OSError:
        return []
    return [os.path.join(folder, n) for n in names
            if ENGINE_NAME_RE.match(n) and os.path.isfile(os.path.join(folder, n))]


def find_engine(path):
    """The Stockfish executable at `path` (a file or a folder holding one), or None."""
    if not path:
        return None
    path = os.path.expanduser(str(path).strip())
    if os.path.isfile(path):
        return path if ENGINE_NAME_RE.match(os.path.basename(path)) else None
    if os.path.isdir(path):
        for folder in (path, os.path.join(path, "engines")):
            found = _engine_files(folder)
            if found:
                return found[0]
    return None


def _version_key(name):
    return [int(p) if p.isdigit() else p for p in re.split(r"(\d+)", name.lower())]


def detect_engine():
    """Best-guess Stockfish: the newest 'stockfish*' folder under Program Files, else the one
    bundled with SCID ('SCID*\\engines'). None if there is neither."""
    roots = []
    for var in ("ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"):
        root = os.environ.get(var)
        if root and root not in roots:
            roots.append(root)
    candidates = []
    for prefix in ("stockfish", "scid"):
        for root in roots:
            try:
                names = os.listdir(root)
            except OSError:
                continue
            for name in names:
                if name.lower().startswith(prefix):
                    candidates.append((prefix, name, os.path.join(root, name)))
        for _, _, folder in sorted((c for c in candidates if c[0] == prefix),
                                   key=lambda c: _version_key(c[1]), reverse=True):
            found = find_engine(folder)
            if found:
                return found
    return None


DETECTED_ENGINE = detect_engine()


def resolve_engine(setting):
    """The engine to use: the configured one, or the detected one when the setting is empty."""
    if setting and str(setting).strip():
        return find_engine(setting)
    return DETECTED_ENGINE


def win_pct(cp):
    """The mover's winning chance (0-100) for an evaluation in centipawns (Lichess's curve)."""
    cp = max(-MATE_CP, min(MATE_CP, cp))
    return 50 + 50 * (2 / (1 + math.exp(-common.WIN_PCT_K * cp)) - 1)


def classify(loss, gain=0.0, equal_loss=EQUAL_LOSS, decent_loss=DECENT_LOSS):
    """Verdict from the win % a guess gives up (loss) or gains (gain) next to the game move."""
    if gain > equal_loss:
        return "better"
    if loss <= equal_loss:
        return "equal"
    if loss <= decent_loss:
        return "decent"
    return "miss"


def _score_out(score, turn):
    """An evaluation for the page: from White's side (cp or mate) plus the mover's centipawns."""
    white = score.white()
    return {
        "cp": white.score(),
        "mate": white.mate(),
        "mover_cp": score.pov(turn).score(mate_score=MATE_CP),
        "mover_mate": score.pov(turn).mate(),
    }


def _open_engine(path):
    kwargs = {"timeout": OPEN_TIMEOUT}
    if os.name == "nt":
        # No console window from the windowed app
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return chess.engine.SimpleEngine.popen_uci(path, **kwargs)


class Grader:
    """Grades guesses against the game move; keeps one warm engine with an idle timeout."""

    def __init__(self, open_engine=_open_engine, idle_timeout=GRADER_IDLE_TIMEOUT):
        self._open = open_engine
        self._idle_timeout = float(idle_timeout) if idle_timeout is not None else 0.0
        self._lock = threading.Lock()
        self._cache = OrderedDict()
        self._eng = None
        self._eng_cfg = None   # (engine_path, threads, hash_mb)
        self._idle_timer = None

    def _close_engine(self, eng):
        if eng is None:
            return
        try:
            eng.quit()
        except (chess.engine.EngineError, chess.engine.EngineTerminatedError, OSError, TimeoutError):
            pass
        eng.close()

    def _cancel_timer_locked(self):
        if self._idle_timer is not None:
            self._idle_timer.cancel()
            self._idle_timer = None

    def _close_locked(self):
        self._cancel_timer_locked()
        eng = self._eng
        self._eng = None
        self._eng_cfg = None
        self._close_engine(eng)

    def _arm_idle_locked(self):
        self._cancel_timer_locked()
        if self._eng is None:
            return
        if self._idle_timeout <= 0:
            self._close_locked()
            return
        timer = None

        def _fire():
            self._on_idle(timer)

        timer = threading.Timer(self._idle_timeout, _fire)
        timer.daemon = True
        self._idle_timer = timer
        timer.start()

    def _on_idle(self, timer):
        with self._lock:
            if self._idle_timer is timer:
                self._close_locked()

    def close(self):
        """Close the warm engine process immediately (e.g. on app shutdown)."""
        with self._lock:
            self._close_locked()

    def _get_engine_locked(self, engine_path, options):
        cfg = (engine_path, options.threads, options.hash_mb)
        if self._eng is not None and self._eng_cfg != cfg:
            self._close_locked()
        if self._eng is None:
            eng = self._open(engine_path)
            try:
                eng.configure({"Threads": options.threads, "Hash": options.hash_mb})
            except chess.engine.EngineError:
                pass
            self._eng = eng
            self._eng_cfg = cfg
        return self._eng

    def grade(self, engine_path, fen, move_uci, game_uci, options=None):
        """Grade `move_uci` against `game_uci` in the position `fen`.

        Returns {"available": False, ...} without an engine (or when it fails), else the verdict
        ("better" | "equal" | "decent" | "miss"), the win % given up or gained, both evaluations
        and the engine's pick. `options` (Options) sets the search and the strictness; searches
        are cached by position and search settings, so a new strictness needs no new search.
        """
        options = options or Options()
        # Bad input is refused whether or not there is an engine
        try:
            board = chess.Board(fen)
            move = chess.Move.from_uci(move_uci)
            game = chess.Move.from_uci(game_uci)
        except (ValueError, TypeError) as exc:
            raise ValueError(f"Bad position or move: {exc}") from exc
        if move not in board.legal_moves or game not in board.legal_moves:
            raise ValueError("Illegal move for this position")
        if move == game:
            raise ValueError("The guess is the game move")
        if not engine_path:
            return {"available": False, "error": "No engine found"}

        key = (engine_path, board.fen(), move.uci(), game.uci(), options.check_think, options.threads)
        with self._lock:
            if key in self._cache:
                self._cache.move_to_end(key)
                result, loss, gain = self._cache[key]
            else:
                self._cancel_timer_locked()
                try:
                    result, loss, gain = self._run_locked(engine_path, board, move, game, options)
                except (chess.engine.EngineError, chess.engine.EngineTerminatedError, OSError, TimeoutError) as exc:
                    self._close_locked()
                    return {"available": False, "error": f"The engine failed: {exc}"}
                self._arm_idle_locked()
                self._cache[key] = (result, loss, gain)
                while len(self._cache) > CACHE_SIZE:
                    self._cache.popitem(last=False)
        return {**result, "verdict": classify(loss, gain, *options.limits)}

    def _run_locked(self, engine_path, board, move, game, options):
        """The two searches: (the result without its verdict, win % lost, win % gained)."""
        turn = board.turn
        limit = chess.engine.Limit(time=options.check_seconds)
        eng = self._get_engine_locked(engine_path, options)
        pair = eng.analyse(board, limit, multipv=2, root_moves=[move, game])
        best = eng.analyse(board, limit)

        scores = {info["pv"][0]: info["score"] for info in pair if info.get("pv")}
        if move not in scores or game not in scores:
            raise chess.engine.EngineError("The engine did not evaluate both moves")
        mine = _score_out(scores[move], turn)
        theirs = _score_out(scores[game], turn)
        diff = win_pct(theirs["mover_cp"]) - win_pct(mine["mover_cp"])
        loss = max(0.0, diff)
        gain = max(0.0, -diff)
        move_out = {"uci": move.uci(), "san": board.san(move), **mine}
        game_out = {"uci": game.uci(), "san": board.san(game), **theirs}
        best_move = best.get("pv", [None])[0] if best.get("pv") else None
        if mine["mover_cp"] > theirs["mover_cp"]:
            pair_best = move_out
        elif theirs["mover_cp"] > mine["mover_cp"]:
            pair_best = game_out
        else:
            pair_best = move_out if best_move == move else game_out
        best_out = None
        if best_move is not None:
            cand = {"uci": best_move.uci(), "san": board.san(best_move), **_score_out(best["score"], turn)}
            # Keep `best` consistent with the pair comparison: two timed searches can reach
            # slightly different depths and otherwise claim a lower-scored move is the engine's pick.
            if best_move not in (move, game) and cand["mover_cp"] > pair_best["mover_cp"]:
                best_out = cand
            else:
                best_out = pair_best
        result = {
            "available": True,
            "loss": round(loss, 1),
            "gain": round(gain, 1),
            "move": move_out,
            "game": game_out,
            "best": best_out,
        }
        return result, loss, gain

# ------------------------------------------------------------------ whole-game analysis
ANALYSIS_IDLE_STOP = 15.0                         # seconds without a progress request before an analysis gives up
ANALYSIS_MAX_SECONDS = THINK_TIMES["thorough"][3] # per-ply ceiling across presets for whole-game eval graphs
DEEPER = 6             # how many times as long "Analyze deeper" thinks about each position
SAVED_PV_PLIES = 10    # moves of the best line kept with an evaluation
ANALYSIS_ERRORS = (chess.engine.EngineError, chess.engine.EngineTerminatedError, OSError, TimeoutError)


def position_eval(board, info=None):
    """A position's evaluation from White's side: {"cp", "mate"}, plus "over" ("1-0", "0-1" or
    "1/2-1/2") when the game is over there. `info` is the engine's analysis, if it ran."""
    if board.is_checkmate():
        winner = not board.turn
        return {"cp": MATE_CP if winner == chess.WHITE else -MATE_CP, "mate": None,
                "over": "1-0" if winner == chess.WHITE else "0-1"}
    if board.is_stalemate() or board.is_insufficient_material():
        return {"cp": 0, "mate": None, "over": "1/2-1/2"}
    white = info["score"].white()
    return {"cp": white.score(), "mate": white.mate()}


def ended(board):
    return board.is_checkmate() or board.is_stalemate() or board.is_insufficient_material()


def eval_key(fen):
    """A position without the move counters: what its evaluation is saved under."""
    return " ".join(fen.split()[:4])


class EvalStore:
    """What the engine found about positions, kept between sessions: {"cp", "mate", "depth",
    "seconds", "pv": [{"uci", "san"}, ...]}. By position rather than by game, so changing a game loses
    nothing, and the same position in another game is already known."""

    def __init__(self, path=None):
        self._path = path
        self._memory = None if path else {}
        self._lock = threading.Lock()

    def _connect(self):
        common.ensure_parent_dir(self._path)
        db = sqlite3.connect(self._path)
        try:
            db.execute("CREATE TABLE IF NOT EXISTS evals(pos TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID")
        except sqlite3.Error:
            db.close()
            raise
        return db

    def _give_up(self, exc):
        """The file can't be used: keep what is found for this session only."""
        common.log_event(f"Saved evaluations can't be used: {exc!r}")
        self._memory = {}

    def _read(self, keys):
        if self._memory is None:
            try:
                with closing(self._connect()) as db:
                    out = {}
                    for i in range(0, len(keys), 500):
                        part = keys[i:i + 500]
                        marks = ",".join("?" * len(part))
                        for pos, body in db.execute(f"SELECT pos, body FROM evals WHERE pos IN ({marks})", part):
                            out[pos] = json.loads(body)
                    return out
            except (sqlite3.Error, OSError, ValueError) as exc:
                self._give_up(exc)
        return {k: self._memory[k] for k in keys if k in self._memory}

    def get(self, fens):
        """{position: evaluation} for those of `fens` that are known."""
        with self._lock:
            return self._read(sorted({eval_key(f) for f in fens}))

    def put(self, fen, ev):
        """Keep an evaluation, unless a deeper one is there already."""
        self.put_all([(fen, ev)])

    def put_all(self, found):
        with self._lock:
            known = self._read(sorted({eval_key(f) for f, _ in found}))
            new = {}
            for fen, ev in found:
                key = eval_key(fen)
                old = new.get(key) or known.get(key)
                if old and "pv" in old and ("pv" not in ev or old.get("depth", 0) > ev.get("depth", 0)):
                    ev = {**old, "seconds": max(old.get("seconds", 0), ev.get("seconds", 0))}
                new[key] = ev
            if self._memory is None:
                try:
                    with closing(self._connect()) as db, db:
                        db.executemany("INSERT OR REPLACE INTO evals VALUES (?,?)",
                                       ((k, json.dumps(v, separators=(",", ":"))) for k, v in new.items()))
                    return
                except (sqlite3.Error, OSError) as exc:
                    self._give_up(exc)
            self._memory.update(new)

    def adopt(self, old_path, fens_of):
        """Take over the evaluations the app used to save by game. `fens_of(game_id)`: the game's
        positions, or None if it isn't there (its evaluations then wait in the file)."""
        try:
            with open(old_path, encoding="utf-8") as f:
                old = json.load(f)
        except (OSError, ValueError):
            return
        left, found = {}, []
        for game_id, saved in old.items() if isinstance(old, dict) else ():
            fens, evals = fens_of(game_id), saved.get("evals") if isinstance(saved, dict) else None
            if fens is None:
                left[game_id] = saved
            elif isinstance(evals, list) and len(evals) == len(fens):
                found += [(f, {"cp": ev.get("cp"), "mate": ev.get("mate")})
                          for f, ev in zip(fens, evals, strict=True) if not ev.get("over")]
        if found:
            self.put_all(found)
        if left:
            common.atomic_write_json(old_path, left)
        else:
            os.remove(old_path)


def san_line(board, moves):
    """The engine's moves with their names."""
    board, out = board.copy(stack=False), []
    for move in moves:
        out.append({"uci": move.uci(), "san": board.san(move)})
        board.push(move)
    return out


class GameAnalyzer:
    """Evaluates every main-line position of a game in the background, for the graph shown after
    guess the move.

    One analysis runs at a time, in one engine process that is closed when it finishes, fails or
    is stopped. Asking about another game stops the running one, and so does stop() or the page
    no longer asking for progress (`idle_stop` seconds: the tab was closed). Every position is saved
    as it's found, so an analysis carries on from where it was, and a game is analysed once.
    """

    def __init__(self, evals=None, open_engine=_open_engine, idle_stop=ANALYSIS_IDLE_STOP):
        self._open = open_engine
        self._idle_stop = idle_stop
        self.evals = evals or EvalStore()
        self._lock = threading.Lock()
        self._job = None

    def request(self, game_id, fens, engine_path, options=None, lines=False, deep=False, start=False):
        """Progress of `game_id`'s analysis, starting (or resuming) it if it isn't running: {"available",
        "done", "total", "count", "evals" (by ply, from White's side; None where not known yet), "error"?}.

        `lines`: with the best line for each position, which older evaluations don't have. `deep`:
        think DEEPER times as long. `start`: try again after an engine that failed."""
        options = options or Options()
        seconds = options.analysis_seconds * (DEEPER if deep else 1)
        wanted = (game_id, tuple(fens), lines, seconds)
        with self._lock:
            job = self._job
            # Still running, or failed (asking again doesn't retry a broken engine)
            if job and job["wanted"] == wanted and (not job["stop"].is_set() or (job["error"] and not start)):
                job["last_request"] = time.monotonic()
                return self._progress(job)
            known = self.evals.get(fens)
            evals, todo = [], []
            for ply, fen in enumerate(fens):
                board, ev = chess.Board(fen), known.get(eval_key(fen))
                if ended(board):
                    ev = position_eval(board)
                elif not ev or (lines and "pv" not in ev) or (deep and ev.get("seconds", 0) < seconds):
                    todo.append(ply)
                evals.append(ev)
            if todo and not engine_path:
                return {"available": False, "done": False, "total": len(fens), "count": len(fens) - len(todo),
                        "evals": evals, "error": "No engine found"}
            if job:
                job["stop"].set()
            job = {
                "game_id": game_id, "wanted": wanted, "evals": evals, "todo": todo, "error": None,
                "seconds": seconds, "stop": threading.Event(), "last_request": time.monotonic(),
            }
            if not todo:
                return self._progress(job)
            job["thread"] = threading.Thread(
                target=self._run, args=(job, list(fens), engine_path, options), daemon=True,
                name=f"analysis-{game_id[:8]}",
            )
            self._job = job
            job["thread"].start()
            return self._progress(job)

    def stop(self, game_id=None, wait=0.0):
        """Stop the running analysis (only if it's `game_id`'s, when given). `wait` seconds for
        its engine to close, for shutting down."""
        with self._lock:
            job = self._job
            if not job or not job["thread"].is_alive() or (game_id is not None and job["game_id"] != game_id):
                return False
            job["stop"].set()
        if wait:
            job["thread"].join(wait)
        return True

    def running(self):
        with self._lock:
            return bool(self._job and self._job["thread"].is_alive())

    def _progress(self, job):
        total = len(job["evals"])
        out = {"available": True, "done": not job["todo"], "total": total, "count": total - len(job["todo"]),
               "evals": list(job["evals"])}
        if job["error"]:
            out.update(available=False, error=job["error"])
        return out

    def _run(self, job, fens, engine_path, options):
        eng = None
        try:
            eng = self._open(engine_path)
            try:
                eng.configure({"Threads": options.threads, "Hash": options.hash_mb})
            except chess.engine.EngineError:
                pass
            limit = chess.engine.Limit(time=job["seconds"])
            for ply in list(job["todo"]):
                if job["stop"].is_set() or time.monotonic() - job["last_request"] > self._idle_stop:
                    return
                board = chess.Board(fens[ply])
                info = eng.analyse(board, limit)
                ev = {**position_eval(board, info), "depth": info.get("depth", 0), "seconds": job["seconds"],
                      "pv": san_line(board, info.get("pv", [])[:SAVED_PV_PLIES])}
                self.evals.put(fens[ply], ev)
                with self._lock:
                    job["evals"][ply] = ev
                    job["todo"].remove(ply)
        except (*ANALYSIS_ERRORS, ValueError) as exc:
            with self._lock:
                job["error"] = f"The engine failed: {exc}"
        finally:
            if eng is not None:
                try:
                    eng.quit()
                except ANALYSIS_ERRORS:
                    pass
                eng.close()
            job["stop"].set()


# ------------------------------------------------------------------ live analysis (Explorer page)
LIVE_SECONDS = 60.0      # how long one position is thought about
LIVE_IDLE_STOP = 10.0    # seconds without the page asking before the engine closes
LIVE_LINES = 3
LIVE_PV_PLIES = 12       # moves of each line sent to the page
LIVE_HASH_MB = 64
LIVE_SAVED_DEPTH = 12    # a shallower look isn't worth keeping between sessions
LIVE_KEPT = 200          # positions whose result is remembered
LIVE_TICK = 0.1          # how often the running search is looked at


class LiveEngine:
    """The Explorer's engine: thinks about the position on the board until it's told to stop.

    The page says which position it wants and then keeps asking how far it got. There is one engine
    process at most, whoever asks: the newest window or device to choose a position has it, and the
    others are told so. The process closes when the page stops it, when nobody has asked for
    `idle_stop` seconds (a closed laptop), and when a position has had its `seconds`; results stay,
    so coming back to a position shows what was found.
    """

    def __init__(self, open_engine=_open_engine, seconds=LIVE_SECONDS, idle_stop=LIVE_IDLE_STOP, evals=None):
        self._open = open_engine
        self._seconds = seconds
        self._idle_stop = idle_stop
        self._evals = evals             # where the best line found is kept for the Games page
        self._cond = threading.Condition()
        self._thread = None
        self._want = None               # {"client", "fen", "path", "options"}; None: nothing to think about
        self._asked = 0.0
        self._found = OrderedDict()     # (path, fen) -> {"depth", "lines", "done"}
        self._names = {}                # path -> what the engine calls itself
        self._error = None              # (path, message) of an engine that failed

    def request(self, client, fen, path, options=None, start=False):
        """How far the engine got with `fen`. `start` (a position was chosen, or the engine turned
        on) starts the engine, or takes it over. Without it nothing starts, so a question that
        arrives late, after the page has gone, can't bring the engine back."""
        try:
            board = chess.Board(fen)
        except (ValueError, TypeError) as exc:
            raise ValueError(f"Bad position: {exc}") from exc
        if not board.is_valid():
            raise ValueError("Bad position")
        if not path:
            return {"available": False, "error": "Stockfish wasn't found"}
        fen, options = board.fen(), options or Options()
        name = self._names.get(path, "Stockfish")
        if ended(board):
            self.stop(client)
            return {"available": True, "name": name, "done": True, "depth": 0, "lines": [], **position_eval(board)}
        with self._cond:
            want = self._want
            if want and want["client"] != client and not start:
                return {"available": True, "name": name, "elsewhere": True}
            if start:
                self._error = None
            if self._error and self._error[0] == path:
                return {"available": False, "error": self._error[1]}
            self._asked = time.monotonic()
            found = self._found.get((path, fen))
            if found:
                self._found.move_to_end((path, fen))
            if found and found["done"]:
                self._want = None
            elif not start and (not want or want["fen"] != fen):
                return {"available": True, "name": name, "stopped": True}
            elif not want or (want["fen"], want["path"], want["options"]) != (fen, path, options):
                self._want = {"client": client, "fen": fen, "path": path, "options": options}
                if not self._thread:
                    self._thread = threading.Thread(target=self._run, daemon=True, name="live-engine")
                    self._thread.start()
            elif want["client"] != client:
                want["client"] = client
            self._cond.notify_all()
            return {"available": True, "name": name, "done": bool(found and found["done"]),
                    "depth": found["depth"] if found else 0, "lines": found["lines"] if found else []}

    def stop(self, client=None, wait=0.0):
        """Close the engine (only if it's `client`'s, when given); `wait` seconds for it to be gone."""
        with self._cond:
            if client is not None and self._want and self._want["client"] != client:
                return False
            self._want = None
            self._cond.notify_all()
            thread = self._thread
        if wait and thread:
            thread.join(wait)
        return True

    def running(self):
        with self._cond:
            return self._thread is not None

    def _run(self):
        """The engine's thread: one process at a time, from the first position until nothing is wanted."""
        eng = opened = want = None
        try:
            while True:
                with self._cond:
                    want = self._current()
                    if not want and eng is None:
                        # Decided under the lock, so a request from now on starts a new thread
                        self._thread = None
                        return
                cfg = want and (want["path"], want["options"].threads)
                if eng is not None and opened != cfg:
                    # Gone before the thread is, so there are never two
                    old, eng = eng, None
                    self._shut(old)
                    continue
                if eng is None:
                    eng, opened = self._open(want["path"]), cfg
                    self._names[want["path"]] = eng.id.get("name", "Stockfish")
                    try:
                        eng.configure({"Threads": want["options"].threads, "Hash": LIVE_HASH_MB})
                    except chess.engine.EngineError:
                        pass
                self._think(eng, want)
        except Exception as exc:
            if eng is not None:
                self._shut(eng)
            with self._cond:
                if want:
                    self._error = (want["path"], f"Stockfish stopped working ({str(exc) or type(exc).__name__})")
                self._want = self._thread = None

    def _current(self):
        """What to think about, or None once the page has stopped asking (the lock is held)."""
        if self._want and time.monotonic() - self._asked > self._idle_stop:
            self._want = None
        return self._want

    @staticmethod
    def _shut(eng):
        try:
            eng.quit()
        except ANALYSIS_ERRORS:
            pass
        eng.close()

    def _think(self, eng, want):
        board, key = chess.Board(want["fen"]), (want["path"], want["fen"])
        began = time.monotonic()
        until = began + self._seconds
        with eng.analysis(board, multipv=LIVE_LINES) as analysis:
            while True:
                with self._cond:
                    if self._current() is want:
                        self._cond.wait(LIVE_TICK)
                    mine = self._current() is want
                ended = False
                while not analysis.would_block():     # read what it says, so none of it piles up
                    if analysis.next() is None:       # raises if the engine died
                        ended = True                  # it stopped by itself: nothing left to find
                        break
                done = ended or time.monotonic() > until
                self._keep(key, board, analysis.multipv, done)
                if done or not mine:
                    with self._cond:
                        if done and self._want is want:
                            self._want = None
                        found = self._found.get(key)
                    if self._evals and found and found["lines"] and found["depth"] >= LIVE_SAVED_DEPTH:
                        self._evals.put(want["fen"], {**found["lines"][0], "depth": found["depth"],
                                                      "seconds": round(time.monotonic() - began, 2)})
                    return

    def _keep(self, key, board, infos, done):
        infos = [i for i in infos if i.get("pv") and i.get("score")]
        depth = infos[0].get("depth", 0) if infos else 0
        with self._cond:
            old = self._found.get(key)
            if not old or (depth >= old["depth"] and infos):
                old = {"depth": depth, "lines": [self._line(board, i) for i in infos], "done": False}
            old["done"] = done
            self._found[key] = old
            self._found.move_to_end(key)
            while len(self._found) > LIVE_KEPT:
                self._found.popitem(last=False)

    @staticmethod
    def _line(board, info):
        white = info["score"].white()
        return {"cp": white.score(), "mate": white.mate(), "pv": san_line(board, info["pv"][:LIVE_PV_PLIES])}
