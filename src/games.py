"""Master games for guess-the-move: parsing SCID game collections and keeping attempt history.

Each game in a collection becomes one MasterGame: its headers plus the whole move tree (main line,
the annotator's side lines and comments) as exercises.MoveNode objects. Arrow and square-highlight
tags ([%cal ...], [%csl ...]) are removed from comment text.

Guessing is practice, not spaced repetition: attempts are kept in their own small JSON file and
never touch FSRS or the review log.
"""
import hashlib
import io
import json
import os
import re
import time
from dataclasses import dataclass

import chess
import chess.pgn

import common
import exercises as ex_mod

# Lichess/ChessBase-style embedded commands such as [%cal Gf3e5] or [%csl Rd7]
_COMMAND_RE = re.compile(r"\[%[^\]]*\]")


def clean_comment(text):
    """Comment text without embedded [%...] commands, with SCID's soft line-wraps unwrapped."""
    return ex_mod._unwrap_comment(_COMMAND_RE.sub("", text or ""))


@dataclass
class MasterGame:
    id: str
    db_name: str
    db_label: str
    game_index: int
    white: str
    black: str
    event: str
    site: str
    date: str
    result: str
    eco: str
    annotator: str
    intro_comment: str
    root: ex_mod.MoveNode
    mainline_plies: int
    comment_count: int            # main-line moves with a text comment
    sideline_count: int           # side lines branching anywhere in the tree
    pgn: str

    @property
    def players(self):
        if self.white and self.black:
            return f"{self.white} – {self.black}"
        return self.white or self.black or ""

    @property
    def year(self):
        m = re.match(r"(\d{4})", self.date or "")
        return m.group(1) if m else ""


def _build_tree(game):
    """The whole game as a MoveNode tree. Main-line nodes have is_mainline=True; every node in a
    side line (and its sub-lines) has is_mainline=False, as in the exercise trees."""
    start_board = game.board()
    root = ex_mod.MoveNode(
        uci="",
        san="",
        fen=start_board.fen(),
        comment=clean_comment(game.comment),
        nags=(),
        ply_from_start=0,
        is_mainline=True,
    )
    counts = {"sidelines": 0}

    def _populate(pgn_node, parent, board, on_main):
        for idx, child in enumerate(pgn_node.variations):
            move = child.move
            if move is None or move not in board.legal_moves:
                continue
            if idx > 0:
                counts["sidelines"] += 1
            next_board = board.copy(stack=False)
            san = board.san(move)
            next_board.push(move)
            node = ex_mod.MoveNode(
                uci=move.uci(),
                san=san,
                fen=next_board.fen(),
                comment=clean_comment(child.comment),
                nags=tuple(sorted(child.nags)),
                parent=parent,
                ply_from_start=parent.ply_from_start + 1,
                is_mainline=on_main and idx == 0,
            )
            parent.children.append(node)
            _populate(child, node, next_board, node.is_mainline)

    _populate(game, root, start_board.copy(stack=False), True)
    return root, counts["sidelines"]


def make_game_id(db_name, white, black, date, mainline_ucis):
    """Stable id from the game's content, so history survives reordering the collection."""
    key = "|".join([db_name, white, black, date, " ".join(mainline_ucis)])
    return "game:" + hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]


def parse_master_game(game, db_name, game_index, seen_ids=None):
    """One MasterGame from a python-chess Game, or None if it has no moves."""
    root, sideline_count = _build_tree(game)
    mainline = []
    cur = root.mainline_child
    while cur is not None:
        mainline.append(cur)
        cur = cur.mainline_child
    if not mainline:
        return None

    h = game.headers
    white = ex_mod._clean_header(h.get("White"))
    black = ex_mod._clean_header(h.get("Black"))
    date = ex_mod._clean_date(h.get("Date"))
    game_id = make_game_id(db_name, white, black, date, [n.uci for n in mainline])
    if seen_ids is not None:
        # Two identical games in one collection still need distinct ids
        n = seen_ids.get(game_id, 0) + 1
        seen_ids[game_id] = n
        if n > 1:
            game_id = f"{game_id}~{n}"

    result = (h.get("Result") or "*").strip()
    exporter = chess.pgn.StringExporter(headers=True, variations=True, comments=True)
    return MasterGame(
        id=game_id,
        db_name=db_name,
        db_label=common.pretty_db_name(db_name),
        game_index=game_index,
        white=white,
        black=black,
        event=ex_mod._clean_header(h.get("Event")),
        site=ex_mod._clean_header(h.get("Site")),
        date=date,
        result=result if result in ("1-0", "0-1", "1/2-1/2") else "*",
        eco=ex_mod._clean_header(h.get("ECO")),
        annotator=ex_mod._clean_header(h.get("Annotator")),
        intro_comment=root.comment,
        root=root,
        mainline_plies=len(mainline),
        comment_count=sum(1 for n in mainline if n.comment),
        sideline_count=sideline_count,
        pgn=game.accept(exporter),
    )


def load_games_pgn_text(pgn_text, db_name, issues=None):
    """All MasterGames in a PGN string, plus the number of games read."""
    stream = io.StringIO(pgn_text)
    out = []
    seen_ids = {}
    game_index = 0
    while True:
        game = chess.pgn.read_game(stream)
        if game is None:
            break
        game_index += 1
        ex_mod.record_parse_issue(issues, game, game_index)
        mg = parse_master_game(game, db_name, game_index, seen_ids=seen_ids)
        if mg is not None:
            out.append(mg)
    return out, game_index


# ----------------------------------------------------------------- where the repertoire ends
def _position_key(fen):
    """A position without the move counters, so transpositions match."""
    return " ".join(fen.split()[:4])


def build_repertoire_index(lines):
    """{"White": {position: {uci, ...}}, "Black": {...}}: every move along each repertoire line
    (yours and the replies you prepared for), keyed by the position it is played from."""
    index = {"White": {}, "Black": {}}
    for ln in lines:
        side = index.get(ln.side)
        if side is None:
            continue
        for node in ln.mainline_nodes():
            side.setdefault(_position_key(node.parent.fen), set()).add(node.uci)
    return index


def repertoire_exit(game_root, side_index, side):
    """Where `side` leaves its repertoire in a game: the first position with `side` to move whose
    game move isn't a repertoire move there (an opponent move the repertoire doesn't cover leads
    to such a position too).

    Returns None without a repertoire for that side, else {"ply": the ply of that position (None if
    the game never leaves the repertoire), "covered": your moves played from the repertoire}.
    """
    if not side_index:
        return None
    turn = "w" if side == "White" else "b"
    covered = 0
    cur = game_root
    while cur.mainline_child is not None:
        nxt = cur.mainline_child
        if cur.fen.split()[1] == turn:
            if nxt.uci not in side_index.get(_position_key(cur.fen), ()):
                return {"ply": cur.ply_from_start, "covered": covered}
            covered += 1
        cur = nxt
    return {"ply": None, "covered": covered}


# ----------------------------------------------------------------- game phases (for stats)
_PIECE_VALUES = {chess.QUEEN: 9, chess.ROOK: 5, chess.BISHOP: 3, chess.KNIGHT: 3}
OPENING_PLIES = 24        # the first 12 moves
ENDGAME_MATERIAL = 20     # queens, rooks and minor pieces on the board, both sides together


def position_phase(fen, ply):
    """"opening", "middlegame" or "endgame" for a position: the endgame once at most 20 points of
    pieces (queen 9, rook 5, bishop or knight 3) are left; before that, the opening for the first
    12 moves."""
    board = chess.Board(fen)
    material = sum(len(board.pieces(pt, color)) * v for pt, v in _PIECE_VALUES.items() for color in chess.COLORS)
    if material <= ENDGAME_MATERIAL:
        return "endgame"
    return "opening" if ply < OPENING_PLIES else "middlegame"


def mainline_fens(game_root):
    """FEN of every main-line position, by ply (0 is the start)."""
    out = [game_root.fen]
    cur = game_root.mainline_child
    while cur is not None:
        out.append(cur.fen)
        cur = cur.mainline_child
    return out


def load_games_pgn_file(pgn_path, db_name=None, issues=None):
    if db_name is None:
        db_name = os.path.splitext(os.path.basename(pgn_path))[0]
    with open(pgn_path, encoding="utf-8", errors="replace") as f:
        text = f.read()
    return load_games_pgn_text(text, db_name=db_name, issues=issues)


# ----------------------------------------------------------------- attempt history
# first / second: the game move on the first or second try. better / equal / decent: another
# move the engine prefers to the game move, rates as good, or calls a decent alternative ("try"
# says on which try).
RESULT_KINDS = ("first", "second", "better", "equal", "decent", "missed")
ENGINE_KINDS = ("better", "equal", "decent")
RESULT_POINTS = {"first": 1.0, "second": 0.5, "better": 1.0, "equal": 1.0, "decent": 0.5, "missed": 0.0}


def result_points(r):
    """Points for one move: a second-try alternative earns half of what it would on the first."""
    pts = RESULT_POINTS.get(r.get("result"), 0.0)
    if r.get("result") in ENGINE_KINDS and r.get("try") == 2:
        pts /= 2
    return pts


def summarize_results(results):
    """Counts, match rate (the game move on the first try) and score (points per move)."""
    counts = {k: sum(1 for r in results if r.get("result") == k) for k in RESULT_KINDS}
    guessed = sum(counts.values())
    points = sum(result_points(r) for r in results)
    return {
        "guessed": guessed,
        **counts,
        "match_pct": round(100.0 * counts["first"] / guessed, 1) if guessed else 0.0,
        "score_pct": round(100.0 * points / guessed, 1) if guessed else 0.0,
    }


class GuessHistory:
    """Finished guess-the-move attempts, keyed by game id: {game_id: [attempt, ...]}."""

    MAX_ATTEMPTS_PER_GAME = 50

    def __init__(self, path):
        self.path = path
        self.data = {}
        try:
            with open(path, encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                self.data = {k: v for k, v in raw.items() if isinstance(v, list)}
        except (OSError, ValueError):
            pass

    def record(self, game_id, side, start_ply, results, now=None):
        """Store one finished attempt and return it. results: [{"ply": int, "result": str}, ...]"""
        clean = []
        for r in results or ():
            try:
                ply = int(r.get("ply"))
            except (TypeError, ValueError, AttributeError):
                continue
            kind = r.get("result")
            if kind not in RESULT_KINDS:
                continue
            item = {"ply": ply, "result": kind}
            if kind in ENGINE_KINDS:
                item["try"] = 2 if r.get("try") == 2 else 1
                played = r.get("played")
                if isinstance(played, str) and played.strip():
                    item["played"] = played.strip()[:12]
                try:
                    item["loss"] = round(max(0.0, float(r.get("loss"))), 1)
                except (TypeError, ValueError):
                    pass
            clean.append(item)
        try:
            start_ply = max(0, int(start_ply or 0))
        except (TypeError, ValueError):
            start_ply = 0
        attempt = {
            "ts": now if now is not None else time.time(),
            "side": "Black" if side == "Black" else "White",
            "start_ply": start_ply,
            "results": clean,
            **summarize_results(clean),
        }
        attempts = self.data.setdefault(game_id, [])
        attempts.append(attempt)
        del attempts[:-self.MAX_ATTEMPTS_PER_GAME]
        common.atomic_write_json(self.path, self.data)
        return attempt

    def all_attempts(self):
        """Every attempt as (game_id, attempt), oldest first."""
        out = [(gid, a) for gid, attempts in self.data.items() for a in attempts if isinstance(a, dict)]
        out.sort(key=lambda p: p[1].get("ts") or 0)
        return out

    def summary(self, game_id):
        """Attempts, best and last score for one game (None values if never played).

        Scores are worked out again from each attempt's moves, so attempts saved before scoring
        existed (only first / second / missed) count the same way as new ones.
        """
        attempts = self.data.get(game_id) or []
        if not attempts:
            return {"attempts": 0, "best_pct": None, "best_match_pct": None, "last_pct": None, "last_played": None}
        scored = [(a, summarize_results(a.get("results") or [])) for a in attempts]
        best, best_s = max(scored, key=lambda p: (p[1]["score_pct"], p[1]["guessed"]))
        return {
            "attempts": len(attempts),
            "best_pct": best_s["score_pct"],
            "best_match_pct": best_s["match_pct"],
            "best_side": best.get("side"),
            "last_pct": scored[-1][1]["score_pct"],
            "last_played": attempts[-1].get("ts"),
        }
