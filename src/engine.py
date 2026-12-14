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
import subprocess
import threading
import time
from collections import OrderedDict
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
# - search_seconds: single-position calls (Lichess blunder refutation lines; move checks use the
#   search_seconds of their own preset, engine_check_think, so a thorough scan setting doesn't
#   make every off-book move in a drill wait)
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
    def search_seconds(self):
        return THINK_TIMES[self.think][0]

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

    def pv(self, engine_path, fen, options=None, search_seconds=None, max_plies=5):
        """Return the engine's top continuation (UCI moves) from `fen`, or [] if unavailable."""
        if not engine_path:
            return []
        try:
            board = chess.Board(fen)
        except (ValueError, TypeError):
            return []
        if board.is_game_over():
            return []
        options = options or Options()
        secs = options.search_seconds if search_seconds is None else float(search_seconds)
        limit = chess.engine.Limit(time=secs)
        with self._lock:
            self._cancel_timer_locked()
            try:
                eng = self._get_engine_locked(engine_path, options)
                info = eng.analyse(board, limit)
            except (chess.engine.EngineError, chess.engine.EngineTerminatedError, OSError, TimeoutError):
                self._close_locked()
                return []
            self._arm_idle_locked()
        return [m.uci() for m in (info.get("pv") or ())[:max_plies]]


# ------------------------------------------------------------------ whole-game analysis
ANALYSIS_IDLE_STOP = 15.0                         # seconds without a progress request before an analysis gives up
ANALYSIS_MAX_SECONDS = THINK_TIMES["thorough"][3] # per-ply ceiling across presets for whole-game eval graphs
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


class GameAnalyzer:
    """Evaluates every main-line position of a game in the background, for the graph shown after
    guess the move.

    One analysis runs at a time, in one engine process that is closed when it finishes, fails or
    is stopped. Asking about another game stops the running one, and so does stop() or the page
    no longer asking for progress (`idle_stop` seconds: the tab was closed). A stopped analysis
    keeps what it found, and carries on from there if it's asked for again. Finished ones are
    saved, so a game is analysed once.
    """

    def __init__(self, store_path=None, open_engine=_open_engine, idle_stop=ANALYSIS_IDLE_STOP):
        self._open = open_engine
        self._idle_stop = idle_stop
        self._store_path = store_path
        self._lock = threading.Lock()
        self._job = None
        self._partial = {}    # game_id -> evaluations of an analysis that was stopped part way
        self._store = None    # game_id -> {"evals": [...]}, read from store_path when first needed

    def _saved(self):
        if self._store is None:
            self._store = {}
            if self._store_path:
                try:
                    with open(self._store_path, encoding="utf-8") as f:
                        raw = json.load(f)
                    if isinstance(raw, dict):
                        self._store = {k: v for k, v in raw.items()
                                       if isinstance(v, dict) and isinstance(v.get("evals"), list)}
                except (OSError, ValueError):
                    pass
        return self._store

    def request(self, game_id, fens, engine_path, options=None):
        """Progress of `game_id`'s analysis, starting (or resuming) it if it isn't running:
        {"available", "done", "total", "evals" (by ply, from White's side), "error"?}."""
        options = options or Options()
        total = len(fens)
        with self._lock:
            saved = self._saved().get(game_id)
            if saved and len(saved["evals"]) == total:
                return {"available": True, "done": True, "total": total, "evals": saved["evals"]}
            job = self._job
            same = bool(job and job["game_id"] == game_id and job["total"] == total)
            # Still running, or failed (asking again doesn't retry a broken engine)
            if same and (job["error"] or not job["stop"].is_set()):
                job["last_request"] = time.monotonic()
                return self._progress(job)
            if not engine_path:
                return {"available": False, "done": False, "total": total, "evals": [],
                        "error": "No engine found"}
            if job:
                job["stop"].set()
            known = job["evals"] if same else self._partial.pop(game_id, [])
            job = {
                "game_id": game_id, "total": total, "evals": list(known[:total]), "error": None,
                "done": False, "stop": threading.Event(), "last_request": time.monotonic(),
            }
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
        out = {"available": True, "done": job["done"], "total": job["total"], "evals": list(job["evals"])}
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
            limit = chess.engine.Limit(time=options.analysis_seconds)
            for fen in fens[len(job["evals"]):]:
                if job["stop"].is_set() or time.monotonic() - job["last_request"] > self._idle_stop:
                    return
                board = chess.Board(fen)
                info = None if board.is_game_over() else eng.analyse(board, limit)
                ev = position_eval(board, info)
                with self._lock:
                    job["evals"].append(ev)
            with self._lock:
                job["done"] = True
                self._saved()[job["game_id"]] = {"evals": job["evals"]}
                if self._store_path:
                    common.atomic_write_json(self._store_path, self._store)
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
            with self._lock:
                job["stop"].set()
                # Only the latest stopped analysis is kept, to resume
                if not job["done"] and not job["error"] and job["evals"]:
                    self._partial = {job["game_id"]: job["evals"]}
