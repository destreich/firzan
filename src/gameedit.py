"""Reading and changing one game inside a book's PGN file (the Games page and the book editor).

A change is made to the game as python-chess reads it, and only that game's text is written again: the
rest of the file stays as it was, letter for letter. What the page doesn't show (clock times, a side
line it can't follow) stays in the game too.

The page names a move by its path: which child to take at each step from the start, counting only
the children it was sent.

In an exercise book, `marks` is the pattern of the words that mark where an exercise starts
("DIAGRAM POSITION (4)"). The page gets them as `start` on the move, apart from its note.
"""

import functools
import hashlib
import io
import re
import uuid

import chess
import chess.pgn

import common
import exercises
import games

QUALITY = {1, 2, 3, 4, 5, 6}
MAX_NOTE = 20_000
MAX_TAGS = 100
# What the app or the moves decide: a change to the tags leaves these as they are
FIXED_TAGS = ("SetUp", "FEN", "PlyCount", games.ID_TAG)
_TAG_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_+#=:-]{0,59}")
NEW_MARK = "DIAGRAM POSITION"
_NUMBER = re.compile(r"(?=.*\d)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?")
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


def _words(node):
    return games.COMMAND_RE.sub("", common.pgn_comment(node))


def tree(game, marks=None):
    """The game for the page: every move with its position, note, marks, arrows and legal moves."""
    count = [0]
    starts = {id(n): marked for n, marked in exercises.exercise_starts(game, marks)} if marks else {}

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
        if id(node) in starts:
            marked = starts[id(node)]
            data["start"] = {"id": exercises.own_id(node, marked), "marked": marked, "number": ""}
            if marked:
                label, data["comment"] = exercises.parse_marker_comment(_words(node), marks)
                data["start"]["number"] = exercises.extract_marker_number(label)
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


def _mark_of(node, marks):
    """The words that mark the start of an exercise in a move's comment, with its number."""
    found = marks and marks.search(_words(node))
    if not found:
        return ""
    number = exercises.extract_marker_number(exercises.parse_marker_comment(_words(node), marks)[0])
    return found[0] + (f" ({number})" if number else "")


def _note(node, text, mark=""):
    """Put your words in a move's note, leaving the commands in it ([%clk ...], arrows) alone."""
    text = str(text or "").replace("\r\n", "\n").strip()[:MAX_NOTE]
    # A brace would end the note early. A line break is a blank line in the file, as SCID has it:
    # single ones are where a long line was wrapped.
    text = re.sub(r"\n+", "\n\n", text.replace("{", "(").replace("}", ")"))
    if mark:
        text = f"{mark} --\n\n{text}" if text else mark   # the dashes keep a number in the note out of the mark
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


def new_id():
    return f"ex:{uuid.uuid4().hex[:16]}"


def _start(game, node, marks):
    """Start an exercise after this move, or no longer. The id goes with it: from the whole game to its
    first mark, and back when the last mark goes."""
    starts = exercises.exercise_starts(game, marks)
    words = exercises.parse_marker_comment(_words(node), marks)[1]
    if _mark_of(node, marks):
        kept = exercises.own_id(node, True)
        exercises.set_own_id(node, True, "")
        _note(node, words)
        if len(starts) == 1:
            exercises.set_own_id(game, False, kept)
        return
    if not marks.search(NEW_MARK):
        raise ValueError(f"The marker pattern in Settings doesn't recognise {NEW_MARK}, "
                         "so an exercise can't start here")
    whole = not starts[0][1]
    ex_id = exercises.own_id(game, False) if whole else ""
    if whole:
        exercises.set_own_id(game, False, "")
    _note(node, words, NEW_MARK)
    exercises.set_own_id(node, True, ex_id or new_id())


_WRONG_POSITIONS = (
    (chess.STATUS_MISSING_KING, "Each side needs a king"),
    (chess.STATUS_TOO_MANY_KINGS, "Each side can have only one king"),
    (chess.STATUS_PAWNS_ON_BACKRANK, "A pawn can't be on the first or last rank"),
    (chess.STATUS_OPPOSITE_CHECK, "The side that isn't to move is in check"),
)


def position(fen):
    """A set-up position; ValueError says what is wrong with it."""
    try:
        board = chess.Board(str(fen or "").strip())
    except ValueError:
        raise ValueError("That isn't a position") from None
    board.castling_rights = board.clean_castling_rights()
    status = board.status()
    for flag, why in _WRONG_POSITIONS:
        if status & flag:
            raise ValueError(why)
    if status & chess.STATUS_INVALID_EP_SQUARE:
        board.ep_square = None
    if not any(board.legal_moves):
        raise ValueError(f"{'White' if board.turn else 'Black'} has no legal move there")
    return board


def _set_up(old, fen):
    """The same game from another position, with the moves that are still possible."""
    new = chess.pgn.Game()
    new.headers = old.headers.copy()
    new.setup(position(fen))
    new.comments = old.comments
    todo = [(old, new)]
    while todo:
        source, target = todo.pop()
        legal = target.board().legal_moves
        for child in source.variations:
            if child.move in legal:
                copy = target.add_variation(child.move, nags=child.nags)
                copy.comments, copy.starting_comments = child.comments, child.starting_comments
                todo.append((child, copy))
    return new


def change(game, op, marks=None):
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
        return game, path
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
        _note(node, op.get("text"), _mark_of(node, marks))
    elif kind == "tags":
        _tags(game, op.get("tags"))
    elif kind == "set":   # some of the tags; the others stay
        given = {str(k): v for k, v in (op.get("tags") or {}).items()}
        _tags(game, list({**dict(game.headers.items()), **given}.items()))
    elif kind == "setup":
        game = node = _set_up(game, op.get("fen"))
    elif kind == "number" and _mark_of(node, marks):
        number = str(op.get("number") or "").strip()
        if number and not _NUMBER.fullmatch(number):
            raise ValueError("A number is like 4, 12a or 12-3")
        label, words = exercises.parse_marker_comment(_words(node), marks)
        mark = marks.search(_words(node))[0]
        _note(node, words, f"{mark} ({number})" if number else mark)
    elif node.parent is None:
        raise ValueError("Choose a move first")
    elif kind == "start" and marks:
        _start(game, node, marks)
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
    return game, path_of(node)


def edit_text(text, index, base, game_id, op, marks=None):
    """Change game number `index` (from 1) of a file's text. Returns (new text, the game's new text,
    the path to show). In an exercise book every start gets an id of its own; otherwise the game gets
    `game_id`, if there is one."""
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
    game, path = change(game, op, marks)
    if game.errors:
        raise ValueError("That has a move that isn't possible")
    if "PlyCount" in game.headers:
        game.headers["PlyCount"] = str(game.end().ply())
    if marks:
        for node, marked in exercises.exercise_starts(game, marks):
            if not exercises.own_id(node, marked):
                exercises.set_own_id(node, marked, new_id())
    elif game_id:
        game.headers[games.ID_TAG] = game_id   # its history stays with it, whatever its moves become
    new = write(game)
    return text[:start] + new + text[end:], new, path
