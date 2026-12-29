"""What your training says about a position on the Explorer page: the repertoire lines that go through
it, the replies you've prepared, and how your own games went from there.

Lines are given as ids. The page looks up their memory in the opening cards it already has, so its
figures are always the ones on the Openings page.
"""
import bisect
import threading
from array import array

import chess

import lichess

SIDES = ("White", "Black")
ALWAYS = 1 << 62   # the time of a game that counts whatever the period
MIN_TWO_PLY_SAMPLES = 5  # ignore tiny filtered sidelines when estimating 2-ply transposition share


def _key(board):
    """A position whatever the move order, as python-chess compares them for repetitions."""
    return hash(board._transposition_key())


class Repertoire:
    """Both sides' lines by position."""

    def __init__(self, lines):
        self.through = {side: {} for side in SIDES}   # position -> [line id], in book order
        self.moves = {side: {} for side in SIDES}     # position -> {uci}: what the lines play there
        step_cache = {}   # (tkey, uci) -> next_tkey: avoids replaying shared opening prefixes
        move_cache = {}
        start_cache = {}  # fen -> tkey
        for ln in sorted(lines, key=lambda x: (x.db_name, x.order_index)):
            if ln.side not in SIDES:
                continue
            through, moves = self.through[ln.side], self.moves[ln.side]
            nodes = ln.mainline_nodes()
            tkey = start_cache.get(ln.fen)
            board = None
            if tkey is None:
                board = chess.Board(ln.fen)
                tkey = board._transposition_key()
                start_cache[ln.fen] = tkey
            hkey = hash(tkey)
            seen = {hkey: None}
            for idx, node in enumerate(nodes):
                uci = node.uci
                moves.setdefault(hkey, set()).add(uci)
                nxt = step_cache.get((tkey, uci)) if board is None else None
                if nxt is None:
                    if board is None:
                        board = chess.Board(ln.fen)
                        for prev in nodes[:idx]:
                            board.push(move_cache[prev.uci])
                    mv = move_cache.get(uci)
                    if mv is not None and board.is_legal(mv):
                        board.push(mv)
                    else:
                        mv = board.parse_uci(uci)
                        move_cache[uci] = mv
                        board.push(mv)
                    nxt = board._transposition_key()
                    step_cache[(tkey, uci)] = nxt
                tkey = nxt
                hkey = hash(tkey)
                seen[hkey] = None
            for key in seen:
                through.setdefault(key, []).append(ln.id)


class Games:
    """Your own games by position: every position of every game, sorted, in a few plain arrays
    (some 25 bytes a position)."""

    def __init__(self, games):
        self.moves = [g["m"].split() for g in games]
        self.info = [(g.get("t", 0), g.get("c"), g.get("res")) for g in games]
        rows = []
        start_tkey = chess.Board()._transposition_key()
        step_cache = {}   # (tkey, uci) -> next_tkey across shared openings/transpositions
        move_cache = {}
        for i, moves in enumerate(self.moves):
            tkey, board, seen = start_tkey, None, set()
            for ply, uci in enumerate(moves):
                nxt = step_cache.get((tkey, uci)) if board is None else None
                if nxt is None:
                    if board is None:
                        board = chess.Board()
                        for prev in moves[:ply]:
                            board.push(move_cache[prev])
                    try:
                        board.push_uci(uci)
                    except ValueError:
                        break
                    if uci not in move_cache:
                        move_cache[uci] = chess.Move.from_uci(uci)
                    nxt = board._transposition_key()
                    if ply < 30:
                        step_cache[(tkey, uci)] = nxt
                if tkey not in seen:   # a game that repeats a position counts once, as in a database
                    seen.add(tkey)
                    rows.append((hash(tkey), i, ply))
                tkey = nxt
        rows.sort()
        self.keys = array("q", (r[0] for r in rows))
        self.game = array("i", (r[1] for r in rows))
        self.ply = array("h", (r[2] for r in rows))

    def from_position(self, key, since=0):
        """{"White": {uci: [won, drawn, lost]}, "Black": ...}: what was played there in the games you
        had each colour in, and how they ended for you."""
        out = {side: {} for side in SIDES}
        for at in range(bisect.bisect_left(self.keys, key), bisect.bisect_right(self.keys, key)):
            i = self.game[at]
            t, colour, result = self.info[i]
            if t >= since and colour in ("w", "b"):
                row = out["White" if colour == "w" else "Black"].setdefault(self.moves[i][self.ply[at]], [0, 0, 0])
                row[{"w": 0, "l": 2}.get(result, 1)] += 1
        return out


class Links:
    """Builds the two indexes when they're first needed, and again when the lines or games change."""

    def __init__(self):
        # Independent locks so building the larger Games index never blocks Repertoire/tree lookups
        self._locks = {"repertoire": threading.Lock(), "games": threading.Lock()}
        self._built = {}

    def _get(self, name, version, build):
        with self._locks[name]:
            if name not in self._built or self._built[name][0] != version:
                self._built[name] = (version, build())
            return self._built[name][1]

    def repertoire(self, version, lines):
        return self._get("repertoire", version, lambda: Repertoire(lines))

    def games(self, version, load):
        return self._get("games", version, lambda: Games(load()))


def _ancestor_keys(board):
    """Transposition keys for `board` and every earlier position on its move stack."""
    keys = {_key(board)}
    if board.move_stack:
        walk = board.copy()
        while walk.move_stack:
            walk.pop()
            keys.add(_key(walk))
    return keys


def _find_transposition(board, side, repertoire, db_moves_fn=None, exclude_keys=()):
    """Find a 1-ply forced or 2-ply conditional way for `side` to transpose back into prepared lines.

    `board` is the position after an opponent move (so it is `side`'s turn to move).
    - 1-ply forced: `side` has a legal move landing directly in `repertoire.through[side]`.
    - 2-ply conditional: one of `side`'s top DB replies leads to opponent replies where at least one
      lands in `repertoire.through[side]` with a prepared move ready (`repertoire.moves[side]`); returns
      the combined share of opponent replies that transpose so the UI suppresses gap warnings only when
      `share >= 0.70`.
    """
    through = repertoire.through[side]
    if not through:
        return None
    legal = list(board.legal_moves)
    if not legal:
        return None

    # 1-ply forced transposition: side controls this move, so the opponent cannot stop it.
    hits_1 = []  # [(move, lines)]
    for r1 in legal:
        board.push(r1)
        try:
            k1 = _key(board)
            lines = through.get(k1) if k1 not in exclude_keys else None
        finally:
            board.pop()
        if lines:
            hits_1.append((r1, lines))
    if hits_1:
        if len(hits_1) == 1:
            r1, lines = hits_1[0]
        else:
            db_counts = dict(db_moves_fn(board)) if db_moves_fn is not None else {}
            r1, lines = max(hits_1, key=lambda item: (db_counts.get(item[0].uci(), 0), len(item[1])))
        return {"san": [board.san(r1)], "uci": [r1.uci()], "forced": True, "share": 1.0, "lines": lines}

    side_moves = repertoire.moves[side]
    if db_moves_fn is None or not side_moves:
        return None

    # 2-ply conditional transposition: check top 6 DB moves for `side`, then opponent replies.
    top_r1 = db_moves_fn(board)[:6]
    best_2 = None  # ((share, n1, top_n2), r1, r2, share, lines2)
    for uci1, n1 in top_r1:
        if n1 < MIN_TWO_PLY_SAMPLES:
            continue
        try:
            r1 = board.parse_uci(uci1)
        except ValueError:
            continue
        if not r1:
            continue
        board.push(r1)
        try:
            opp_moves = db_moves_fn(board)
            total_opp = sum(n for _, n in opp_moves)
            covered_n = 0
            top_r2 = None  # (n2, r2, lines2)
            if total_opp >= MIN_TWO_PLY_SAMPLES:
                for uci2, n2 in opp_moves:
                    try:
                        r2 = board.parse_uci(uci2)
                    except ValueError:
                        continue
                    if not r2:
                        continue
                    board.push(r2)
                    try:
                        k2 = _key(board)
                        lines2 = through.get(k2) if (k2 in side_moves and k2 not in exclude_keys) else None
                    finally:
                        board.pop()
                    if lines2:
                        covered_n += n2
                        if top_r2 is None or n2 > top_r2[0]:
                            top_r2 = (n2, r2, lines2)
        finally:
            board.pop()
        if top_r2 is not None and covered_n > 0:
            share = covered_n / total_opp
            cand = ((share, n1, top_r2[0]), r1, top_r2[1], share, top_r2[2])
            if best_2 is None or cand[0] > best_2[0]:
                best_2 = cand
    if best_2 is not None:
        _, r1, r2, share, lines2 = best_2
        san1 = board.san(r1)
        board.push(r1)
        try:
            san2 = board.san(r2)
        finally:
            board.pop()
        return {
            "san": [san1, san2],
            "uci": [r1.uci(), r2.uci()],
            "forced": False,
            "share": round(share, 3),
            "lines": lines2,
        }
    return None


def position(board, repertoire, games=None, since=0, db_moves=None, db_moves_fn=None):
    """For each side: the lines through a position ("lines"), and for each move that matters to you
    ("moves"): the lines it leads into, whether your lines play it from here ("direct") or get to the
    same position by another move order, whether you have a move ready after it ("ready"), and your
    own results with it ("you"). Also includes "via" for unanswered opponent replies that transpose
    back into the repertoire within 1–2 plies."""
    here = _key(board)
    ancestors = _ancestor_keys(board)
    turn_is_white = board.turn == chess.WHITE
    out = {side: {"lines": repertoire.through[side].get(here, []), "moves": {}, "via": {}} for side in SIDES}
    for move in board.legal_moves:
        uci = move.uci()
        board.push(move)
        try:
            after = _key(board)
            for side in SIDES:
                lines = repertoire.through[side].get(after)
                ready = after in repertoire.moves[side]
                if lines:
                    out[side]["moves"][uci] = {
                        "lines": lines,
                        "direct": uci in repertoire.moves[side].get(here, ()),
                        "ready": ready,
                    }
                if (
                    not ready
                    and out[side]["lines"]
                    and (turn_is_white != (side == "White"))
                    and (db_moves is None or uci in db_moves)
                ):
                    trans = _find_transposition(board, side, repertoire, db_moves_fn, exclude_keys=ancestors)
                    if trans is not None:
                        out[side]["via"][uci] = trans
        finally:
            board.pop()
    if games is not None:
        for side, played in games.from_position(here, since).items():
            for uci, result in played.items():
                out[side]["moves"].setdefault(uci, {"lines": []})["you"] = result
    return out


def mark_tree(nodes, board, repertoire, db_moves_fn=None, _ancestors=None):
    """Adds to each move of an Explorer tree the sides whose lines reach the position after it,
    along with line ids, whether a reply is ready, and any 1–2 ply transposition back into book."""
    if not nodes:
        return
    parent_key = _key(board)
    parent_fen = board.fen()
    parent_turn_white = board.turn == chess.WHITE
    ancestors = _ancestor_keys(board) if _ancestors is None else _ancestors
    for node in nodes:
        board.push_uci(node["uci"])
        try:
            key = _key(board)
            node["book"] = [side for side in SIDES if key in repertoire.through[side]]
            node["lines"] = {side: repertoire.through[side][key] for side in SIDES if key in repertoire.through[side]}
            node["ready"] = [side for side in SIDES if key in repertoire.moves[side]]
            via = {}
            unanswered = False
            for side in SIDES:
                if (
                    parent_key in repertoire.through[side]
                    and (parent_turn_white != (side == "White"))
                    and key not in repertoire.moves[side]
                ):
                    unanswered = True
                    trans = _find_transposition(board, side, repertoire, db_moves_fn, exclude_keys=ancestors)
                    if trans is not None:
                        via[side] = trans
            if unanswered:
                node["parent_fen"] = parent_fen
            if via:
                node["via"] = via
            mark_tree(node["kids"], board, repertoire, db_moves_fn, ancestors | {key})
        finally:
            board.pop()


def since(months, now_ms):
    """The start of the period your Lichess results are counted from (as on the Openings page)."""
    return lichess.window_start_ms(months, now_ms)
