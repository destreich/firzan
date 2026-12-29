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
from collections import OrderedDict, deque
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from itertools import islice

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

# How deep Stockfish looks (Settings > Engine & Lichess > Stockfish), in half-moves. Always a depth and
# never a time, so every move of a game is judged by the same search, on a fast computer or a slow one.
CHECK_DEPTH = 16       # a move in a drill or a guess that isn't the expected one: you wait for it
GAME_DEPTH = 18        # whole games, and Lichess blunder scans and checks: in the background
LIVE_DEPTH = 26        # the engine under the board, which shows how far it is
DEPTHS = range(8, 61)  # what a setting or a request may ask for
# Strictness: the win-% points a move may give up and still count as "as good" / "decent"
STRICTNESS = {
    "strict": (2.0, 6.0),
    "normal": (EQUAL_LOSS, DECENT_LOSS),
    "lenient": (6.0, 15.0),
}
LIVE_LINES = 3
LIVE_LINE_CHOICES = (1, 2, 3)
# Up to half the machine's cores, so the rest of the app (and the computer) stays responsive
MAX_THREADS = max(1, (os.cpu_count() or 2) // 2)
DEFAULT_BATCH_WORKERS = min(4, MAX_THREADS)
THREAD_CHOICES = sorted({n for n in (1, 2, 4, 8, MAX_THREADS) if n <= MAX_THREADS})


def clean_batch_workers(value, default=DEFAULT_BATCH_WORKERS):
    """Background batch worker count (0 = auto up to min(4, MAX_THREADS), else 1..MAX_THREADS)."""
    if isinstance(value, bool):
        return default
    try:
        n = int(value)
    except (TypeError, ValueError):
        return default
    if n <= 0:
        return DEFAULT_BATCH_WORKERS
    return min(MAX_THREADS, n)


class InteractiveGate:
    """Coordinates interactive searches (Grader, LiveEngine) with background batch workers.

    Batch workers call `wait_if_busy()` between positions so they pause cleanly while an
    interactive check or live search is active, avoiding CPU contention.
    """

    def __init__(self):
        self._cond = threading.Condition()
        self._active = 0

    @contextmanager
    def busy(self):
        with self._cond:
            self._active += 1
        try:
            yield
        finally:
            with self._cond:
                self._active -= 1
                if self._active == 0:
                    self._cond.notify_all()

    def wait_if_busy(self, stopped=None, tick=0.05):
        with self._cond:
            while self._active > 0:
                if stopped and stopped():
                    raise Stopped
                self._cond.wait(tick)


def clean_depth(value, default=None):
    """A depth from a setting or the page, or `default` if it isn't one."""
    try:
        depth = int(value)
    except (TypeError, ValueError):
        return default
    return depth if depth in DEPTHS and not isinstance(value, bool) else default


def clean_live_lines(value, default=LIVE_LINES):
    """Number of principal variations for the live engine (1-3), or `default`."""
    if isinstance(value, bool):
        return default
    try:
        n = int(value)
    except (TypeError, ValueError):
        return default
    return n if n in LIVE_LINE_CHOICES else default


def hash_mb(depth, threads=1):
    """Memory for the positions the engine has seen: scales with depth and threads."""
    base = 16 if depth <= 16 else 64 if depth <= 20 else 128
    scale = min(4, max(1, int(threads)))
    return min(512, base * scale)


def configure_engine(eng, threads, memory_mb, syzygy_path=""):
    """Apply UCI performance options cleanly, tolerating engines that lack optional features."""
    try:
        eng.configure({"Threads": threads, "Hash": memory_mb})
    except chess.engine.EngineError:
        pass
    raw = str(syzygy_path or "").strip()
    if raw:
        dirs = [
            p for p in (os.path.expanduser(part.strip()) for part in raw.split(os.pathsep))
            if p and os.path.isdir(p)
        ]
        if dirs:
            try:
                eng.configure({"SyzygyPath": os.pathsep.join(dirs)})
            except chess.engine.EngineError:
                pass


@dataclass(frozen=True)
class Options:
    """How deep Stockfish looks, and how close a move must be to count."""
    depth: int = GAME_DEPTH
    check_depth: int = CHECK_DEPTH
    live_depth: int = LIVE_DEPTH
    live_lines: int = LIVE_LINES
    threads: int = 1
    batch_workers: int = 1
    strictness: str = "normal"
    syzygy_path: str = ""

    @classmethod
    def from_settings(cls, cfg):
        strictness = cfg.get("engine_strictness")
        raw_threads = cfg.get("engine_threads", 1)
        if isinstance(raw_threads, bool):
            threads = 1
        else:
            try:
                threads = int(raw_threads)
            except (TypeError, ValueError):
                threads = 1
        return cls(
            depth=clean_depth(cfg.get("engine_depth"), GAME_DEPTH),
            check_depth=clean_depth(cfg.get("engine_check_depth"), CHECK_DEPTH),
            live_depth=clean_depth(cfg.get("engine_live_depth"), LIVE_DEPTH),
            live_lines=clean_live_lines(cfg.get("engine_live_lines"), LIVE_LINES),
            threads=max(1, min(MAX_THREADS, threads)),
            batch_workers=clean_batch_workers(cfg.get("engine_batch_workers", 0)),
            strictness=strictness if strictness in STRICTNESS else "normal",
            syzygy_path=str(cfg.get("engine_syzygy_path") or "").strip(),
        )

    @property
    def limits(self):
        return STRICTNESS[self.strictness]


# A tampered setting must not be able to start an arbitrary program: only files named like
# Stockfish are run
ENGINE_NAME_RE = re.compile(r"^stockfish[\w.\-]*(\.exe)?$", re.IGNORECASE)
_SIMD_RANK = (
    ("vnni512", 7),
    ("avx512", 6),
    ("avxvnni", 5),
    ("bmi2", 4),
    ("avx2", 3),
    ("sse41", 2),
    ("popcnt", 2),
)
_SIMD_TAG_RE = re.compile(
    r"[-_.]?(?:vnni512|avx512|avxvnni|bmi2|avx2|sse41|popcnt|modern|general|universal)",
    re.IGNORECASE,
)
_probed_engines = {}   # (path, mtime_ns, size) -> bool (True if UCI handshake succeeded)


def _simd_rank(name):
    low = name.lower()
    for tag, rank in _SIMD_RANK:
        if tag in low:
            return rank
    return 1


def _base_version_key(name):
    """Version sort key with .exe and SIMD suffixes stripped so newer versions always outrank older ones."""
    stem = re.sub(r"\.exe$", "", name, flags=re.IGNORECASE)
    return _version_key(_SIMD_TAG_RE.sub("", stem))


def _probe_engine(path):
    """Return True if `path` launches and responds to UCI on this CPU (cached per file stamp)."""
    try:
        st = os.stat(path)
        stamp = (path, st.st_mtime_ns, st.st_size)
    except OSError:
        return False
    if stamp in _probed_engines:
        return _probed_engines[stamp]
    kwargs = {"input": b"uci\nquit\n", "capture_output": True, "timeout": 5, "check": False}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        done = subprocess.run([path], **kwargs)
        ok = done.returncode == 0 and b"uciok" in done.stdout
    except subprocess.TimeoutExpired:
        # Don't permanently blacklist a binary after a one-time AV scan delay
        return False
    except (OSError, subprocess.SubprocessError):
        ok = False
    _probed_engines[stamp] = ok
    return ok


def _engine_files(folder):
    try:
        names = [n for n in os.listdir(folder)
                 if ENGINE_NAME_RE.match(n) and os.path.isfile(os.path.join(folder, n))]
    except OSError:
        return []
    names.sort(key=lambda n: (_base_version_key(n), _simd_rank(n), _version_key(n)), reverse=True)
    return [os.path.join(folder, n) for n in names]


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
            if not found:
                continue
            if len(found) == 1:
                return found[0]
            # Multiple builds in one folder: pick the highest-ranked binary that runs on this CPU
            for candidate in found:
                if _probe_engine(candidate):
                    return candidate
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


def _score_out_from_eval(ev, turn):
    """Convert an EvalStore entry (White POV) into `_score_out` format for `turn`, or None."""
    if not isinstance(ev, dict):
        return None
    cp, mate = ev.get("cp"), ev.get("mate")
    sign = 1 if turn == chess.WHITE else -1
    if mate is not None:
        mover_mate = mate * sign
        mover_cp = (MATE_CP - mover_mate) if mover_mate > 0 else (-MATE_CP - mover_mate)
        return {"cp": None, "mate": mate, "mover_cp": mover_cp, "mover_mate": mover_mate}
    if cp is None:
        return None
    return {"cp": cp, "mate": None, "mover_cp": cp * sign, "mover_mate": None}


def _open_engine(path, *, low_priority=False):
    kwargs = {"timeout": OPEN_TIMEOUT}
    if os.name == "nt":
        # No console window from the windowed app; background batch workers yield CPU via BelowNormal
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        if low_priority:
            flags |= getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)
        kwargs["creationflags"] = flags
    return chess.engine.SimpleEngine.popen_uci(path, **kwargs)


SEARCH_TICK_MIN = 0.002    # fast initial wake-up so short searches don't waste 20-31ms sleeping
SEARCH_TICK = 0.01         # max sleep interval while polling `stopped()` during long searches


class Stopped(Exception):
    """The search was no longer wanted."""


def search(eng, board, depth, stopped=None, **kwargs):
    """Look at `board` to `depth`: python-chess's info for each line, best first. A depth can take long in
    a difficult position, so `stopped()` is asked all along; once it's true, the search ends with Stopped."""
    with eng.analysis(board, chess.engine.Limit(depth=depth), **kwargs) as analysis:
        if stopped is None:
            while analysis.next() is not None:
                pass
            return analysis.multipv
        tick = SEARCH_TICK_MIN
        while True:
            got_info = False
            while not analysis.would_block():
                got_info = True
                if analysis.next() is None:      # raises if the engine died
                    return analysis.multipv
            if stopped():
                raise Stopped
            if got_info:
                tick = SEARCH_TICK_MIN
            time.sleep(tick)
            tick = min(SEARCH_TICK, tick * 2)


def _open_background_engine(open_engine, path):
    """Open a background batch engine at BelowNormal priority on Windows when using `_open_engine`."""
    if open_engine is _open_engine:
        return _open_engine(path, low_priority=True)
    return open_engine(path)


def _only_legal_move(board):
    """Return the sole legal move if `board` has exactly one, else None."""
    moves = list(islice(board.legal_moves, 2))
    return moves[0] if len(moves) == 1 else None


class Grader:
    """Grades guesses against the game move; keeps one warm engine with an idle timeout."""

    def __init__(self, open_engine=_open_engine, idle_timeout=GRADER_IDLE_TIMEOUT, evals=None, interactive=None):
        self._open = open_engine
        self._idle_timeout = float(idle_timeout) if idle_timeout is not None else 0.0
        self._evals = evals
        self._interactive = interactive
        self._lock = threading.Lock()
        self._closing = threading.Event()  # set while close() waits for a search to give up
        self._cache = OrderedDict()
        self._move_cache = OrderedDict()   # (path, fen4, uci_or_best, depth, threads, syzygy) -> score / (uci, score)
        self._eng = None
        self._eng_cfg = None   # (engine_path, threads, hash_mb, syzygy_path)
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
        """Close the warm engine process immediately (e.g. on app shutdown), also during a search."""
        self._closing.set()
        with self._lock:
            self._closing.clear()
            self._close_locked()

    def _get_engine_locked(self, engine_path, options):
        memory = hash_mb(options.check_depth, options.threads)
        cfg = (engine_path, options.threads, memory, options.syzygy_path)
        if self._eng is not None and self._eng_cfg != cfg:
            self._close_locked()
        if self._eng is None:
            eng = self._open(engine_path)
            configure_engine(eng, options.threads, memory, options.syzygy_path)
            self._eng = eng
            self._eng_cfg = cfg
        return self._eng

    def _cache_move_locked(self, key, value):
        self._move_cache[key] = value
        self._move_cache.move_to_end(key)
        while len(self._move_cache) > CACHE_SIZE * 4:
            self._move_cache.popitem(last=False)

    def _get_move_cached_locked(self, key):
        if key in self._move_cache:
            self._move_cache.move_to_end(key)
            return self._move_cache[key]
        return None

    def grade(self, engine_path, fen, move_uci, game_uci, options=None, need_best=True):
        """Grade `move_uci` against `game_uci` in the position `fen`.

        Returns {"available": False, ...} without an engine (or when it fails), else the verdict
        ("better" | "equal" | "decent" | "miss"), the win % given up or gained, both evaluations
        and (when `need_best` is True) the engine's pick. `options` (Options) sets the search and
        the strictness; searches are cached by position (without move counters) and search settings,
        so retries and strictness changes avoid redundant searches.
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

        fen4 = eval_key(board.fen())
        key = (engine_path, fen4, move.uci(), game.uci(), options.check_depth, options.threads,
               options.syzygy_path, bool(need_best))
        # A cached result that already computed `best` also satisfies `need_best=False`
        full_key = (engine_path, fen4, move.uci(), game.uci(), options.check_depth, options.threads,
                    options.syzygy_path, True)
        with self._lock:
            hit = key if key in self._cache else (full_key if not need_best and full_key in self._cache else None)
            if hit is not None:
                self._cache.move_to_end(hit)
                result, loss, gain = self._cache[hit]
            else:
                self._cancel_timer_locked()
                try:
                    result, loss, gain = self._run_locked(engine_path, board, fen4, move, game, options, need_best)
                except (chess.engine.EngineError, chess.engine.EngineTerminatedError, OSError, TimeoutError) as exc:
                    self._close_locked()
                    return {"available": False, "error": f"The engine failed: {exc}"}
                except Stopped:
                    self._close_locked()
                    return {"available": False, "error": "The engine was closed"}
                self._arm_idle_locked()
                self._cache[key] = (result, loss, gain)
                while len(self._cache) > CACHE_SIZE:
                    self._cache.popitem(last=False)
        return {**result, "verdict": classify(loss, gain, *options.limits)}

    def _saved_best(self, board, fen4, depth):
        """Return (best_move, score_out) from EvalStore if deep enough, else None."""
        if self._evals is None:
            return None
        ev = self._evals.get([board.fen()]).get(fen4)
        if not ev or ev.get("depth", 0) < depth:
            return None
        pv = ev.get("pv") or ()
        if not pv:
            return None
        try:
            best_mv = chess.Move.from_uci(pv[0]["uci"])
        except (KeyError, TypeError, ValueError):
            return None
        if best_mv not in board.legal_moves:
            return None
        score = _score_out_from_eval(ev, board.turn)
        if score is None:
            return None
        return best_mv, score

    def _run_locked(self, engine_path, board, fen4, move, game, options, need_best=True):
        """Run only the searches needed for `(move, game)` and (if requested) the engine's top pick."""
        turn = board.turn
        depth, threads, syzygy = options.check_depth, options.threads, options.syzygy_path
        stopped = self._closing.is_set
        eng = None

        def engine_handle():
            nonlocal eng
            if eng is None:
                eng = self._get_engine_locked(engine_path, options)
            return eng

        def mkey(uci):
            return (engine_path, fen4, uci, depth, threads, syzygy)

        ctx = self._interactive.busy() if self._interactive is not None else nullcontext()
        with ctx:
            # Step 1: Evaluate only whichever of `[move, game]` is not yet cached at this depth
            mine = self._get_move_cached_locked(mkey(move.uci()))
            theirs = self._get_move_cached_locked(mkey(game.uci()))
            missing = [m for m, sc in ((move, mine), (game, theirs)) if sc is None]
            if missing:
                kw = {"root_moves": missing}
                if len(missing) > 1:
                    kw["multipv"] = len(missing)
                infos = search(engine_handle(), board, depth, stopped, **kw)
                scores = {info["pv"][0]: info["score"] for info in infos if info.get("pv")}
                for m in missing:
                    if m not in scores:
                        raise chess.engine.EngineError("The engine did not evaluate both moves")
                    sc = _score_out(scores[m], turn)
                    self._cache_move_locked(mkey(m.uci()), sc)
                    if m == move:
                        mine = sc
                    else:
                        theirs = sc

            # Step 2: If `best` is needed, resolve via per-move cache -> EvalStore -> unrestricted search.
            # Running after Step 1 lets the unrestricted search benefit from the TT populated above,
            # and keeps `move` vs `game` scores apples-to-apples from restricted searches.
            best_move, best_score = None, None
            if need_best:
                best_key = (engine_path, fen4, "__best__", depth, threads, syzygy)
                cached_best = self._get_move_cached_locked(best_key)
                if cached_best is not None:
                    best_move, best_score = cached_best
                else:
                    saved = self._saved_best(board, fen4, depth)
                    if saved is not None:
                        best_move, best_score = saved
                        self._cache_move_locked(best_key, (best_move, best_score))
                    else:
                        best_info = search(engine_handle(), board, depth, stopped)[0]
                        best_move = best_info.get("pv", [None])[0] if best_info.get("pv") else None
                        if best_move is not None:
                            best_score = _score_out(best_info["score"], turn)
                            self._cache_move_locked(best_key, (best_move, best_score))
                            if self._evals is not None and not ended(board):
                                self._evals.put(board.fen(), {
                                    **position_eval(board, best_info), "depth": depth,
                                    "pv": san_line(board, best_info.get("pv", [])[:SAVED_PV_PLIES]),
                                })

        diff = win_pct(theirs["mover_cp"]) - win_pct(mine["mover_cp"])
        loss = max(0.0, diff)
        gain = max(0.0, -diff)
        move_out = {"uci": move.uci(), "san": board.san(move), **mine}
        game_out = {"uci": game.uci(), "san": board.san(game), **theirs}
        if mine["mover_cp"] > theirs["mover_cp"]:
            pair_best = move_out
        elif theirs["mover_cp"] > mine["mover_cp"]:
            pair_best = game_out
        else:
            pair_best = move_out if best_move == move else game_out
        best_out = None
        if need_best and best_move is not None and best_score is not None:
            cand = {"uci": best_move.uci(), "san": board.san(best_move), **best_score}
            # Keep `best` consistent with the pair comparison: searches at different depths
            # (e.g. a deeper EvalStore hit) or aspiration windows can otherwise claim a
            # lower-scored move is the engine's pick.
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
    "pv": [{"uci", "san"}, ...]}. By position rather than by game, so changing a game loses
    nothing, and the same position in another game is already known."""

    def __init__(self, path=None):
        self._path = path
        self._memory = None if path else {}
        self._db = None
        self._lock = threading.Lock()

    def _connect_locked(self):
        if self._db is not None:
            return self._db
        common.ensure_parent_dir(self._path)
        db = sqlite3.connect(self._path, timeout=10.0, check_same_thread=False)
        try:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA synchronous=NORMAL")
            db.execute("CREATE TABLE IF NOT EXISTS evals(pos TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID")
        except sqlite3.Error:
            db.close()
            raise
        self._db = db
        return db

    def close(self):
        with self._lock:
            db, self._db = self._db, None
            if db is not None:
                try:
                    db.close()
                except sqlite3.Error:
                    pass

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass

    def _give_up(self, exc):
        """The file can't be used: keep what is found for this session only."""
        db, self._db = self._db, None
        if db is not None:
            try:
                db.close()
            except sqlite3.Error:
                pass
        common.log_event(f"Saved evaluations can't be used: {exc!r}", os.path.dirname(self._path))
        self._memory = {}

    def _read(self, keys):
        """Results from when searches were timed ("seconds") count as depth 0: each went as deep as it got,
        so the next analysis replaces them."""
        if not keys:
            return {}
        if self._memory is None:
            try:
                db = self._connect_locked()
                out = {}
                for i in range(0, len(keys), 500):
                    part = keys[i:i + 500]
                    marks = ",".join("?" * len(part))
                    for pos, body in db.execute(f"SELECT pos, body FROM evals WHERE pos IN ({marks})", part):
                        ev = json.loads(body)
                        if ev.pop("seconds", None) is not None:
                            ev["depth"] = 0
                        out[pos] = ev
                return out
            except (sqlite3.Error, OSError, ValueError) as exc:
                self._give_up(exc)
        return {k: self._memory[k] for k in keys if k in self._memory}

    def get(self, fens):
        """{position: evaluation} for those of `fens` that are known."""
        with self._lock:
            return self._read(sorted({eval_key(f) for f in fens}))

    def all(self):
        """{position: evaluation} of everything that is known."""
        with self._lock:
            if self._memory is None:
                try:
                    db = self._connect_locked()
                    return {pos: json.loads(body) for pos, body in db.execute("SELECT pos, body FROM evals")}
                except (sqlite3.Error, OSError, ValueError) as exc:
                    self._give_up(exc)
            return dict(self._memory)

    def put(self, fen, ev):
        """Keep an evaluation, unless a deeper one is there already."""
        self.put_all([(fen, ev)])

    def put_all(self, found):
        if not found:
            return
        with self._lock:
            known = self._read(sorted({eval_key(f) for f, _ in found}))
            new = {}
            for fen, ev in found:
                key = eval_key(fen)
                old = new.get(key) or known.get(key)
                if old and "pv" in old and ("pv" not in ev or old.get("depth", 0) > ev.get("depth", 0)):
                    ev = old
                new[key] = ev
            if self._memory is None:
                try:
                    db = self._connect_locked()
                    with db:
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

    One analysis runs at a time, across up to `options.batch_workers` 1-thread engine processes
    (closed when the job finishes, fails or is stopped). Asking about another game stops the
    running one, and so does stop() or the page no longer asking for progress (`idle_stop` seconds:
    the tab was closed). Every position is saved as it's found, so an analysis carries on from
    where it was, and a game is analysed once.
    """

    def __init__(self, evals=None, open_engine=_open_engine, idle_stop=ANALYSIS_IDLE_STOP, interactive=None):
        self._open = open_engine
        self._idle_stop = idle_stop
        self._interactive = interactive
        self.evals = evals or EvalStore()
        self._lock = threading.Lock()
        self._job = None
        self._threads = set()

    def request(self, game_id, fens, engine_path, options=None, lines=False, depth=None, start=False):
        """Progress of `game_id`'s analysis, starting (or resuming) it if it isn't running: {"available",
        "done", "total", "count", "evals" (by ply, from White's side; None where not known yet), "error"?}.

        `lines`: with the best line for each position, which older evaluations don't have. `depth`:
        how deep to look, instead of what `options` says; a position that was looked at less deeply
        before is looked at again. `start`: try again after an engine that failed."""
        options = options or Options()
        depth = depth or options.depth
        wanted = (game_id, tuple(fens), lines, depth)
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
                elif not ev or (lines and "pv" not in ev) or ev.get("depth", 0) < depth:
                    todo.append(ply)
                evals.append(ev)
            if todo and not engine_path:
                return {"available": False, "done": False, "total": len(fens), "count": len(fens) - len(todo),
                        "evals": evals, "error": "No engine found"}
            if job:
                job["stop"].set()
            job = {
                "game_id": game_id, "wanted": wanted, "evals": evals, "todo": todo, "error": None,
                "depth": depth, "stop": threading.Event(), "last_request": time.monotonic(),
            }
            if not todo:
                return self._progress(job)
            job["thread"] = threading.Thread(
                target=self._run, args=(job, list(fens), engine_path, options), daemon=True,
                name=f"analysis-{game_id[:8]}",
            )
            self._threads = {t for t in self._threads if t.is_alive()}
            self._job = job
            self._threads.add(job["thread"])
            job["thread"].start()
            return self._progress(job)

    def stop(self, game_id=None, wait=0.0):
        """Stop the running analysis (only if it's `game_id`'s, when given). `wait` seconds for
        its engine to close, for shutting down."""
        with self._lock:
            job = self._job
            active = bool(job and job["thread"].is_alive() and (game_id is None or job["game_id"] == game_id))
            if active:
                job["stop"].set()
            to_join = (
                [t for t in self._threads if t.is_alive()] if game_id is None
                else ([job["thread"]] if active else [])
            )
        if wait and to_join:
            deadline = time.monotonic() + wait
            for t in to_join:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                t.join(remaining)
        return active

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

    def _propagate_forced(self, job, fens, ply, depth):
        """If `ply` has a single legal move whose child eval at `ply + 1` is already known at
        `>= depth` (non-mate, non-terminal), derive `ply`'s exact eval without calling Stockfish."""
        if ply + 1 >= len(fens):
            return None
        board = chess.Board(fens[ply])
        only_mv = _only_legal_move(board)
        if only_mv is None:
            return None
        with self._lock:
            child = job["evals"][ply + 1]
        if not child or child.get("over") or child.get("mate") is not None or child.get("cp") is None:
            return None
        if child.get("depth", 0) < depth or "pv" not in child:
            return None
        san = board.san(only_mv)
        board.push(only_mv)
        if eval_key(board.fen()) != eval_key(fens[ply + 1]):
            return None
        pv = [{"uci": only_mv.uci(), "san": san}, *child["pv"][:SAVED_PV_PLIES - 1]]
        return {"cp": child["cp"], "mate": None, "depth": child["depth"], "pv": pv}

    @staticmethod
    def _order_chunk(chunk, fens):
        """Reverse maximal consecutive forced-move runs so child evals compute before parents."""
        order = list(chunk)
        i = 0
        while i < len(order):
            j = i
            while (j + 1 < len(order) and order[j + 1] == order[j] + 1
                   and _only_legal_move(chess.Board(fens[order[j]])) is not None):
                j += 1
            if j > i:
                order[i:j + 1] = reversed(order[i:j + 1])
            i = j + 1
        return order

    def _run_worker(self, job, fens, engine_path, depth, threads, syzygy_path, queue, queue_lock, stopped):
        eng = None
        try:
            while not stopped():
                with queue_lock:
                    if not queue:
                        return
                    chunk = queue.popleft()
                for ply in self._order_chunk(chunk, fens):
                    if stopped():
                        return
                    ev = self._propagate_forced(job, fens, ply, depth)
                    if ev is None:
                        if self._interactive is not None:
                            self._interactive.wait_if_busy(stopped)
                        if eng is None:
                            eng = _open_background_engine(self._open, engine_path)
                            configure_engine(eng, threads, hash_mb(depth, threads), syzygy_path)
                        board = chess.Board(fens[ply])
                        info = search(eng, board, depth, stopped)[0]
                        ev = {**position_eval(board, info), "depth": depth,
                              "pv": san_line(board, info.get("pv", [])[:SAVED_PV_PLIES])}
                    self.evals.put(fens[ply], ev)
                    with self._lock:
                        job["evals"][ply] = ev
                        if ply in job["todo"]:
                            job["todo"].remove(ply)
        except Stopped:
            pass
        except (*ANALYSIS_ERRORS, ValueError) as exc:
            with self._lock:
                if not job["error"]:
                    job["error"] = f"The engine failed: {exc}"
            job["stop"].set()
        finally:
            if eng is not None:
                try:
                    eng.quit()
                except ANALYSIS_ERRORS:
                    pass
                eng.close()

    def _run(self, job, fens, engine_path, options):
        depth = job["depth"]
        todo = list(job["todo"])

        def stopped():
            return job["stop"].is_set() or time.monotonic() - job["last_request"] > self._idle_stop

        workers = min(max(1, options.batch_workers), len(todo))
        # Parallel 1-thread workers give near-linear speedup and deterministic depth; a single
        # worker honors options.threads so explicit thread settings still apply when workers == 1.
        worker_threads = 1 if workers > 1 else options.threads
        chunk_size = 4 if workers == 1 else min(4, max(1, len(todo) // (workers * 2)))
        queue = deque(todo[i:i + chunk_size] for i in range(0, len(todo), chunk_size))
        queue_lock = threading.Lock()
        try:
            if workers == 1:
                self._run_worker(job, fens, engine_path, depth, worker_threads, options.syzygy_path,
                                 queue, queue_lock, stopped)
            else:
                threads = [
                    threading.Thread(
                        target=self._run_worker,
                        args=(job, fens, engine_path, depth, worker_threads, options.syzygy_path,
                              queue, queue_lock, stopped),
                        daemon=True,
                        name=f"analysis-{job['game_id'][:8]}-{idx}",
                    )
                    for idx in range(workers)
                ]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join()
        finally:
            job["stop"].set()


# ------------------------------------------------------------------ live analysis (Explorer and Games)
LIVE_IDLE_STOP = 10.0    # seconds without the page asking before a running search stops
LIVE_WARM_IDLE = 30.0    # seconds to keep the idle process + hash warm after reaching live_depth
LIVE_PV_PLIES = 12       # moves of each line sent to the page
LIVE_HASH_MB = 128
LIVE_SAVED_DEPTH = 12    # a shallower look isn't worth keeping between sessions
LIVE_KEPT = 200          # positions whose result is remembered
LIVE_TICK = 0.025        # how often the running search is drained while thinking


class LiveEngine:
    """The Explorer's engine: thinks about the position on the board until it's told to stop.

    The page says which position it wants and then keeps asking how far it got. There is one engine
    process at most, whoever asks: the newest window or device to choose a position has it, and the
    others are told so. Once it reaches the depth in Settings it stops searching and stays warm
    for `warm_idle` seconds so stepping to the next move reuses the process and transposition table;
    explicit `stop()`, leaving the page, or inactivity closes it cleanly.
    """

    def __init__(self, open_engine=_open_engine, idle_stop=LIVE_IDLE_STOP, evals=None,
                 warm_idle=LIVE_WARM_IDLE, interactive=None):
        self._open = open_engine
        self._idle_stop = idle_stop
        self._warm_idle = max(0.0, float(warm_idle)) if warm_idle is not None else 0.0
        self._evals = evals             # where the best line found is kept for the Games page
        self._interactive = interactive
        self._cond = threading.Condition()
        self._thread = None
        self._want = None               # {"client", "fen", "fen4", "path", "options"}; None: idle
        self._owner = None              # client owning the active or warm-idle process
        self._close_now = False         # True on explicit stop() -> close warm process immediately
        self._idle_since = 0.0
        self._asked = 0.0
        self._found = OrderedDict()     # (path, fen4, live_lines, syzygy) -> {"depth", "lines", "done"}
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
        fen4 = eval_key(fen)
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
                self._close_now = False
            if self._error and self._error[0] == path:
                return {"available": False, "error": self._error[1]}
            self._asked = time.monotonic()
            cache_key = (path, fen4, options.live_lines, options.syzygy_path)
            found = self._found.get(cache_key)
            if found:
                self._found.move_to_end(cache_key)
            done = bool(found) and found["done"] >= options.live_depth
            if done:
                if start or self._owner in (None, client):
                    self._want = None
                    self._owner = client
                    self._idle_since = time.monotonic()
            elif not start and (not want or want["fen4"] != fen4):
                return {"available": True, "name": name, "stopped": True}
            elif not want or (want["fen4"], want["path"], want["options"]) != (fen4, path, options):
                self._want = {"client": client, "fen": fen, "fen4": fen4, "path": path, "options": options}
                self._owner = client
                if not self._thread:
                    self._thread = threading.Thread(target=self._run, daemon=True, name="live-engine")
                    self._thread.start()
            elif want["client"] != client:
                want["client"] = client
                self._owner = client
            self._cond.notify_all()
            return {"available": True, "name": name, "done": done, "target": options.live_depth,
                    "depth": found["depth"] if found else 0, "lines": found["lines"] if found else []}

    def stop(self, client=None, wait=0.0):
        """Close the engine (only if it's `client`'s, when given); `wait` seconds for it to be gone."""
        with self._cond:
            owner = self._want["client"] if self._want else self._owner
            if client is not None and owner is not None and owner != client:
                return False
            self._want = None
            self._owner = None
            self._close_now = True
            self._cond.notify_all()
            thread = self._thread
        if wait and thread:
            thread.join(wait)
        return True

    def running(self):
        with self._cond:
            return self._thread is not None

    def _run(self):
        """The engine's thread: one process at a time, kept warm briefly between positions."""
        eng = opened = want = None
        try:
            while True:
                with self._cond:
                    want = self._current()
                    if not want:
                        if eng is not None and not self._close_now and self._warm_idle > 0:
                            remaining = self._warm_idle - (time.monotonic() - self._idle_since)
                            if remaining > 0:
                                self._cond.wait(remaining)
                                continue
                        if eng is None:
                            # Decided under the lock, so a request from now on starts a new thread
                            self._owner = None
                            self._thread = None
                            return
                memory = want and max(LIVE_HASH_MB, hash_mb(want["options"].live_depth, want["options"].threads))
                cfg = want and (want["path"], want["options"].threads, memory, want["options"].syzygy_path)
                if eng is not None and (not want or opened != cfg):
                    # Gone before the thread is, so there are never two
                    old, eng, opened = eng, None, None
                    self._shut(old)
                    continue
                if eng is None:
                    eng, opened = self._open(want["path"]), cfg
                    self._names[want["path"]] = eng.id.get("name", "Stockfish")
                    configure_engine(eng, want["options"].threads, memory, want["options"].syzygy_path)
                self._think(eng, want)
        except Exception as exc:
            if eng is not None:
                self._shut(eng)
            with self._cond:
                if want:
                    self._error = (want["path"], f"Stockfish stopped working ({str(exc) or type(exc).__name__})")
                self._want = self._owner = self._thread = None

    def _current(self):
        """What to think about, or None once the page has stopped asking (the lock is held)."""
        if self._want and time.monotonic() - self._asked > self._idle_stop:
            self._want = None
            self._close_now = True
        return self._want

    @staticmethod
    def _shut(eng):
        try:
            eng.quit()
        except ANALYSIS_ERRORS:
            pass
        eng.close()

    def _think(self, eng, want):
        opts = want["options"]
        board, key = chess.Board(want["fen"]), (want["path"], want["fen4"], opts.live_lines, opts.syzygy_path)
        depth = opts.live_depth
        ctx = self._interactive.busy() if self._interactive is not None else nullcontext()
        with ctx, eng.analysis(board, chess.engine.Limit(depth=depth), multipv=opts.live_lines) as analysis:
            while True:
                with self._cond:
                    if self._current() is want:
                        self._cond.wait(LIVE_TICK)
                    mine = self._current() is want
                done = False
                while not analysis.would_block():     # read what it says, so none of it piles up
                    if analysis.next() is None:       # raises if the engine died
                        done = True                   # it got to its depth
                        break
                self._keep(key, board, analysis.multipv, depth if done else 0)
                if done or not mine:
                    with self._cond:
                        if done and self._want is want:
                            self._want = None
                            self._idle_since = time.monotonic()
                        found = self._found.get(key)
                    if self._evals and found and found["lines"] and found["depth"] >= LIVE_SAVED_DEPTH:
                        self._evals.put(want["fen"], {**found["lines"][0], "depth": found["depth"]})
                    return

    def _keep(self, key, board, infos, done):
        infos = [i for i in infos if i.get("pv") and i.get("score")]
        depth = infos[0].get("depth", 0) if infos else 0
        with self._cond:
            old = self._found.get(key)
            prev_done = old["done"] if old else 0
            if not old or (depth >= old["depth"] and infos):
                old = {"depth": depth, "lines": [self._line(board, i) for i in infos], "done": prev_done}
            old["done"] = max(prev_done, done)
            self._found[key] = old
            self._found.move_to_end(key)
            while len(self._found) > LIVE_KEPT:
                self._found.popitem(last=False)

    @staticmethod
    def _line(board, info):
        white = info["score"].white()
        return {"cp": white.score(), "mate": white.mate(), "pv": san_line(board, info["pv"][:LIVE_PV_PLIES])}
