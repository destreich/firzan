"""Stockfish grading for guess the move (python-chess's UCI driver).

Each grade starts one engine process, runs two short searches and closes it again, so no engine
keeps running (or holding memory) between guesses. Grades run one at a time and are cached, so a
repeated question never starts another process.

A guess that isn't the game move is graded by how much of the mover's winning chance it gives up
next to the game move (the win % curve Lichess uses), so being "0.5 worse" counts for less in a
position that is already won than in a level one. A guess that does clearly better than the game
move is "better": the engine prefers it (a short search can still misjudge a deep idea).
"""
import math
import os
import re
import subprocess
import threading
from collections import OrderedDict
from dataclasses import dataclass

import chess
import chess.engine

OPEN_TIMEOUT = 10.0        # seconds for the engine to start and answer the UCI handshake
EQUAL_LOSS = 4.0           # win-% points given up: up to this is "as good as the game move" (and
                           # a guess that gains more than this is "better")
DECENT_LOSS = 10.0         # up to this is "a decent alternative"; more is a miss
MATE_CP = 100_000
CACHE_SIZE = 512

# Settings (Settings > Folders > Stockfish). Thinking time: seconds per search (a grade runs two)
# and the hash table (MB) for searches that long.
THINK_TIMES = {
    "quick": (0.2, 16),
    "normal": (0.35, 16),
    "deep": (1.0, 64),
    "thorough": (2.5, 128),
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

    @classmethod
    def from_settings(cls, cfg):
        think = cfg.get("engine_think")
        strictness = cfg.get("engine_strictness")
        try:
            threads = int(cfg.get("engine_threads", 1))
        except (TypeError, ValueError):
            threads = 1
        return cls(
            think=think if think in THINK_TIMES else "normal",
            threads=max(1, min(MAX_THREADS, threads)),
            strictness=strictness if strictness in STRICTNESS else "normal",
        )

    @property
    def search_seconds(self):
        return THINK_TIMES[self.think][0]

    @property
    def hash_mb(self):
        return THINK_TIMES[self.think][1]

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
    return 50 + 50 * (2 / (1 + math.exp(-0.00368208 * cp)) - 1)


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
    }


def _open_engine(path):
    kwargs = {"timeout": OPEN_TIMEOUT}
    if os.name == "nt":
        # No console window from the windowed app
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return chess.engine.SimpleEngine.popen_uci(path, **kwargs)


class Grader:
    """Grades guesses against the game move; one engine process per grade, closed afterwards."""

    def __init__(self, open_engine=_open_engine):
        self._open = open_engine
        self._lock = threading.Lock()
        self._cache = OrderedDict()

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

        key = (engine_path, board.fen(), move.uci(), game.uci(), options.think, options.threads)
        with self._lock:
            if key in self._cache:
                self._cache.move_to_end(key)
                result, loss, gain = self._cache[key]
            else:
                try:
                    result, loss, gain = self._run(engine_path, board, move, game, options)
                except (chess.engine.EngineError, chess.engine.EngineTerminatedError, OSError, TimeoutError) as exc:
                    return {"available": False, "error": f"The engine failed: {exc}"}
                self._cache[key] = (result, loss, gain)
                while len(self._cache) > CACHE_SIZE:
                    self._cache.popitem(last=False)
        return {**result, "verdict": classify(loss, gain, *options.limits)}

    def _run(self, engine_path, board, move, game, options):
        """The two searches: (the result without its verdict, win % lost, win % gained)."""
        turn = board.turn
        limit = chess.engine.Limit(time=options.search_seconds)
        eng = self._open(engine_path)
        try:
            try:
                eng.configure({"Threads": options.threads, "Hash": options.hash_mb})
            except chess.engine.EngineError:
                pass
            pair = eng.analyse(board, limit, multipv=2, root_moves=[move, game])
            best = eng.analyse(board, limit)
        finally:
            # quit() asks it to exit; close() makes sure the process is gone even if it didn't
            try:
                eng.quit()
            except (chess.engine.EngineError, chess.engine.EngineTerminatedError, OSError, TimeoutError):
                pass
            eng.close()

        scores = {info["pv"][0]: info["score"] for info in pair if info.get("pv")}
        if move not in scores or game not in scores:
            raise chess.engine.EngineError("The engine did not evaluate both moves")
        mine = _score_out(scores[move], turn)
        theirs = _score_out(scores[game], turn)
        diff = win_pct(theirs["mover_cp"]) - win_pct(mine["mover_cp"])
        loss = max(0.0, diff)
        gain = max(0.0, -diff)
        best_move = best.get("pv", [None])[0] if best.get("pv") else None
        best_out = None
        if best_move is not None:
            best_out = {"uci": best_move.uci(), "san": board.san(best_move), **_score_out(best["score"], turn)}
        result = {
            "available": True,
            "loss": round(loss, 1),
            "gain": round(gain, 1),
            "move": {"uci": move.uci(), "san": board.san(move), **mine},
            "game": {"uci": game.uci(), "san": board.san(game), **theirs},
            "best": best_out,
        }
        return result, loss, gain
