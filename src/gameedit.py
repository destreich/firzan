"""Reading and changing one game inside a book's PGN file (the Games page).

A change is made to the game as python-chess reads it, and only that game's text is written again: the
rest of the file stays as it was, letter for letter. What the page doesn't show (clock times, a side
line it can't follow) stays in the game too.

The page names a move by its path: which child to take at each step from the start, counting only
the children it was sent.
"""

import functools
import hashlib
import io
import re

import chess
import chess.pgn

import common
import games

QUALITY = {1, 2, 3, 4, 5, 6}
MAX_NOTE = 20_000
MAX_TAGS = 100
# What the app or the moves decide: a change to the tags leaves these as they are
FIXED_TAGS = ("SetUp", "FEN", "PlyCount", games.ID_TAG)
_TAG_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_+#=:-]{0,59}")
_DATE = re.compile(r"(\d{4}|\?{4})(?:[-./](\d{1,2}|\?\?))?(?:[-./](\d{1,2}|\?\?))?")


def spans(text):
    """Where each game of a PGN file is, as (start, end)."""
    stream, out, start = io.StringIO(text), [], 0
    while chess.pgn.skip_game(stream):
        out.append((start, stream.tell()))
        start = stream.tell()
    return out


def stamp(raw):
    """Says which version of a game a page was looking at."""
    return hashlib.sha1(raw.encode("utf-8", "surrogateescape")).hexdigest()[:16]


def read(raw):
    game = chess.pgn.read_game(io.StringIO(raw))
    if game is None:
        raise ValueError("There is no game there any more")
    return game


def write(game):
    # No line width: wrapping would put line breaks inside the notes
    return game.accept(chess.pgn.StringExporter(columns=None)) + "\n\n"


def _shown(node, board=None):
    """The children the page is sent, in order (as games._build_tree reads them)."""
    board = board or node.board()
    return [c for c in node.variations if c.move in board.legal_moves]


def find(game, path):
    node = game
    try:
        for i in path:
            if i < 0:
                raise IndexError
            node = _shown(node)[i]
    except (IndexError, TypeError):
        raise ValueError("That move isn't in the game any more") from None
    return node


def path_of(node):
    path = []
    while node.parent is not None:
        path.append(_shown(node.parent).index(node))
        node = node.parent
    return path[::-1]


@functools.lru_cache(maxsize=8192)
def _position(fen):
    board = chess.Board(fen)
    check = chess.square_name(board.king(board.turn)) if board.is_check() else None
    return {m.uci(): board.san(m) for m in board.legal_moves}, check


def tree(game):
    """The game for the page: every move with its position, note, marks, arrows and legal moves."""
    count = [0]

    def out(node, board, ply, san="", main=True):
        fen = board.fen()
        legal, check = _position(fen)
        data = {
            "nid": count[0], "ply": ply, "uci": node.move.uci() if san else "", "san": san,
            "is_mainline": main, "fen": fen, "legal": legal, "check_sq": check,
            "turn": "w" if board.turn else "b", "fullmove": board.fullmove_number,
            "comment": games.clean_comment(common.pgn_comment(node)),
            "nags": sorted(node.nags) if san else [], "nag_text": common.format_nags(node.nags) if san else "",
            "arrows": [[chess.square_name(a.tail), chess.square_name(a.head), a.color] for a in node.arrows()],
        }
        if node.parent is not None:
            before = games.clean_comment(" ".join(node.starting_comments))
            if before:
                data["before"] = before
        count[0] += 1
        data["children"] = []
        for child in _shown(node, board):
            board.push(child.move)
            data["children"].append(out(child, board, ply + 1, legal[child.move.uci()],
                                        main and child is node.variations[0]))
            board.pop()
        return data

    return out(game, game.board(), 0)


def _note(node, text):
    """Put your words in a move's note, leaving the commands in it ([%clk ...], arrows) alone."""
    text = str(text or "").replace("\r\n", "\n").strip()[:MAX_NOTE]
    # A brace would end the note early. A line break is a blank line in the file, as SCID has it:
    # single ones are where a long line was wrapped.
    text = re.sub(r"\n+", "\n\n", text.replace("{", "(").replace("}", ")"))
    kept = [m.group(0).strip() for m in games.COMMAND_RE.finditer(common.pgn_comment(node))]
    whole = " ".join([text, *kept]).strip()
    node.comments = [whole] if whole else []


def _date(text):
    """A date as PGN has it: 2026-8-3 is 2026.08.03, and 1953 is 1953.??.??"""
    m = _DATE.fullmatch(text)
    parts = [m[1], (m[2] or "??").zfill(2), (m[3] or "??").zfill(2)] if m else []
    if not parts or any(p != "??" and not 1 <= int(p) <= most for p, most in zip(parts[1:], (12, 31), strict=True)):
        raise ValueError(f"{text} isn't a date. Write it like 2026-08-03, or only the year")
    return ".".join(parts)


def _tags(game, pairs):
    """Give the game these tags (name, value) in place of the ones it has; an empty one goes away."""
    if not isinstance(pairs, list) or len(pairs) > MAX_TAGS:
        raise ValueError("Those details can't be read")
    old, new = dict(game.headers.items()), {}
    for pair in pairs:
        name, value = (str(x).strip() for x in pair)
        value = " ".join(value.split())[:1000]
        if name in FIXED_TAGS:
            continue
        if not _TAG_NAME.fullmatch(name):
            raise ValueError(f"{name or 'Nothing'} can't be a field's name: use letters and digits, without spaces")
        if name.lower() in (n.lower() for n in new):
            raise ValueError(f"{name} is there twice")
        if name == "Date" and value and value != old.get(name):
            value = _date(value)
        if name == "Result" and value != old.get(name) and value not in ("1-0", "0-1", "1/2-1/2", "*"):
            raise ValueError("A result is 1-0, 0-1, 1/2-1/2 or *")
        if value:
            new[name] = value
    game.headers = chess.pgn.Headers({**new, **{k: old[k] for k in FIXED_TAGS if k in old}})
    for name, value in (("Event", "?"), ("Site", "?"), ("Date", "????.??.??"), ("Round", "?"),
                        ("White", "?"), ("Black", "?"), ("Result", "*")):
        game.headers.setdefault(name, value)   # every PGN has these seven


def change(game, op):
    """Make one change; returns (the game, the path of the move to show). ValueError says why not."""
    kind = op.get("type")
    if kind == "text":   # undo and redo: the game as it was
        game = read(str(op.get("text") or ""))
        path = op.get("path") or []
        while path:
            try:
                find(game, path)
                break
            except ValueError:
                path = path[:-1]
        return _checked(game), path
    node = find(game, op.get("path") or [])
    if kind == "play":
        for uci in op.get("moves") or []:
            board = node.board()
            try:
                move = chess.Move.from_uci(str(uci))
            except ValueError:
                move = None
            if move not in board.legal_moves:
                raise ValueError(f"{uci} isn't a legal move there")
            node = next((c for c in node.variations if c.move == move), None) or node.add_variation(move)
    elif kind == "note":
        _note(node, op.get("text"))
    elif kind == "tags":
        _tags(game, op.get("tags"))
    elif node.parent is None:
        raise ValueError("Choose a move first")
    elif kind == "marks":
        marks = {n for n in op.get("nags") or [] if type(n) is int and 0 < n < 256}
        if len(marks & QUALITY) > 1:
            raise ValueError("A move has one of !, ? and the like")
        node.nags = marks
    elif kind == "up":
        siblings = _shown(node.parent)
        i = siblings.index(node)
        if i:
            order, other = node.parent.variations, siblings[i - 1]
            a, b = order.index(other), order.index(node)
            order[a], order[b] = node, other
    elif kind == "delete":
        parent = node.parent
        parent.variations.remove(node)
        node = parent
    else:
        raise ValueError(f"Unknown change: {kind}")
    return _checked(game), path_of(node)


def _checked(game):
    if not _shown(game):
        raise ValueError("A game needs at least one move")
    return game


def edit_text(text, index, base, game_id, op):
    """Change game number `index` (from 1) of a file's text. Returns (new text, the game's new text,
    the path to show)."""
    places = spans(text)
    if not 1 <= index <= len(places):
        raise LookupError("moved")
    start, end = places[index - 1]
    raw = text[start:end]
    if stamp(raw) != base:
        raise LookupError("moved")
    game = read(raw)
    if game.errors:
        raise ValueError("This game has a move that can't be read, and changing it here would lose what follows it")
    game, path = change(game, op)
    if "PlyCount" in game.headers:
        game.headers["PlyCount"] = str(game.end().ply())
    game.headers[games.ID_TAG] = game_id   # its history stays with it, whatever its moves become
    new = write(game)
    return text[:start] + new + text[end:], new, path
