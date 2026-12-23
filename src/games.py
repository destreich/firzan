"""Master games for guess-the-move: parsing SCID game collections and keeping attempt history.

Each game in a collection becomes one MasterGame: its headers plus the whole move tree (main line,
the annotator's side lines and comments) as exercises.MoveNode objects. Arrow and square-highlight
tags ([%cal ...], [%csl ...]) are removed from comment text.

Guessing is practice, not spaced repetition: attempts are kept in their own small JSON file and
never touch FSRS or the review log. Moves you miss do: each becomes a card in the "Game
mistakes" book (see MissedMoves), drilled and scheduled like any other exercise.
"""
import functools
import hashlib
import io
import json
import os
import re
import time
from collections import Counter
from dataclasses import dataclass, field

import chess
import chess.pgn
import chess.polyglot

import common
import exercises as ex_mod
import links
import opening_names

NAMED_PLIES = 36   # no opening in the list has more

# Lichess/ChessBase-style embedded commands such as [%cal Gf3e5] or [%csl Rd7]
COMMAND_RE = re.compile(r"\[%[^\]]*\]")
_LICHESS_GAME_RE = re.compile(r"lichess\.org/(?:game/)?([A-Za-z0-9]{8})")


def clean_comment(text):
    """Comment text without embedded [%...] commands, with SCID's soft line-wraps unwrapped."""
    return ex_mod._unwrap_comment(COMMAND_RE.sub("", text or ""))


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
    line_changed: bool = False    # no longer the moves its id was made from
    mine: bool = False            # one of your own games ("My games" in the library)
    my_side: str = ""             # "White" or "Black" in those, when your name is known
    tags: dict = field(default_factory=dict)  # every PGN tag it has

    @property
    def players(self):
        if self.white and self.black:
            return f"{self.white} – {self.black}"
        return self.white or self.black or ""

    @property
    def year(self):
        m = re.match(r"(\d{4})", self.date or "")
        return m.group(1) if m else ""

    @functools.cached_property
    def opening(self):
        """(ECO code, name) of the last named position of the main line, or None."""
        board, keys, node = chess.Board(self.root.fen), [], self.root.mainline_child
        while node is not None and len(keys) < NAMED_PLIES:
            board.push_uci(node.uci)
            keys.append(chess.polyglot.zobrist_hash(board))
            node = node.mainline_child
        return opening_names.latest(keys)


def _build_tree(game):
    """The whole game as a MoveNode tree. Main-line nodes have is_mainline=True; every node in a
    side line (and its sub-lines) has is_mainline=False, as in the exercise trees."""
    start_board = game.board()
    root = ex_mod.MoveNode(
        uci="",
        san="",
        fen=start_board.fen(),
        comment=clean_comment(common.pgn_comment(game)),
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
                comment=clean_comment(common.pgn_comment(child)),
                nags=tuple(sorted(child.nags)),
                parent=parent,
                ply_from_start=parent.ply_from_start + 1,
                is_mainline=on_main and idx == 0,
            )
            parent.children.append(node)
            _populate(child, node, next_board, node.is_mainline)

    _populate(game, root, start_board.copy(stack=False), True)
    return root, counts["sidelines"]


# A game changed in the app carries its id in this tag, since its moves no longer give it
ID_TAG = ex_mod.ID_TAG
_ID_RE = re.compile(r"game:[0-9a-f]{16}(~\d+)?")


def line_key(root):
    """Short key of a game's main line, to tell whether it's still the one that was played."""
    ucis, cur = [], root.mainline_child
    while cur is not None:
        ucis.append(cur.uci)
        cur = cur.mainline_child
    return hashlib.sha1(" ".join(ucis).encode()).hexdigest()[:12]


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
    if not mainline and not game.headers.get(ID_TAG):
        return None   # one made in the app is kept: its moves are still to come

    h = game.headers
    white = ex_mod._clean_header(h.get("White"))
    black = ex_mod._clean_header(h.get("Black"))
    date = ex_mod._clean_date(h.get("Date"))
    game_id = make_game_id(db_name, white, black, date, [n.uci for n in mainline])
    own_id = h.get(ID_TAG) or ""
    unchanged = own_id.split("~")[0] in ("", game_id)
    if _ID_RE.fullmatch(own_id):
        game_id = own_id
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
        line_changed=not unchanged,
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
        tags=dict(h.items()),
    )


# ----------------------------------------------------------------- missed moves as exercise cards
# Games page filters (the list itself is filtered and sorted in the browser)
GAME_FILTER_STATUSES = ("all", "unplayed", "played", "improve")
GAME_FILTER_ORDERS = ("collection", "oldest", "newest", "shortest", "annotated", "lowest", "stale", "random")

MASTER_CHAPTER = "Master games"  # their chapter in the Game mistakes book


def missed_card_id(game_id, ply):
    """Stable card id for the game move at `ply`, so review history survives the books being read again."""
    return "missed:" + hashlib.sha1(f"{game_id}|{ply}".encode()).hexdigest()[:12]


class MissedMoves:
    """Game moves missed in finished guess-the-move attempts: {card_id: {game_id, ply, added}}.

    A miss is a move graded "missed" (wrong on both tries and, with an engine, not close). The
    first time the file is missing it is filled from the guess history, so earlier misses count.
    """

    def __init__(self, path, history=None):
        self.path = path
        self.data = {}
        existed = os.path.exists(path)
        try:
            with open(path, encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                self.data = {k: v for k, v in raw.items() if isinstance(v, dict) and v.get("game_id")}
        except (OSError, ValueError):
            pass
        if not existed and history is not None:
            for game_id, attempt in history.all_attempts():
                self._add(game_id, attempt.get("results"), attempt.get("ts") or time.time())
            if self.data:
                self._save()

    def _add(self, game_id, results, now):
        added = []
        for r in results or ():
            if not isinstance(r, dict) or r.get("result") != "missed":
                continue
            try:
                ply = int(r.get("ply"))
            except (TypeError, ValueError):
                continue
            if ply < 1:
                continue
            card_id = missed_card_id(game_id, ply)
            if card_id not in self.data:
                self.data[card_id] = {"game_id": game_id, "ply": ply, "added": now}
                added.append(card_id)
        return added

    def _save(self):
        if not hasattr(self, "ledger"):
            common.atomic_write_json(self.path, self.data)

    def add_attempt(self, game_id, results, now=None):
        """Add the misses of one finished attempt; returns the ids of new cards."""
        added = self._add(game_id, results, now if now is not None else time.time())
        if added:
            self._save()
        return added

    def unmarked(self, game_id):
        """Cards of a game that don't say yet which move they are about, only its number."""
        return [e for e in self.data.values() if e.get("game_id") == game_id and not e.get("move")]

    def mark(self, game):
        """Write down which moves a game's cards are about, before its moves change."""
        nodes, cur = {}, game.root.mainline_child
        while cur is not None:
            nodes[cur.ply_from_start] = cur
            cur = cur.mainline_child
        for entry in self.unmarked(game.id):
            node = nodes.get(entry.get("ply"))
            if node is not None:
                entry["move"] = missed_move(node)
        self._save()

    def remove(self, card_id):
        """Remove one missed-move card permanently; returns True if it existed."""
        if card_id not in self.data:
            return False
        del self.data[card_id]
        self._save()
        return True

    def build_cards(self, games_by_id, new_ids=(), rep_index=None):
        """The cards as exercises, in collection, game and move order. Cards whose game is missing
        or no longer has that move are left out (and kept in the file, with their history), and so
        are positions where your repertoire already has you study a move."""
        found = []
        for card_id, entry in self.data.items():
            game = games_by_id.get(entry.get("game_id"))
            if game is None:
                continue
            card = build_missed_card(game, card_id, entry.get("ply"), is_new=card_id in new_ids,
                                     move=entry.get("move"))
            if card is None or card.fen4 in ((rep_index or {}).get(card.side) or ()):
                continue
            order = (game.db_label.casefold(), card.players.casefold(), game.id, int(entry["ply"]))
            found.append((order, card))
        return [card for _, card in sorted(found, key=lambda pair: pair[0])]


def _copy_side_line(node, parent):
    copy = ex_mod.MoveNode(
        uci=node.uci, san=node.san, fen=node.fen, comment=node.comment, nags=node.nags,
        parent=parent, ply_from_start=parent.ply_from_start + 1, is_mainline=False,
    )
    copy.children = [_copy_side_line(c, copy) for c in node.children]
    return copy


def missed_move(node):
    """A move and the position it was played in: what a missed-move card is about."""
    return f"{ex_mod.fen4_key(node.parent.fen)} {node.uci}"


def build_missed_card(game, card_id, ply, is_new=False, move=""):
    """One exercise for the game move at `ply`: the position before it, the game move as the only
    main-line move (with its comment) and the annotator's side lines from that position."""
    node = game.root
    try:
        ply = int(ply)
    except (TypeError, ValueError):
        return None
    while node is not None and node.ply_from_start < ply:
        node = node.mainline_child
    if node is None or node.ply_from_start != ply or node.parent is None:
        return None
    pos = node.parent
    if move and move != missed_move(node):
        return None
    board = chess.Board(pos.fen)
    side = "White" if board.turn == chess.WHITE else "Black"
    # Surname only: SCID stores "Morphy, Paul"
    player = ((game.white if side == "White" else game.black) or side).split(",")[0].strip() or side
    root = ex_mod.MoveNode(
        uci="", san="", fen=pos.fen, comment="", nags=(), ply_from_start=0, is_mainline=True,
    )
    answer = ex_mod.MoveNode(
        uci=node.uci, san=node.san, fen=node.fen, comment=node.comment, nags=node.nags,
        parent=root, ply_from_start=1, is_mainline=True,
    )
    root.children = [answer] + [_copy_side_line(c, root) for c in pos.children if not c.is_mainline]
    num = board.fullmove_number
    return ex_mod.Exercise(
        id=card_id,
        db_name=ex_mod.MISTAKES_DB,
        db_label=ex_mod.MISTAKES_LABEL,
        game_index=game.game_index,
        order_index=0,
        event=MASTER_CHAPTER,
        site=game.site,
        ref=f"move {num}{'' if side == 'White' else '…'}",
        white=game.white,
        black=game.black,
        date=game.date,
        fen=pos.fen,
        fen4=ex_mod.fen4_key(pos.fen),
        side=side,
        last_move=pos.uci or None,
        prompt=f"You missed this move in guess-the-move. Find the move {player} played.",
        marker_label="",
        root=root,
        mainline_plies=1,
        solver_moves=1,
        is_new=is_new,
        game_id=game.id,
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


# ----------------------------------------------------------------- your own games
def _name_key(name):
    """"Morphy, Paul" and "Paul Morphy" are one player."""
    return frozenset(re.findall(r"\w+", (name or "").casefold()))


def mark_my_sides(games, username=""):
    """Find you in your own games, and which side you had. You are whoever plays in most games of a
    collection, and your Lichess account."""
    by_book = {}
    for g in games:
        by_book.setdefault(g.db_name, []).append(g)
    me = {_name_key(username)} if username else set()
    for book in by_book.values():
        seen = Counter(k for g in book for k in {_name_key(g.white), _name_key(g.black)} if k)
        if len(book) > 1 and seen:
            key, n = seen.most_common(1)[0]
            if n > len(book) / 2:
                me.add(key)
    for g in games:
        white, black = _name_key(g.white) in me, _name_key(g.black) in me
        g.my_side = "White" if white and not black else "Black" if black and not white else ""


def lichess_ids(games):
    """{the id on Lichess: the game} for the games that are from there."""
    found = ((_LICHESS_GAME_RE.search(g.pgn), g) for g in games)
    return {link.group(1): g for link, g in found if link}


def played_records(games, known=()):
    """Your own games in the shape links.Games reads, leaving out the ones among `known` (the games
    fetched from Lichess), so that no game counts twice."""
    ids = {g.get("id") for g in known}
    moves = {g["m"] for g in known}
    out = []
    for g in games:
        if not g.my_side or g.result == "*" or g.root.fen != chess.STARTING_FEN:
            continue
        nodes, cur = [], g.root.mainline_child
        while cur is not None:
            nodes.append(cur.uci)
            cur = cur.mainline_child
        line, link = " ".join(nodes), _LICHESS_GAME_RE.search(g.pgn)
        if line in moves or (link and link.group(1) in ids):
            continue
        won = g.result == ("1-0" if g.my_side == "White" else "0-1")
        out.append({"m": line, "t": links.ALWAYS, "c": g.my_side[0].lower(),
                    "res": "d" if g.result == "1/2-1/2" else "w" if won else "l"})
    return out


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
        if not hasattr(self, "ledger"):
            common.atomic_write_json(self.path, self.data)
        return attempt

    def last(self, game_id):
        """The latest finished attempt at a game (a copy), or None."""
        attempts = self.data.get(game_id) or []
        last = attempts[-1] if attempts else None
        return dict(last) if isinstance(last, dict) else None

    def clear_game(self, game_id):
        """Delete all saved attempts for one game; returns True if anything was removed."""
        if game_id not in self.data:
            return False
        del self.data[game_id]
        if not hasattr(self, "ledger"):
            common.atomic_write_json(self.path, self.data)
        return True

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
