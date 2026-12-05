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


def load_games_pgn_file(pgn_path, db_name=None, issues=None):
    if db_name is None:
        db_name = os.path.splitext(os.path.basename(pgn_path))[0]
    with open(pgn_path, encoding="utf-8", errors="replace") as f:
        text = f.read()
    return load_games_pgn_text(text, db_name=db_name, issues=issues)


# ----------------------------------------------------------------- attempt history
RESULT_KINDS = ("first", "second", "missed")


def summarize_results(results):
    """Counts and match rate for one attempt's per-move results."""
    first = sum(1 for r in results if r.get("result") == "first")
    second = sum(1 for r in results if r.get("result") == "second")
    missed = sum(1 for r in results if r.get("result") == "missed")
    guessed = first + second + missed
    return {
        "guessed": guessed,
        "first": first,
        "second": second,
        "missed": missed,
        "match_pct": round(100.0 * first / guessed, 1) if guessed else 0.0,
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
            if kind in RESULT_KINDS:
                clean.append({"ply": ply, "result": kind})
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

    def summary(self, game_id):
        """Attempts, best and last match rate for one game (None values if never played)."""
        attempts = self.data.get(game_id) or []
        if not attempts:
            return {"attempts": 0, "best_pct": None, "last_pct": None, "last_played": None}
        best = max(attempts, key=lambda a: (a.get("match_pct", 0), a.get("guessed", 0)))
        last = attempts[-1]
        return {
            "attempts": len(attempts),
            "best_pct": best.get("match_pct"),
            "best_side": best.get("side"),
            "last_pct": last.get("match_pct"),
            "last_played": last.get("ts"),
        }
