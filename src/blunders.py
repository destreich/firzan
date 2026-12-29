"""Lichess blunders: found in Lichess's analysis or by a local Stockfish scan, and the drill cards
made from the ones that teach something.

Most blunders make poor cards: several moves were about equally good, so "find the engine's best"
has no answer you could work out. So a blunder becomes a card only when Stockfish finds one clearly
best move that wins something you can see (material or mate), in one of two places (see `lesson`):

- "find": before your move, the win you missed.
- "punish": after your move, from the other side of the board, what your move allowed.

The other blunders still count in Stats. The cards go in the "Game mistakes" book on the Drills
page, a chapter per phase. Each is a single-move solve; its line stops once the win is on the board.
"""
import json
import threading
import time
from collections import deque
from dataclasses import dataclass
from datetime import UTC, datetime

import chess
import chess.engine

import common
import engine as engine_mod
import exercises as ex_mod
import lichess as lichess_mod

BLUNDER_WIN_DROP = 20.0  # win-% drop required to flag a blunder (matches Lichess's threshold)
MIN_BEST_EVAL_CP = -300  # skip positions already dead lost (worse than -3.0 before your move)
MAX_PV_PLIES = 6
STORE_VERSION = 1

# What makes a blunder worth a card (see `lesson`)
CARD_GAP = 15.0          # win-% points the best move must be ahead of the second best
CARD_MIN_WIN = 60.0      # win % the best move must reach
CARD_GAIN = 2            # points of material it must win (pawn 1, knight or bishop 3, rook 5, queen 9)
CARD_PLIES = 5           # within this many plies: three moves by the side to move
CARD_FORCED_PLIES = 7    # one move more when each of them is a check or a capture
CARD_MATE = 4            # or mate in this many moves
CHECK_PLIES = 8          # plies kept of each engine line, to see that the material stays won
PIECE_POINTS = {chess.PAWN: 1, chess.KNIGHT: 3, chess.BISHOP: 3, chess.ROOK: 5, chess.QUEEN: 9, chess.KING: 0}

PHASE_ORDER = ("Opening", "Middlegame", "Endgame")
PHASE_SHORT = {"Opening": "Open", "Middlegame": "Mid", "Endgame": "End"}
SUBPHASE_ORDER = {
    "Opening": ("Development and early tactics", "Early queen trade"),
    "Middlegame": (
        "Standard middlegame",
        "Queenless middlegame",
        "Opposite-side castling",
        "Heavy-piece middlegame",
    ),
    "Endgame": (
        "Rook + minor",
        "Double-rook + minor",
        "Heavy-piece",
        "Minor-piece",
        "Rook endgame",
        "Queen endgame",
        "Pawn endgame",
    ),
}
SITUATION_ORDER = (
    "Equal / sharp",
    "Conversion (+2+)",
    "Defense",
    "Missed mate",
    "Allowed mate",
)


def classify_situation(eb, ea, side="White"):
    """Classify the blunder's eval context from the mover's perspective."""
    sign = 1 if side == "White" else -1
    if isinstance(eb, dict) and eb.get("mate") is not None and eb["mate"] * sign > 0:
        return "Missed mate"
    if isinstance(ea, dict) and ea.get("mate") is not None and ea["mate"] * sign < 0:
        return "Allowed mate"
    cp_before = _mover_eval_cp(eb, side)
    if cp_before is not None:
        if cp_before >= 200:
            return "Conversion (+2+)"
        if cp_before <= -100:
            return "Defense"
    return "Equal / sharp"


def classify_phase(board):
    """Return `(phase, subphase)` for a `chess.Board` position.

    Thresholds:
    - Endgame: <= 6 non-pawn pieces AND <= 32 non-pawn material points (Q=9, R=5, B/N=3).
      Includes RRN v RRN (26), QR v QR (28), QRN v QR (31) and lighter, while keeping
      QRR v QRR (38) and queenless 7-8 piece positions in Middlegame.
    - Opening: not Endgame, and either fullmove <= 8, or fullmove <= 14 with unfinished
      development (>= 2 home minors on either side, or castling rights remaining with >= 1 home minor).
    - Middlegame: everything else.
    """
    tot_q = len(board.pieces(chess.QUEEN, chess.WHITE)) + len(board.pieces(chess.QUEEN, chess.BLACK))
    tot_r = len(board.pieces(chess.ROOK, chess.WHITE)) + len(board.pieces(chess.ROOK, chess.BLACK))
    tot_b = len(board.pieces(chess.BISHOP, chess.WHITE)) + len(board.pieces(chess.BISHOP, chess.BLACK))
    tot_n = len(board.pieces(chess.KNIGHT, chess.WHITE)) + len(board.pieces(chess.KNIGHT, chess.BLACK))
    tot_m = tot_b + tot_n
    tot_cnt = tot_q + tot_r + tot_m
    tot_pts = tot_q * 9 + tot_r * 5 + tot_m * 3

    w_un = (
        sum(1 for sq in (chess.B1, chess.G1) if board.piece_at(sq) == chess.Piece(chess.KNIGHT, chess.WHITE))
        + sum(1 for sq in (chess.C1, chess.F1) if board.piece_at(sq) == chess.Piece(chess.BISHOP, chess.WHITE))
    )
    b_un = (
        sum(1 for sq in (chess.B8, chess.G8) if board.piece_at(sq) == chess.Piece(chess.KNIGHT, chess.BLACK))
        + sum(1 for sq in (chess.C8, chess.F8) if board.piece_at(sq) == chess.Piece(chess.BISHOP, chess.BLACK))
    )
    has_castle = bool(board.castling_rights)
    mv = board.fullmove_number

    if tot_cnt <= 6 and tot_pts <= 32:
        phase = "Endgame"
        if tot_cnt == 0:
            sub = "Pawn endgame"
        elif tot_q > 0:
            sub = "Queen endgame" if (tot_r == 0 and tot_m == 0) else "Heavy-piece"
        elif tot_r > 0 and tot_m == 0:
            sub = "Rook endgame"
        elif tot_r == 0 and tot_m > 0:
            sub = "Minor-piece"
        elif tot_r >= 3:
            sub = "Double-rook + minor"
        else:
            sub = "Rook + minor"
    elif mv <= 8 or (mv <= 14 and (w_un >= 2 or b_un >= 2 or (has_castle and (w_un >= 1 or b_un >= 1)))):
        phase = "Opening"
        sub = "Early queen trade" if tot_q == 0 else "Development and early tactics"
    else:
        phase = "Middlegame"
        if tot_q == 0:
            sub = "Queenless middlegame"
        elif tot_m == 0:
            sub = "Heavy-piece middlegame"
        else:
            wk = board.king(chess.WHITE)
            bk = board.king(chess.BLACK)
            wk_f = chess.square_file(wk) if wk is not None else 4
            bk_f = chess.square_file(bk) if bk is not None else 4
            if (wk_f <= 2 and bk_f >= 5) or (wk_f >= 5 and bk_f <= 2):
                sub = "Opposite-side castling"
            else:
                sub = "Standard middlegame"

    return phase, sub


def format_eval_short(ev, side="White"):
    """Compact human eval from `side`'s point of view, e.g. '+1.2', '-3.8', '#3', '-#2'."""
    if not isinstance(ev, dict):
        return ""
    sign = 1 if side == "White" else -1
    mate = ev.get("mate")
    if mate is not None:
        mate *= sign
        return f"#{mate}" if mate > 0 else f"-#{abs(mate)}"
    cp = ev.get("cp")
    if cp is not None:
        val = cp * sign / 100.0
        return f"+{val:.1f}" if val >= 0 else f"{val:.1f}"
    return ""


def eval_change_text(eb, ea, side="White"):
    """The eval before and after a move, from the side that moved."""
    a = format_eval_short(eb, side)
    b = format_eval_short(ea, side)
    if a and b:
        return f"{a} → {b}"
    return b or a


def _mover_eval_cp(ev, side):
    """Centipawns from `side`'s perspective (or ±MATE_CP for mate, None if unknown)."""
    if not isinstance(ev, dict):
        return None
    sign = 1 if side == "White" else -1
    mate = ev.get("mate")
    if mate is not None:
        return engine_mod.MATE_CP if (mate * sign) > 0 else -engine_mod.MATE_CP
    cp = ev.get("cp")
    if cp is not None:
        return cp * sign
    return None


def _is_already_lost(ev, side):
    """True when the position is already decisively lost before the move (lose-slower drills)."""
    cp = _mover_eval_cp(ev, side)
    return cp is not None and cp < MIN_BEST_EVAL_CP


def _position_key(fen):
    return " ".join(fen.split()[:4])


def _in_repertoire(board, rep_index, side):
    if not rep_index:
        return False
    side_idx = rep_index.get(side)
    return bool(side_idx and _position_key(board.fen()) in side_idx)


def _eligible_games(games, speeds, months, now_ms=None):
    """Games matching the blunder speeds and time window, newest first."""
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    cutoff = lichess_mod.window_start_ms(months, now_ms)
    speed_set = set(lichess_mod.clean_blunder_speeds(speeds))
    out = [
        g for g in games
        if g.get("s") in speed_set and (not cutoff or (g.get("t") or 0) >= cutoff)
    ]
    out.sort(key=lambda g: -(g.get("t") or 0))
    return out


# ----------------------------------------------------------------- persistent store
class BlunderStore:
    """Persists locally Stockfish-scanned Lichess blunders, what Stockfish says of each blunder's
    positions (`check_blunder`) and permanently dismissed blunders."""

    def __init__(self, path):
        self.path = path
        self._lock = threading.Lock()
        self.dismissed_version = 0
        self.data = self._empty()
        self.load()

    @staticmethod
    def _empty():
        return {"version": STORE_VERSION, "scanned": {}, "dismissed": [], "checks": {}}

    def load(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return
        if isinstance(data, dict) and data.get("version") == STORE_VERSION:
            scanned = data.get("scanned") if isinstance(data.get("scanned"), dict) else {}
            dismissed = data.get("dismissed") if isinstance(data.get("dismissed"), list) else []
            checks = data.get("checks") if isinstance(data.get("checks"), dict) else {}
            self.data = {
                "version": STORE_VERSION,
                "scanned": scanned,
                "dismissed": list(dict.fromkeys(dismissed)),
                "checks": checks,
            }
            self.dismissed_version += 1

    def _save_locked(self):
        common.atomic_write_json(self.path, self.data, separators=(",", ":"))

    def is_scanned(self, game_id):
        with self._lock:
            return game_id in self.data["scanned"]

    def scanned_blunders(self, game_id):
        with self._lock:
            return list(self.data["scanned"].get(game_id) or ())

    def record_scan(self, game_id, blunders):
        with self._lock:
            self.data["scanned"][game_id] = list(blunders)
            self._save_locked()

    def is_dismissed(self, card_id):
        with self._lock:
            return card_id in self.data["dismissed"]

    def dismissed_set(self):
        with self._lock:
            return set(self.data["dismissed"])

    def set_dismissed(self, card_ids):
        with self._lock:
            self.data["dismissed"] = list(card_ids)
            self.dismissed_version += 1
            self._save_locked()

    def shared(self):
        """A thread-safe snapshot of the store for sharing/packing without holding the lock during JSON encoding."""
        with self._lock:
            return {
                "version": self.data["version"],
                "scanned": dict(self.data["scanned"]),
                "dismissed": list(self.data["dismissed"]),
                "checks": dict(self.data["checks"]),
            }

    def known(self):
        """Which games were scanned and which mistakes checked."""
        with self._lock:
            return sorted(self.data["scanned"]), sorted(self.data["checks"])

    def shared(self):
        """Thread-safe shallow snapshot of the store for sharing exports."""
        with self._lock:
            return {
                "version": self.data["version"],
                "scanned": dict(self.data["scanned"]),
                "dismissed": list(self.data["dismissed"]),
                "checks": dict(self.data["checks"]),
            }

    def merge(self, other):
        """Add the scans and checks another computer did, where this one has none."""
        with self._lock:
            for key in ("scanned", "checks"):
                self.data[key] = {**(other.get(key) or {}), **self.data[key]}
            self._save_locked()

    def dismiss(self, card_id):
        with self._lock:
            if card_id in self.data["dismissed"]:
                return False
            self.data["dismissed"].append(card_id)
            self.dismissed_version += 1
            self._save_locked()
            return True

    def check(self, blunder_id):
        """What `check_blunder` found, or None if Stockfish hasn't looked at this blunder yet."""
        with self._lock:
            val = self.data["checks"].get(blunder_id)
            return val if isinstance(val, dict) else None

    def record_check(self, blunder_id, check):
        with self._lock:
            self.data["checks"][blunder_id] = check
            self._save_locked()


# ----------------------------------------------------------------- local Stockfish scanner
def _stored_eval_position(evals, board, depth, turn):
    """Return `(ev, mover_cp, pv)` from `EvalStore` if stored at `>= depth` with a PV, else None."""
    if evals is None:
        return None
    stored = evals.get([board.fen()]).get(_position_key(board.fen()))
    if not stored or stored.get("depth", 0) < depth or not stored.get("pv"):
        return None
    ev = {"cp": stored.get("cp"), "mate": stored.get("mate")}
    side = "White" if turn == chess.WHITE else "Black"
    mover_cp = _mover_eval_cp(ev, side)
    if mover_cp is None:
        return None
    pv = [m["uci"] for m in stored["pv"][:MAX_PV_PLIES] if isinstance(m, dict) and m.get("uci")]
    if not pv:
        return None
    return ev, mover_cp, pv


def _eval_position(eng, board, depth, turn, stopped=None, evals=None, interactive=None):
    cached = _stored_eval_position(evals, board, depth, turn)
    if cached is not None:
        return cached
    if interactive is not None:
        interactive.wait_if_busy(stopped)
    info = engine_mod.search(eng, board, depth, stopped)[0]
    score = info["score"]
    white = score.white()
    ev = {"cp": white.score(), "mate": white.mate()}
    mover_cp = score.pov(turn).score(mate_score=engine_mod.MATE_CP)
    raw_pv = info.get("pv") or ()
    pv = [m.uci() for m in raw_pv[:MAX_PV_PLIES]]
    if evals is not None and not engine_mod.ended(board) and raw_pv:
        evals.put(board.fen(), {
            **ev, "depth": depth,
            "pv": engine_mod.san_line(board, raw_pv[:engine_mod.SAVED_PV_PLIES]),
        })
    return ev, mover_cp, pv


def scan_game_blunders(eng, game, rep_index=None, depth=engine_mod.GAME_DEPTH, stop_event=None,
                       threshold=BLUNDER_WIN_DROP, evals=None, interactive=None):
    """Scan one Lichess game for blunders on your turn; returns list of blunder dicts (or None if stopped;
    during a search, that's engine.Stopped)."""
    ucis = (game.get("m") or "").split()
    if not ucis:
        return []
    color = game.get("c")
    side = "White" if color == "w" else "Black"
    turn_bool = chess.WHITE if color == "w" else chess.BLACK
    stopped = stop_event.is_set if stop_event is not None else None
    board = chess.Board()
    found = []
    for i, uci in enumerate(ucis):
        if stop_event is not None and stop_event.is_set():
            return None
        try:
            mv = chess.Move.from_uci(uci)
            if mv not in board.legal_moves:
                break
        except ValueError:
            break
        is_yours = board.turn == turn_bool
        # A forced single legal move cannot be a blunder
        if is_yours and not _in_repertoire(board, rep_index, side) and engine_mod._only_legal_move(board) is None:
            eb, cp_b, pv = _eval_position(
                eng, board, depth, turn_bool, stopped, evals=evals, interactive=interactive)
            best_uci = pv[0] if pv else ""
            board.push(mv)
            if stop_event is not None and stop_event.is_set():
                return None
            if best_uci and uci != best_uci and cp_b >= MIN_BEST_EVAL_CP:
                if engine_mod.ended(board):
                    term = engine_mod.position_eval(board)
                    ea = {"cp": term["cp"], "mate": term["mate"]}
                    cp_a = _mover_eval_cp(ea, side)
                    if cp_a is None:
                        cp_a = 0
                else:
                    ea, cp_a, _pv_after = _eval_position(
                        eng, board, depth, turn_bool, stopped, evals=evals, interactive=interactive)
                drop = engine_mod.win_pct(cp_b) - engine_mod.win_pct(cp_a)
                if drop >= threshold:
                    bl_rec = {
                        "ply": i + 1,
                        "played": uci,
                        "best": best_uci,
                        "pv": pv,
                        "eb": eb,
                        "ea": ea,
                        "drop": round(drop, 1),
                    }
                    found.append(bl_rec)
        else:
            board.push(mv)
    return found


def unanalyzed_games(games, store, speeds, months, now_ms=None):
    """Games in the blunder scope that have neither Lichess server analysis nor a local scan yet."""
    elig = _eligible_games(games, speeds, months, now_ms=now_ms)
    return [g for g in elig if not g.get("analyzed") and not store.is_scanned(g.get("id", ""))]


def _stored_single_line(evals, pos, depth, forced=False):
    """Reuse an `EvalStore` entry at `>= depth` when a 2nd line cannot affect `_clear_win`:
    either `pos` has only 1 legal move (`forced=True`), or its win% is below `CARD_MIN_WIN`."""
    if evals is None:
        return None
    stored = evals.get([pos.fen()]).get(_position_key(pos.fen()))
    if not stored or stored.get("depth", 0) < depth or not stored.get("pv"):
        return None
    side = "White" if pos.turn == chess.WHITE else "Black"
    cp = _mover_eval_cp(stored, side)
    if cp is None or (not forced and engine_mod.win_pct(cp) >= CARD_MIN_WIN):
        return None
    mate = stored.get("mate")
    mover_mate = (mate if pos.turn == chess.WHITE else -mate) if mate is not None else None
    pv = [m["uci"] for m in stored["pv"][:CHECK_PLIES] if isinstance(m, dict) and m.get("uci")]
    if not pv:
        return None
    return [{"cp": cp, "mate": mover_mate, "pv": pv}]


def check_blunder(eng, board, played, depth=engine_mod.GAME_DEPTH, stopped=None, evals=None, interactive=None):
    """Stockfish's two best lines before and after the move played, each scored for the side to
    move: {"before": [{"cp", "mate", "pv"}, ...], "after": [...]} (empty once the game is over)."""

    def look(pos):
        if pos.is_game_over():
            return []
        forced = engine_mod._only_legal_move(pos) is not None
        pruned = _stored_single_line(evals, pos, depth, forced=forced)
        if pruned is not None:
            return pruned
        if interactive is not None:
            interactive.wait_if_busy(stopped)
        mpv = 1 if forced else 2
        infos = engine_mod.search(eng, pos, depth, stopped, multipv=mpv)
        lines = []
        for info in infos:
            score = info["score"].pov(pos.turn)
            lines.append({
                "cp": score.score(mate_score=engine_mod.MATE_CP),
                "mate": score.mate(),
                "pv": [m.uci() for m in (info.get("pv") or ())[:CHECK_PLIES]],
            })
        if evals is not None and infos and infos[0].get("pv") and not engine_mod.ended(pos):
            evals.put(pos.fen(), {
                **engine_mod.position_eval(pos, infos[0]), "depth": depth,
                "pv": engine_mod.san_line(pos, infos[0]["pv"][:engine_mod.SAVED_PV_PLIES]),
            })
        return [ln for ln in lines if ln["pv"]]

    after = board.copy(stack=False)
    after.push_uci(played)
    return {"before": look(board), "after": look(after)}


class BlunderScanner:
    """Background worker pool: scans unanalyzed games for blunders, then checks the blunders
    Stockfish hasn't looked at yet (`check_blunder`). Everything is saved as it goes, and all
    engines are closed when the run ends."""

    def __init__(self, store, open_engine=engine_mod._open_engine, on_change=None, evals=None, interactive=None):
        self.store = store
        self._open = open_engine
        self.on_change = on_change  # called when new blunders or checks are saved
        self._evals = evals
        self._interactive = interactive
        self._lock = threading.Lock()
        self._thread = None
        self._stop = threading.Event()
        self._status = {"state": "idle", "done": 0, "total": 0, "found": 0, "error": ""}

    def busy(self):
        return self._thread is not None and self._thread.is_alive()

    def status(self):
        with self._lock:
            return dict(self._status)

    def start(self, games, engine_path, options=None, rep_index=None, pending=None):
        """Scan `games` (newest first), then check the blunders `pending()` lists. Returns False if
        already busy or there is nothing to do."""
        if not engine_path:
            with self._lock:
                self._status = {
                    "state": "error", "done": 0, "total": 0, "found": 0,
                    "error": "Stockfish isn't configured. Set it under Settings → Stockfish.",
                }
            return False
        if not games and not (pending and pending()):
            return False
        with self._lock:
            if self.busy():
                return False
            self._stop.clear()
            self._status = {
                "state": "scanning" if games else "checking",
                "done": 0, "total": len(games), "found": 0, "error": "",
            }
            self._thread = threading.Thread(
                target=self._run,
                args=(list(games), engine_path, options or engine_mod.Options(), rep_index, pending),
                name="lichess-blunder-scan",
                daemon=True,
            )
            self._thread.start()
        return True

    def stop(self, timeout=5):
        self._stop.set()
        t = self._thread
        if t is not None:
            t.join(timeout)

    def _open_configured(self, engine_path, depth, threads, syzygy_path=""):
        eng = engine_mod._open_background_engine(self._open, engine_path)
        engine_mod.configure_engine(eng, threads, engine_mod.hash_mb(depth, threads), syzygy_path)
        return eng

    @staticmethod
    def _close_engine(eng):
        if eng is not None:
            try:
                eng.quit()
            except (chess.engine.EngineError, chess.engine.EngineTerminatedError, OSError, TimeoutError):
                pass
            eng.close()

    def _scan_one_game(self, eng, g, rep_index, depth):
        gid = g.get("id")
        if not gid or self.store.is_scanned(gid):
            with self._lock:
                self._status["done"] += 1
            return True
        blunders = scan_game_blunders(
            eng, g, rep_index=rep_index, depth=depth, stop_event=self._stop,
            threshold=5, evals=self._evals, interactive=self._interactive,
        )
        if blunders is None:
            return False  # stopped mid-game: don't record partial scan
        self.store.record_scan(gid, blunders)
        with self._lock:
            self._status["done"] += 1
            self._status["found"] += len(blunders)
        if blunders and self.on_change:
            self.on_change()
        return True

    def _run_pool(self, workers, engine_path, depth, threads, fn, syzygy_path=""):
        """Run `fn(eng)` across `workers` threads, sharing error/stop coordination cleanly."""
        errors = []
        err_lock = threading.Lock()

        def worker():
            eng = None
            try:
                eng = self._open_configured(engine_path, depth, threads, syzygy_path)
                fn(eng)
            except engine_mod.Stopped:
                pass
            except Exception as exc:
                with err_lock:
                    errors.append(exc)
                self._stop.set()
            finally:
                self._close_engine(eng)

        pool = [threading.Thread(target=worker, daemon=True, name=f"blunder-worker-{i}") for i in range(workers)]
        for t in pool:
            t.start()
        for t in pool:
            t.join()
        if errors:
            raise errors[0]

    def _run(self, games, engine_path, options, rep_index, pending):
        eng = None
        try:
            max_workers = max(1, options.batch_workers)
            if max_workers == 1:
                eng = self._open_configured(engine_path, options.depth, options.threads, options.syzygy_path)
                for g in games:
                    if self._stop.is_set() or not self._scan_one_game(eng, g, rep_index, options.depth):
                        break
                if pending and not self._stop.is_set():
                    self._check(eng, pending, options.depth)
            else:
                if games and not self._stop.is_set():
                    q = deque(games)
                    qlock = threading.Lock()

                    def scan_worker(w_eng):
                        while not self._stop.is_set():
                            with qlock:
                                if not q:
                                    return
                                g = q.popleft()
                            if not self._scan_one_game(w_eng, g, rep_index, options.depth):
                                return

                    workers = min(max_workers, len(games))
                    worker_threads = 1 if workers > 1 else options.threads
                    self._run_pool(workers, engine_path, options.depth, worker_threads, scan_worker,
                                   syzygy_path=options.syzygy_path)
                if pending and not self._stop.is_set():
                    self._check_parallel(engine_path, pending, options, max_workers)
            with self._lock:
                self._status["state"] = "idle"
        except engine_mod.Stopped:
            with self._lock:
                self._status["state"] = "idle"
        except Exception as exc:
            with self._lock:
                self._status.update(state="error", error=f"Stockfish stopped during scan: {exc}")
        finally:
            self._close_engine(eng)

    def _check(self, eng, pending, depth):
        tried = set()
        while not self._stop.is_set():
            # Asked again after each round: a Lichess fetch may have brought new blunders meanwhile
            todo = [b for b in pending() if b.id not in tried]
            if not todo:
                return
            with self._lock:
                self._status.update(state="checking", done=0, total=len(todo))
            for i, bl in enumerate(todo, start=1):
                if self._stop.is_set():
                    break
                tried.add(bl.id)
                if self.store.check(bl.id) is not None:
                    continue   # another computer had it, and its results came in meanwhile
                self.store.record_check(
                    bl.id,
                    check_blunder(eng, bl.board, bl.played, depth, self._stop.is_set,
                                  evals=self._evals, interactive=self._interactive),
                )
                with self._lock:
                    self._status["done"] = i
                if self.on_change and i % 10 == 0:
                    self.on_change()
            if self.on_change:
                self.on_change()

    def _check_round_parallel(self, engine_path, todo, options, max_workers):
        q = deque(todo)
        qlock = threading.Lock()
        done_count = [0]

        def check_worker(w_eng):
            while not self._stop.is_set():
                with qlock:
                    if not q:
                        return
                    bl = q.popleft()
                if self.store.check(bl.id) is not None:
                    with self._lock:
                        done_count[0] += 1
                        self._status["done"] = done_count[0]
                    continue
                res = check_blunder(
                    w_eng, bl.board, bl.played, options.depth, self._stop.is_set,
                    evals=self._evals, interactive=self._interactive,
                )
                self.store.record_check(bl.id, res)
                with self._lock:
                    done_count[0] += 1
                    cur = done_count[0]
                    self._status["done"] = cur
                if self.on_change and cur % 10 == 0:
                    self.on_change()

        workers = min(max_workers, len(todo))
        worker_threads = 1 if workers > 1 else options.threads
        self._run_pool(workers, engine_path, options.depth, worker_threads, check_worker,
                       syzygy_path=options.syzygy_path)

    def _check_parallel(self, engine_path, pending, options, max_workers):
        tried = set()
        while not self._stop.is_set():
            todo = [b for b in pending() if b.id not in tried]
            if not todo:
                return
            for bl in todo:
                tried.add(bl.id)
            with self._lock:
                self._status.update(state="checking", done=0, total=len(todo))
            self._check_round_parallel(engine_path, todo, options, max_workers)
            if self.on_change:
                self.on_change()


# ----------------------------------------------------------------- which blunders make a card
def _balance(board, color):
    return sum(PIECE_POINTS[p.piece_type] * (1 if p.color == color else -1) for p in board.piece_map().values())


def _winning_line(board, line, before):
    """The start of an engine line, up to the move that secures the win, or None if it doesn't win
    anything concrete. `before` is the material balance (for the side to move) to beat."""
    me = board.turn
    pos = board.copy(stack=False)
    gains = []
    quiet = None  # where the line has its first move for `me` that is no check or capture
    for i, uci in enumerate(line["pv"]):
        try:
            move = pos.parse_uci(uci)
        except ValueError:
            break
        if quiet is None and pos.turn == me and not (pos.is_capture(move) or pos.gives_check(move)):
            quiet = i
        pos.push(move)
        gains.append(_balance(pos, me) - before)
    if 0 < (line.get("mate") or 0) <= CARD_MATE and pos.is_checkmate():
        return line["pv"]
    # The last move of the line may be half of an exchange, so a reply to the winning move must be
    # in it, and the material must stay won for as long as the line goes
    for i in range(0, min(CARD_FORCED_PLIES, len(gains) - 1), 2):
        if i >= CARD_PLIES and quiet is not None and quiet <= i:
            break
        if min(gains[i:]) >= CARD_GAIN:
            return line["pv"][: i + 1]
    return None


def _clear_win(board, lines, before):
    """The line to play if one move is clearly best and wins something concrete, else None."""
    if not lines:
        return None
    best = engine_mod.win_pct(lines[0]["cp"])
    second = engine_mod.win_pct(lines[1]["cp"]) if len(lines) > 1 else 0.0
    if best < CARD_MIN_WIN or best - second < CARD_GAP:
        return None
    return _winning_line(board, lines[0], before)


def lesson(board, played, check):
    """What a blunder can teach: ("find", line) for the win missed before it, ("punish", line) for
    what it allowed, or None when there is no single clear answer."""
    before = _balance(board, board.turn)
    lines = check.get("before") or ()
    if lines and lines[0]["pv"][0] != played:
        win = _clear_win(board, lines, before)
        if win:
            return "find", win
    after = board.copy(stack=False)
    after.push_uci(played)
    # Against the balance before the blunder, so a piece it captured first is counted
    win = _clear_win(after, check.get("after"), -before)
    return ("punish", win) if win else None


# ----------------------------------------------------------------- building Exercise cards
@dataclass
class Blunder:
    """A mistake in one of your games, whether or not it becomes a card."""
    id: str
    game: dict
    ply: int
    side: str               # yours
    board: chess.Board      # before the move
    last_move: str | None
    played: str
    eval_before: str
    eval_text: str          # before and after, from your side: + is good for you
    phase: str
    subphase: str
    situation: str
    check: dict | None = None
    card: ex_mod.Exercise | None = None


def _attach_line(parent, ucis, mainline, comment="", nags=()):
    """Add the moves `ucis` under `parent`; the comment and NAGs go on the first one."""
    board = chess.Board(parent.fen)
    cur = parent
    for i, uci in enumerate(ucis):
        mv = chess.Move.from_uci(uci)
        san = board.san(mv)
        board.push(mv)
        node = ex_mod.MoveNode(
            uci=uci, san=san, fen=board.fen(), comment="" if i else comment, nags=() if i else nags,
            parent=cur, ply_from_start=cur.ply_from_start + 1, is_mainline=mainline,
        )
        cur.children.append(node)
        cur = node


def _locate(game, blunder, rep_index):
    """The Blunder a stored record describes, or None if it is invalid, in your repertoire (its
    line has you study the position) or was made in a lost position."""
    ucis = (game.get("m") or "").split()
    try:
        ply = int(blunder.get("ply") or 0)
    except (TypeError, ValueError):
        return None
    if not game.get("id") or ply < 1 or ply > len(ucis):
        return None
    board = chess.Board()
    played = str(blunder.get("played") or ucis[ply - 1]).strip()
    best = str(blunder.get("best") or "").strip()
    try:
        for u in ucis[: ply - 1]:
            board.push_uci(u)
        if not best or best == played:
            return None
        board.parse_uci(best)
        board.parse_uci(played)
    except ValueError:  # not a legal move here
        return None
    side = "White" if board.turn == chess.WHITE else "Black"
    if side != ("White" if game.get("c") == "w" else "Black"):
        return None
    eb, ea = blunder.get("eb"), blunder.get("ea")
    if _in_repertoire(board, rep_index, side) or _is_already_lost(eb, side):
        return None
    phase, subphase = classify_phase(board)
    return Blunder(
        id=f"blunder:{game['id']}:{ply}", game=game, ply=ply, side=side, board=board.copy(stack=False),
        last_move=ucis[ply - 2] if ply > 1 else None, played=played,
        eval_before=format_eval_short(eb, side), eval_text=eval_change_text(eb, ea, side),
        phase=phase, subphase=subphase, situation=classify_situation(eb, ea, side),
    )


def find_blunders(games, store, speeds, months, rep_index=None, now_ms=None, threshold=0):
    """Your blunders in the eligible games, newest game first, with what Stockfish found of each."""
    out = []
    for g in _eligible_games(games, speeds, months, now_ms=now_ms):
        found = g.get("blunders") if g.get("analyzed") else store.scanned_blunders(g.get("id") or "")
        for rec in sorted(found or (), key=lambda b: int(b.get("ply") or 0)):
            if rec.get("drop", 20) < threshold:
                continue
            bl = _locate(g, rec, rep_index)
            if bl is not None:
                bl.check = store.check(bl.id)
                out.append(bl)
    return out


def unchecked(blunders, store):
    """The blunders Stockfish still has to look at before they can become cards."""
    dismissed = store.dismissed_set()
    return [b for b in blunders if store.check(b.id) is None and b.id not in dismissed]


def card_blunder_id(card_id):
    """The blunder a card was made from ("blunder:<game>:<ply>")."""
    return card_id.removesuffix(":punish")


def _build_card(bl, kind, line, username):
    """The Exercise card for a blunder: `line` is the answer (its first move) and how it wins."""
    number = bl.board.fullmove_number
    played_san = bl.board.san(chess.Move.from_uci(bl.played))
    label = f"{number}.{' ' if bl.side == 'White' else '.. '}{played_san}"
    after = bl.board.copy(stack=False)
    after.push_uci(bl.played)
    before = bl.check.get("before") or ()
    evals = f" ({bl.eval_text})" if bl.eval_text else ""

    start = bl.board if kind == "find" else after
    root = ex_mod.MoveNode(uci="", san="", fen=start.fen(), comment="", nags=(), ply_from_start=0, is_mainline=True)
    if kind == "find":
        worth = f"The win you missed: {bl.eval_before} for you." if bl.eval_before else "The win you missed."
        _attach_line(root, line, mainline=True, comment=worth, nags=(1,))
        # What you played, with its punishment when that is clear, or else just the best reply
        replies = bl.check.get("after") or ()
        reply = _winning_line(after, replies[0], -_balance(bl.board, bl.board.turn)) if replies else None
        _attach_line(root, [bl.played, *(reply or (replies[0]["pv"][:1] if replies else ()))], mainline=False,
                     comment=f"Played in your game: {label}??{evals}.", nags=(4,))
    else:
        better = ""
        if before and before[0]["pv"][0] != bl.played:
            better = f" {bl.board.san(chess.Move.from_uci(before[0]['pv'][0]))} was better."
        _attach_line(root, line, mainline=True, comment=f"What {label}?? allowed{evals}.{better}", nags=(1,))

    ts_s = (bl.game.get("t") or 0) / 1000.0
    date = datetime.fromtimestamp(ts_s, tz=UTC).astimezone().strftime("%Y-%m-%d") if ts_s > 0 else ""
    opp, me = str(bl.game.get("opp") or "Opponent"), username or "You"
    speed = str(bl.game.get("s") or "")
    where = f"your {speed + ' ' if speed else ''}game vs {opp}{f' ({date})' if date else ''}"
    side = bl.side if kind == "find" else ("Black" if bl.side == "White" else "White")
    prompt = (
        f"You missed a win on move {number} of {where}. Find it." if kind == "find"
        else f"You played {label} in {where}. Find what it allowed."
    )
    url = f"https://lichess.org/{bl.game['id']}#{bl.ply}"
    return ex_mod.Exercise(
        # "Punish" asks a different question than the older cards with the plain id did, so it
        # starts its own review history
        id=bl.id if kind == "find" else f"{bl.id}:punish",
        db_name=ex_mod.MISTAKES_DB,
        db_label=ex_mod.MISTAKES_LABEL,
        game_index=0,
        order_index=0,
        event=bl.phase,
        site=url,
        ref="",
        white=me if bl.side == "White" else opp,
        black=opp if bl.side == "White" else me,
        date=date,
        fen=start.fen(),
        fen4=ex_mod.fen4_key(start.fen()),
        side=side,
        last_move=bl.last_move if kind == "find" else bl.played,
        prompt=prompt,
        marker_label="",
        root=root,
        mainline_plies=1,
        solver_moves=1,
        single_move=True,
        blunder_kind=kind,
        blunder_uci=bl.played,
        blunder_san=label,
        blunder_eval=bl.eval_text,
        blunder_phase=bl.phase,
        blunder_subphase=bl.subphase,
        blunder_situation=bl.situation,
        lichess_url=url,
    )


def build_blunder_cards(blunders, store, username, scheduled=(), attempts=lambda _card_id: 0):
    """Cards for the blunders with a clear lesson, grouped by phase; also sets each one's `card`.

    A position gets one card however often it was blundered (the most reviewed one), and none if
    `scheduled` says another book already has it. Within a phase, games are numbered newest first
    and their blunders in order, giving compact refs like "3-2" for the list and the grid.
    """
    dismissed = store.dismissed_set()
    unique = {}
    for bl in blunders:
        bl.card = None
        if bl.check is None or bl.id in dismissed:
            continue
        found = lesson(bl.board, bl.played, bl.check)
        if not found:
            continue
        card = _build_card(bl, *found, username)
        if card.fen4 in scheduled:
            continue
        have = unique.get(card.fen4)
        if have is None or attempts(card.id) > attempts(have.card.id):
            if have is not None:
                have.card = None
            bl.card = card
            unique[card.fen4] = bl
    cards = []
    for phase in PHASE_ORDER:
        games = {}
        for bl in blunders:
            if bl.card is not None and bl.phase == phase:
                games.setdefault(bl.game["id"], []).append(bl.card)
        for g_num, game_cards in enumerate(games.values(), start=1):
            for b_num, card in enumerate(game_cards, start=1):
                card.ref = f"{g_num}-{b_num}"
                cards.append(card)
    return cards
