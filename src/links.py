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


def _find_transposition(board, side, repertoire, db_moves_fn=None):
    """Find a 1-ply forced or 2-ply conditional way for `side` to transpose back into prepared lines.

    `board` is the position after an opponent move (so it is `side`'s turn to move).
    - 1-ply forced: `side` has a legal move landing directly in `repertoire.through[side]`.
    - 2-ply conditional: one of `side`'s top DB replies leads to opponent replies where at least one
      lands in `repertoire.through[side]`; returns the combined share of opponent replies that transpose
      so the UI can suppress gap warnings only when `share >= 0.70`.
    """
    through = repertoire.through[side]
    if not through:
        return None
    db_counts = dict(db_moves_fn(board)) if db_moves_fn is not None else {}

    # 1-ply forced transposition: side controls this move, so the opponent cannot stop it.
    best_1 = None  # (db_count, line_count, move, lines)
    for r1 in board.legal_moves:
        board.push(r1)
        lines = through.get(_key(board))
        board.pop()
        if lines:
            score = (db_counts.get(r1.uci(), 0), len(lines))
            if best_1 is None or score > best_1[0]:
                best_1 = (score, r1, lines)
    if best_1 is not None:
        _, r1, lines = best_1
        return {"san": [board.san(r1)], "uci": [r1.uci()], "forced": True, "share": 1.0, "lines": lines}

    if db_moves_fn is None:
        return None

    # 2-ply conditional transposition: check top 6 DB moves for `side`, then opponent replies.
    top_r1 = db_moves_fn(board)[:6]
    best_2 = None  # (share, n1, top_n2, san1, uci1, san2, uci2, lines)
    for uci1, n1 in top_r1:
        try:
            r1 = board.parse_uci(uci1)
        except ValueError:
            continue
        san1 = board.san(r1)
        board.push(r1)
        opp_moves = db_moves_fn(board)
        total_opp = sum(n for _, n in opp_moves)
        covered_n = 0
        top_r2 = None  # (n2, san2, uci2, lines)
        if total_opp > 0:
            for uci2, n2 in opp_moves:
                try:
                    r2 = board.parse_uci(uci2)
                except ValueError:
                    continue
                san2 = board.san(r2)
                board.push(r2)
                k2 = _key(board)
                lines2 = through.get(k2) if k2 in repertoire.moves[side] else None
                board.pop()
                if lines2:
                    covered_n += n2
                    if top_r2 is None or n2 > top_r2[0]:
                        top_r2 = (n2, san2, uci2, lines2)
        board.pop()
        if top_r2 is not None and covered_n > 0:
            share = covered_n / total_opp
            cand = ((share, n1, top_r2[0]), san1, uci1, top_r2[1], top_r2[2], share, top_r2[3])
            if best_2 is None or cand[0] > best_2[0]:
                best_2 = cand
    if best_2 is not None:
        _, san1, uci1, san2, uci2, share, lines2 = best_2
        return {
            "san": [san1, san2],
            "uci": [uci1, uci2],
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
    turn_is_white = board.turn == chess.WHITE
    out = {side: {"lines": repertoire.through[side].get(here, []), "moves": {}, "via": {}} for side in SIDES}
    for move in board.legal_moves:
        uci = move.uci()
        board.push(move)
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
                trans = _find_transposition(board, side, repertoire, db_moves_fn)
                if trans is not None:
                    out[side]["via"][uci] = trans
        board.pop()
    if games is not None:
        for side, played in games.from_position(here, since).items():
            for uci, result in played.items():
                out[side]["moves"].setdefault(uci, {"lines": []})["you"] = result
    return out


def mark_tree(nodes, board, repertoire, db_moves_fn=None):
    """Adds to each move of an Explorer tree the sides whose lines reach the position after it,
    along with line ids, whether a reply is ready, and any 1–2 ply transposition back into book."""
    parent_key = _key(board)
    parent_turn_white = board.turn == chess.WHITE
    for node in nodes:
        board.push_uci(node["uci"])
        key = _key(board)
        node["book"] = [side for side in SIDES if key in repertoire.through[side]]
        node["lines"] = {side: repertoire.through[side][key] for side in SIDES if key in repertoire.through[side]}
        node["ready"] = [side for side in SIDES if key in repertoire.moves[side]]
        via = {}
        for side in SIDES:
            if (
                parent_key in repertoire.through[side]
                and (parent_turn_white != (side == "White"))
                and key not in repertoire.moves[side]
            ):
                trans = _find_transposition(board, side, repertoire, db_moves_fn)
                if trans is not None:
                    via[side] = trans
        if via:
            node["via"] = via
        mark_tree(node["kids"], board, repertoire, db_moves_fn)
        board.pop()


def since(months, now_ms):
    """The start of the period your Lichess results are counted from (as on the Openings page)."""
    return lichess.window_start_ms(months, now_ms)
