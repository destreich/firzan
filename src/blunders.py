"""Lichess blunder drill cards: extracted from Lichess server analysis or scanned locally with Stockfish.

Blunders live as a virtual book ("Lichess blunders") on the Drills page, mirroring "Missed game
moves". Each card is a single-move solve with Stockfish alternative-move grading; once solved, the
Variation Explorer unlocks the full engine PV alongside the blunder played in the game (`??`) and a
link directly to that move on Lichess.
"""
import json
import os
import threading
import time
from datetime import UTC, datetime

import chess
import chess.engine

import common
import engine as engine_mod
import exercises as ex_mod
import lichess as lichess_mod

BLUNDER_DB = "__lichess_blunders__"
BLUNDER_LABEL = "Lichess blunders"
BLUNDER_WIN_DROP = 20.0  # win-% drop required to flag a blunder (matches Lichess's threshold)
MIN_BEST_EVAL_CP = -300  # skip positions already dead lost (worse than -3.0 before your move)
SCAN_SECONDS = engine_mod.THINK_TIMES["normal"][2]  # default per-ply Stockfish search time for blunder scans
MAX_PV_PLIES = 6
REFUTATION_PLIES = 5     # plies appended after the blunder move (total 6 plies matching MAX_PV_PLIES)
STORE_VERSION = 1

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
    """Persists locally Stockfish-scanned Lichess blunders and permanently dismissed card IDs."""

    def __init__(self, path):
        self.path = path
        self._lock = threading.Lock()
        self.data = self._empty()
        self.load()

    @staticmethod
    def _empty():
        return {"version": STORE_VERSION, "scanned": {}, "dismissed": [], "refutations": {}}

    def load(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return
        if isinstance(data, dict) and data.get("version") == STORE_VERSION:
            scanned = data.get("scanned") if isinstance(data.get("scanned"), dict) else {}
            dismissed = data.get("dismissed") if isinstance(data.get("dismissed"), list) else []
            refutations = data.get("refutations") if isinstance(data.get("refutations"), dict) else {}
            self.data = {
                "version": STORE_VERSION,
                "scanned": scanned,
                "dismissed": list(dict.fromkeys(dismissed)),
                "refutations": refutations,
            }

    def _save_locked(self):
        common.ensure_parent_dir(self.path)
        tmp = f"{self.path}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.data, f, separators=(",", ":"))
        os.replace(tmp, self.path)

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

    def dismiss(self, card_id):
        with self._lock:
            if card_id in self.data["dismissed"]:
                return False
            self.data["dismissed"].append(card_id)
            self._save_locked()
            return True

    def refutation(self, card_id):
        """Return cached refutation UCI list for `card_id`, or None if not computed yet."""
        with self._lock:
            val = self.data["refutations"].get(card_id)
            return list(val) if isinstance(val, list) else None

    def record_refutation(self, card_id, pv):
        with self._lock:
            self.data["refutations"][card_id] = list(pv)
            self._save_locked()


# ----------------------------------------------------------------- local Stockfish scanner
def _eval_position(eng, board, limit, turn):
    info = eng.analyse(board, limit)
    score = info["score"]
    white = score.white()
    ev = {"cp": white.score(), "mate": white.mate()}
    mover_cp = score.pov(turn).score(mate_score=engine_mod.MATE_CP)
    pv = [m.uci() for m in (info.get("pv") or ())[:MAX_PV_PLIES]]
    return ev, mover_cp, pv


def scan_game_blunders(eng, game, rep_index=None, search_seconds=SCAN_SECONDS, stop_event=None,
                       threshold=BLUNDER_WIN_DROP):
    """Scan one Lichess game for blunders on your turn; returns list of blunder dicts (or None if stopped)."""
    ucis = (game.get("m") or "").split()
    if not ucis:
        return []
    color = game.get("c")
    side = "White" if color == "w" else "Black"
    turn_bool = chess.WHITE if color == "w" else chess.BLACK
    limit = chess.engine.Limit(time=search_seconds)
    board = chess.Board()
    found = []
    # Cache White-POV + mover-POV eval by ply so consecutive moves don't double-evaluate when adjacent
    eval_cache = {}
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
        if is_yours and not _in_repertoire(board, rep_index, side):
            if i in eval_cache:
                eb, cp_b, pv = eval_cache[i]
            else:
                eb, cp_b, pv = _eval_position(eng, board, limit, turn_bool)
                eval_cache[i] = (eb, cp_b, pv)
            best_uci = pv[0] if pv else ""
            board.push(mv)
            if stop_event is not None and stop_event.is_set():
                return None
            if best_uci and uci != best_uci and cp_b >= MIN_BEST_EVAL_CP:
                ea, cp_a, _pv_after = _eval_position(eng, board, limit, turn_bool)
                eval_cache[i + 1] = (ea, cp_a, _pv_after)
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
                    if _pv_after:
                        bl_rec["refutation"] = _pv_after[:REFUTATION_PLIES]
                    found.append(bl_rec)
        else:
            board.push(mv)
    return found


def unanalyzed_games(games, store, speeds, months, now_ms=None):
    """Games in the blunder scope that have neither Lichess server analysis nor a local scan yet."""
    elig = _eligible_games(games, speeds, months, now_ms=now_ms)
    return [g for g in elig if not g.get("analyzed") and not store.is_scanned(g.get("id", ""))]


class BlunderScanner:
    """Scans all unanalyzed eligible Lichess games in one background thread, saving after each game."""

    def __init__(self, store, open_engine=engine_mod._open_engine, on_game_done=None, search_seconds=None):
        self.store = store
        self._open = open_engine
        self.on_game_done = on_game_done
        self._search_seconds = search_seconds  # None -> scale from options.scan_seconds
        self._lock = threading.Lock()
        self._thread = None
        self._stop = threading.Event()
        self._status = {"state": "idle", "done": 0, "total": 0, "found": 0, "error": ""}

    def busy(self):
        return self._thread is not None and self._thread.is_alive()

    def status(self):
        with self._lock:
            return dict(self._status)

    def start(self, games, engine_path, options=None, rep_index=None):
        """Start scanning `games` (newest first). Returns False if already scanning or nothing to scan."""
        if not engine_path:
            with self._lock:
                self._status = {
                    "state": "error", "done": 0, "total": 0, "found": 0,
                    "error": "Stockfish isn't configured. Set it under Settings → Engine & Lichess.",
                }
            return False
        if not games:
            return False
        with self._lock:
            if self.busy():
                return False
            self._stop.clear()
            self._status = {"state": "scanning", "done": 0, "total": len(games), "found": 0, "error": ""}
            self._thread = threading.Thread(
                target=self._run,
                args=(list(games), engine_path, options or engine_mod.Options(), rep_index),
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

    def _run(self, games, engine_path, options, rep_index):
        eng = None
        try:
            eng = self._open(engine_path)
            try:
                eng.configure({"Threads": options.threads, "Hash": options.hash_mb})
            except chess.engine.EngineError:
                pass
            for g in games:
                if self._stop.is_set():
                    break
                gid = g.get("id")
                if not gid or self.store.is_scanned(gid):
                    with self._lock:
                        self._status["done"] += 1
                    continue
                secs = self._search_seconds if self._search_seconds is not None else options.scan_seconds
                blunders = scan_game_blunders(
                    eng, g, rep_index=rep_index,
                    search_seconds=secs, stop_event=self._stop, threshold=5,
                )
                if blunders is None:
                    break  # stopped mid-game: don't record partial scan
                self.store.record_scan(gid, blunders)
                with self._lock:
                    self._status["done"] += 1
                    self._status["found"] += len(blunders)
                if self.on_game_done:
                    self.on_game_done(gid, len(blunders))
            with self._lock:
                self._status["state"] = "idle"
        except (chess.engine.EngineError, chess.engine.EngineTerminatedError, OSError, TimeoutError) as exc:
            with self._lock:
                self._status.update(state="error", error=f"Stockfish stopped during scan: {exc}")
        finally:
            if eng is not None:
                try:
                    eng.quit()
                except (chess.engine.EngineError, chess.engine.EngineTerminatedError, OSError, TimeoutError):
                    pass
                eng.close()


# ----------------------------------------------------------------- building Exercise cards
def attach_blunder_refutation(blunder_node, ucis, max_plies=REFUTATION_PLIES, first_comment=""):
    """Replace `blunder_node`'s continuation with up to `max_plies` legal UCI moves."""
    blunder_node.children = []
    b = chess.Board(blunder_node.fen)
    cur = blunder_node
    for idx, u in enumerate((ucis or ())[:max_plies]):
        try:
            mv = chess.Move.from_uci(str(u or "").strip())
            if mv not in b.legal_moves:
                break
        except ValueError:
            break
        san = b.san(mv)
        b.push(mv)
        node = ex_mod.MoveNode(
            uci=mv.uci(), san=san, fen=b.fen(),
            comment=first_comment if idx == 0 else "",
            nags=(), parent=cur, ply_from_start=cur.ply_from_start + 1, is_mainline=False,
        )
        cur.children.append(node)
        cur = node
    return len(blunder_node.children) > 0


def _build_blunder_card(game, blunder, username, rep_index=None, is_new=False, refutation_pv=None):
    """Build one Exercise card for a single Lichess blunder, or None if invalid/in-book."""
    gid = game.get("id") or ""
    ucis = (game.get("m") or "").split()
    try:
        ply = int(blunder.get("ply") or 0)
    except (TypeError, ValueError):
        return None
    if not gid or ply < 1 or ply > len(ucis):
        return None

    board = chess.Board()
    last_move = None
    for u in ucis[: ply - 1]:
        try:
            mv = chess.Move.from_uci(u)
            if mv not in board.legal_moves:
                return None
            board.push(mv)
            last_move = u
        except ValueError:
            return None

    side = "White" if board.turn == chess.WHITE else "Black"
    expected_side = "White" if game.get("c") == "w" else "Black"
    if side != expected_side:
        return None
    if _in_repertoire(board, rep_index, side):
        return None
    if _is_already_lost(blunder.get("eb"), side):
        return None

    best_uci = str(blunder.get("best") or "").strip()
    played_uci = str(blunder.get("played") or ucis[ply - 1]).strip()
    if not best_uci or best_uci == played_uci:
        return None
    try:
        best_mv = chess.Move.from_uci(best_uci)
        played_mv = chess.Move.from_uci(played_uci)
    except ValueError:
        return None
    if best_mv not in board.legal_moves or played_mv not in board.legal_moves:
        return None

    pos_fen = board.fen()
    move_num = board.fullmove_number
    # Evals on the card read from your side: + is good for you
    eval_txt = eval_change_text(blunder.get("eb"), blunder.get("ea"), side)
    best_eval = format_eval_short(blunder.get("eb"), side)

    # Build mainline from PV (best_uci + follow-up plies)
    root = ex_mod.MoveNode(
        uci="", san="", fen=pos_fen, comment="", nags=(), ply_from_start=0, is_mainline=True,
    )
    pv = [u for u in (blunder.get("pv") or [best_uci]) if u]
    if not pv or pv[0] != best_uci:
        pv = [best_uci]
    b_pv = board.copy(stack=False)
    cur = root
    for idx, u in enumerate(pv[:MAX_PV_PLIES]):
        try:
            mv = chess.Move.from_uci(u)
            if mv not in b_pv.legal_moves:
                break
        except ValueError:
            break
        san = b_pv.san(mv)
        b_pv.push(mv)
        comment = ""
        if idx == 0:
            # The move list and note label already name the move; the note adds what it's worth
            comment = f"Best move: {best_eval} for you." if best_eval else "Best move."
        node = ex_mod.MoveNode(
            uci=u, san=san, fen=b_pv.fen(), comment=comment,
            nags=(1,) if idx == 0 else (), parent=cur, ply_from_start=idx + 1, is_mainline=True,
        )
        cur.children.append(node)
        cur = node
    if not root.children:
        return None

    # Attach the game blunder as an annotated `??` sideline right under root, plus a short
    # refutation continuation (engine PV when known, otherwise the game's next few plies until
    # Stockfish upgrades it on first view).
    b_bl = board.copy(stack=False)
    blunder_san = b_bl.san(played_mv)
    b_bl.push(played_mv)
    prefix = f"{move_num}. " if side == "White" else f"{move_num}… "
    blunder_label = f"{prefix}{blunder_san}"
    blunder_comment = f"Played in your game: {blunder_label}??" + (f" ({eval_txt})." if eval_txt else ".")
    blunder_node = ex_mod.MoveNode(
        uci=played_uci, san=blunder_san, fen=b_bl.fen(), comment=blunder_comment,
        nags=(4,), parent=root, ply_from_start=1, is_mainline=False,
    )
    bl_ref = blunder.get("refutation")
    if isinstance(bl_ref, list) and bl_ref:
        attach_blunder_refutation(blunder_node, bl_ref)
        has_refutation = True
    elif refutation_pv is not None:
        attach_blunder_refutation(blunder_node, refutation_pv)
        has_refutation = True
    elif b_bl.is_game_over():
        has_refutation = True
    else:
        game_tail = ucis[ply : ply + REFUTATION_PLIES]
        if game_tail:
            attach_blunder_refutation(blunder_node, game_tail, first_comment="Game continued.")
        has_refutation = False
    root.children.append(blunder_node)

    # Metadata: phase chapter, sub-category, situation tag, date, opponent, speed, Lichess URL
    phase, subphase = classify_phase(board)
    situation = classify_situation(blunder.get("eb"), blunder.get("ea"), side)
    ts_s = (game.get("t") or 0) / 1000.0
    if ts_s > 0:
        dt = datetime.fromtimestamp(ts_s, tz=UTC).astimezone()
        date_str = dt.strftime("%Y-%m-%d")
    else:
        date_str = ""
    speed = str(game.get("s") or "").capitalize()
    opp = str(game.get("opp") or "Opponent")
    me = username or "You"
    white = me if side == "White" else opp
    black = opp if side == "White" else me
    speed_part = f"{speed.lower()} " if speed else ""
    date_part = f" ({date_str})" if date_str else ""
    move_label = f"move {move_num}"
    prompt = f"In your {speed_part}game vs {opp}{date_part}, you blundered on {move_label}. Find a better move."
    lichess_url = f"https://lichess.org/{gid}#{ply}"
    card_id = f"blunder:{gid}:{ply}"

    return ex_mod.Exercise(
        id=card_id,
        db_name=BLUNDER_DB,
        db_label=BLUNDER_LABEL,
        game_index=0,
        order_index=0,
        event=phase,
        site=lichess_url,
        ref=f"move {move_num}{'' if side == 'White' else '…'}",
        white=white,
        black=black,
        date=date_str,
        fen=pos_fen,
        fen4=ex_mod.fen4_key(pos_fen),
        side=side,
        last_move=last_move,
        prompt=prompt,
        marker_label="",
        root=root,
        mainline_plies=1,
        solver_moves=1,
        is_new=is_new,
        game_id="",
        source_label="",
        single_move=True,
        blunder_uci=played_uci,
        blunder_san=blunder_label,
        blunder_eval=eval_txt,
        blunder_phase=phase,
        blunder_subphase=subphase,
        blunder_situation=situation,
        blunder_has_refutation=has_refutation,
        lichess_url=lichess_url,
    )


def build_blunder_cards(games, store, username, speeds, months, rep_index=None, new_ids=(), now_ms=None, threshold=0):
    """Build Exercise cards for all eligible Lichess blunders grouped by phase (Opening/Middlegame/Endgame).

    Within each phase, games with blunders are numbered newest-first as 1, 2, 3... and blunders within
    that game & phase as 1, 2, 3..., giving compact refs like "3-2" for both list and grid views.
    """
    elig = _eligible_games(games, speeds, months, now_ms=now_ms)
    dismissed = store.dismissed_set()
    by_phase = {ph: [] for ph in PHASE_ORDER}
    seen = set()
    phase_game_counts = {}
    for g in elig:
        gid = g.get("id") or ""
        if not gid:
            continue
        if g.get("analyzed"):
            bl_list = g.get("blunders") or ()
        elif store.is_scanned(gid):
            bl_list = store.scanned_blunders(gid)
        else:
            continue
        game_by_phase = {}
        for bl in sorted(bl_list, key=lambda b: int(b.get("ply") or 0)):
            if bl.get("drop", 20) < threshold:
                continue
            cid = f"blunder:{gid}:{bl.get('ply')}"
            if cid in dismissed or cid in seen:
                continue
            card = _build_blunder_card(
                g, bl, username, rep_index=rep_index, is_new=cid in new_ids,
                refutation_pv=store.refutation(cid),
            )
            if card is not None:
                seen.add(cid)
                game_by_phase.setdefault(card.event, []).append(card)
        for ph, ph_cards in game_by_phase.items():
            g_num = phase_game_counts.get(ph, 0) + 1
            phase_game_counts[ph] = g_num
            for b_idx, card in enumerate(ph_cards, start=1):
                card.ref = f"{g_num}-{b_idx}"
                by_phase.setdefault(ph, []).append(card)
    cards = []
    for ph in PHASE_ORDER:
        cards.extend(by_phase.get(ph, ()))
    for i, card in enumerate(cards):
        card.order_index = i
    return cards
