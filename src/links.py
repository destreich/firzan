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
        for ln in sorted(lines, key=lambda x: (x.db_name, x.order_index)):
            if ln.side not in SIDES:
                continue
            through, moves = self.through[ln.side], self.moves[ln.side]
            board = chess.Board(ln.fen)
            seen = {_key(board): None}
            for node in ln.mainline_nodes():
                moves.setdefault(_key(board), set()).add(node.uci)
                board.push_uci(node.uci)
                seen[_key(board)] = None
            for key in seen:
                through.setdefault(key, []).append(ln.id)


class Games:
    """Your own games by position: every position of every game, sorted, in a few plain arrays
    (some 25 bytes a position)."""

    def __init__(self, games):
        self.moves = [g["m"].split() for g in games]
        self.info = [(g.get("t", 0), g.get("c"), g.get("res")) for g in games]
        rows = []
        for i, moves in enumerate(self.moves):
            board, seen = chess.Board(), set()
            for ply, uci in enumerate(moves):
                key = _key(board)
                try:
                    board.push_uci(uci)
                except ValueError:
                    break
                if key not in seen:   # a game that repeats a position counts once, as in a database
                    seen.add(key)
                    rows.append((key, i, ply))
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
        self._lock = threading.Lock()
        self._built = {}

    def _get(self, name, version, build):
        with self._lock:
            if name not in self._built or self._built[name][0] != version:
                self._built[name] = (version, build())
            return self._built[name][1]

    def repertoire(self, version, lines):
        return self._get("repertoire", version, lambda: Repertoire(lines))

    def games(self, version, load):
        return self._get("games", version, lambda: Games(load()))


def position(board, repertoire, games=None, since=0):
    """For each side: the lines through a position ("lines"), and for each move that matters to you
    ("moves"): the lines it leads into, whether your lines play it from here ("direct") or get to the
    same position by another move order, whether you have a move ready after it ("ready"), and your
    own results with it ("you")."""
    here = _key(board)
    out = {side: {"lines": repertoire.through[side].get(here, []), "moves": {}} for side in SIDES}
    for move in board.legal_moves:
        board.push(move)
        after = _key(board)
        board.pop()
        for side in SIDES:
            lines = repertoire.through[side].get(after)
            if lines:
                out[side]["moves"][move.uci()] = {
                    "lines": lines,
                    "direct": move.uci() in repertoire.moves[side].get(here, ()),
                    "ready": after in repertoire.moves[side],
                }
    if games is not None:
        for side, played in games.from_position(here, since).items():
            for uci, result in played.items():
                out[side]["moves"].setdefault(uci, {"lines": []})["you"] = result
    return out


def mark_tree(nodes, board, repertoire):
    """Adds to each move of an Explorer tree the sides whose lines reach the position after it."""
    for node in nodes:
        board.push_uci(node["uci"])
        key = _key(board)
        node["book"] = [side for side in SIDES if key in repertoire.through[side]]
        mark_tree(node["kids"], board, repertoire)
        board.pop()


def since(months, now_ms):
    """The start of the period your Lichess results are counted from (as on the Openings page)."""
    return lichess.window_start_ms(months, now_ms)
