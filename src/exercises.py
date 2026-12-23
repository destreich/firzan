"""Parse exported PGNs into structured chess exercises with full variation trees.

Supports:
1. Standard FEN-setup exercises (starting directly at the puzzle position).
2. Full games containing one or more position-marker comments (e.g. 'DIAGRAM POSITION',
   'DIAGRAM POSITION (4)', 'DIAGRAM POSITION 16', 'EVALUATION POSITION ...').
   Multi-diagram games are split cleanly into individual exercises, stopping each
   exercise's mainline before the next diagram marker (and skipping leaf markers
   that have no continuation moves).
"""
import hashlib
import io
import os
import re
from dataclasses import dataclass, field
from typing import Optional
from urllib.parse import quote, unquote

import chess
import chess.pgn

import common
import settings


@dataclass
class MoveNode:
    """One node in an exercise's variation tree (root has uci='', san='')."""
    uci: str
    san: str
    fen: str
    comment: str = ""
    nags: tuple = ()
    children: list = field(default_factory=list)
    parent: Optional["MoveNode"] = field(default=None, repr=False)
    ply_from_start: int = 0
    is_mainline: bool = True

    @property
    def mainline_child(self):
        if self.children and self.children[0].is_mainline:
            return self.children[0]
        return None

    @property
    def sidelines(self):
        return [c for c in self.children if not c.is_mainline]

    def find_child(self, uci):
        for child in self.children:
            if child.uci == uci:
                return child
        return None

    def move_label(self):
        """Formatted move with move number & NAGs, e.g. '13. d5!' or '6... e3!'."""
        if not self.uci or self.parent is None:
            return ""
        b = chess.Board(self.parent.fen)
        num = b.fullmove_number
        prefix = f"{num}. " if b.turn == chess.WHITE else f"{num}... "
        nag_str = common.format_nags(self.nags)
        return f"{prefix}{self.san}{nag_str}"

    def short_label(self):
        """SAN + NAGs without move number, e.g. 'd5!'."""
        if not self.uci:
            return ""
        return f"{self.san}{common.format_nags(self.nags)}"


# The virtual book of your own mistakes: Lichess blunders (blunders.py) and moves missed in
# guess-the-move (games.py). A db_name starting with "__" marks a personal card.
MISTAKES_DB = "__game_mistakes__"
MISTAKES_LABEL = "Game mistakes"

# A card's id is made from its position. Once a book is edited in the app, the ids are written in its
# file, so a card keeps its history whatever its position and moves become: in the game's tags, or
# next to the mark where the exercise starts.
ID_TAG = "TrainerId"
_TAG_ID_RE = re.compile(rf'(?m)^\[{ID_TAG} "([^"]*)"\][ \t]*(?:\r?\n|\Z)')
_MARK_ID_RE = re.compile(r"[ \t]*\[%id ([^\]\s]+)\]")


def without_ids(text):
    """PGN to add to a book: a copy of a game or an exercise is another one, with an id of its own."""
    return _MARK_ID_RE.sub("", _TAG_ID_RE.sub("", text))


def ids_in(text):
    """The ids written in a PGN file, as {id: False}: none is taken by a card yet."""
    return dict.fromkeys(map(unquote, _TAG_ID_RE.findall(text) + _MARK_ID_RE.findall(text)), False)


def own_id(node, is_marker):
    """The id an exercise has in the file, or ""."""
    if not is_marker:
        return unquote(node.headers.get(ID_TAG) or "")
    found = _MARK_ID_RE.search(common.pgn_comment(node))
    return unquote(found[1]) if found else ""


def set_own_id(node, is_marker, ex_id):
    """Write an exercise's id in its game ("" takes it out)."""
    if is_marker:
        words = _MARK_ID_RE.sub("", common.pgn_comment(node)).strip()
        node.comments = [f"{words} [%id {quote(ex_id, safe=':#~')}]".strip() if ex_id else words]
    elif ex_id:
        node.headers[ID_TAG] = quote(ex_id, safe=":#~")
    elif ID_TAG in node.headers:
        del node.headers[ID_TAG]


@dataclass
class Exercise:
    """A single drillable chess exercise extracted from a SCID database."""
    id: str
    db_name: str
    db_label: str
    game_index: int
    order_index: int
    event: str
    site: str
    ref: str
    white: str
    black: str
    date: str
    fen: str
    fen4: str
    side: str                     # "White" or "Black"
    last_move: str | None         # UCI of move leading into the diagram, if any
    prompt: str                   # Pre-move / root prompt comment (shown before solving)
    marker_label: str             # e.g. "Diagram 4", "Evaluation", or ""
    root: MoveNode
    mainline_plies: int
    solver_moves: int
    is_new: bool = False
    game_id: str = ""             # Set on missed-move cards from guess-the-move (games.py)
    single_move: bool = False     # True on Lichess blunder cards: move 1 completes & unlocks PV
    blunder_kind: str = ""        # Lichess blunder cards: "find" the win you missed, or "punish" your move
    blunder_uci: str = ""         # Lichess blunder cards: the blunder played in the game
    blunder_san: str = ""         # Formatted move label, e.g. "18. Qd2"
    blunder_eval: str = ""        # Eval swing, e.g. "+0.4 → -3.8"
    blunder_phase: str = ""       # "Opening" | "Middlegame" | "Endgame"
    blunder_subphase: str = ""    # Structural sub-category, e.g. "Rook + minor", "Queenless middlegame"
    blunder_situation: str = ""   # "Equal / sharp" | "Conversion (+2+)" | "Defense" | "Missed mate" | "Allowed mate"
    lichess_url: str = ""         # Direct link to the blunder move on Lichess
    decisive_ply: int = 0         # Ply of first solver move with decisive NAG (+- / -+) before line end

    @property
    def players(self):
        if self.white and self.black:
            return f"{self.white} – {self.black}"
        return self.white or self.black or ""

    @property
    def title(self):
        parts = []
        if self.event:
            parts.append(self.event)
        if self.ref:
            parts.append(self.ref)
        if self.players:
            parts.append(self.players)
        return " · ".join(parts) if parts else f"{self.db_label} #{self.game_index}"

    def mainline_nodes(self):
        nodes = []
        cur = self.root.mainline_child
        while cur is not None:
            nodes.append(cur)
            cur = cur.mainline_child
        return nodes

    def mainline_san(self, max_plies=None):
        """Readable mainline string with move numbers and NAGs."""
        nodes = self.mainline_nodes()
        if max_plies is not None:
            nodes = nodes[:max_plies]
        parts = []
        for i, node in enumerate(nodes):
            b = chess.Board(node.parent.fen)
            nag_str = common.format_nags(node.nags)
            if b.turn == chess.WHITE:
                parts.append(f"{b.fullmove_number}.")
            elif i == 0:
                parts.append(f"{b.fullmove_number}...")
            parts.append(f"{node.san}{nag_str}")
        return " ".join(parts)

    def to_pgn(self):
        """Serialize this exercise (starting from its position) back to clean PGN."""
        game = chess.pgn.Game()
        game.headers["Event"] = self.event or self.db_label
        game.headers["Site"] = self.ref or self.site or "?"
        if self.date:
            game.headers["Date"] = self.date
        if self.white:
            game.headers["White"] = self.white
        if self.black:
            game.headers["Black"] = self.black
        game.headers["Result"] = "*"
        game.setup(chess.Board(self.fen))
        if self.prompt:
            game.comments = [self.prompt]

        def _attach(pgn_parent, move_node):
            for child in move_node.children:
                child_pgn = pgn_parent.add_variation(
                    chess.Move.from_uci(child.uci),
                    comment=child.comment,
                    nags=set(child.nags),
                )
                _attach(child_pgn, child)

        _attach(game, self.root)
        exporter = chess.pgn.StringExporter(headers=True, variations=True, comments=True)
        return game.accept(exporter)


def _clean_header(val):
    if not val:
        return ""
    s = str(val).strip()
    if s in ("?", "??", "????.??.??", "????"):
        return ""
    return s


def _clean_date(val):
    s = _clean_header(val)
    if not s:
        return ""
    if s.endswith(".??.??"):
        return s[:4]
    return s


def fen4_key(fen):
    """First 4 fields of a FEN (pieces, turn, castling, ep) — stable across move counters."""
    parts = fen.split()
    return " ".join(parts[:4])


def make_exercise_id(db_name, fen4, occurrence=1):
    digest = hashlib.sha1(f"{db_name}|{fen4}".encode()).hexdigest()[:12]
    base = f"{db_name}:{digest}"
    return base if occurrence <= 1 else f"{base}#{occurrence}"


def compile_marker_regex(pattern=None):
    pat = (pattern or settings.DEFAULT_MARKER_PATTERN).strip()
    try:
        return re.compile(pat, re.IGNORECASE)
    except re.error:
        return re.compile(settings.DEFAULT_MARKER_PATTERN, re.IGNORECASE)


_MARKER_NUM_RE = re.compile(
    r"^\s*(?:[\(\[#]?\s*([A-Za-z0-9]+(?:-[A-Za-z0-9]+)?)\s*[\)\]]?)(?=$|\s|[:;\-–—])"
)
_SITE_PREFIX_RE = re.compile(
    r"^(?:diagram|position|exercise|puzzle|ex\.?|#)\s*(?=\d)",
    re.IGNORECASE,
)


def shorten_site(site):
    """Strip redundant leading 'diagram ' / 'exercise ' prefixes when followed by a number."""
    s = (site or "").strip()
    if not s:
        return ""
    return _SITE_PREFIX_RE.sub("", s).strip()


def extract_marker_number(marker_label):
    """Return just the numeric token from a marker label like 'Diagram 4' -> '4', or ''."""
    if not marker_label:
        return ""
    parts = marker_label.split(None, 1)
    if len(parts) == 2 and any(ch.isdigit() for ch in parts[1]):
        return parts[1].strip()
    return ""


def parse_marker_comment(comment, marker_re):
    """Extract (marker_label, remaining_prompt) from a marker comment.

    Examples:
        'DIAGRAM POSITION (4)' -> ('Diagram 4', '')
        'DIAGRAM POSITION 16'  -> ('Diagram 16', '')
        'DIAGRAM POSITION -- "Open the center"' -> ('Diagram', '"Open the center"')
        'EVALUATION POSITION - WHITE TO MOVE\\n\\n-note' -> ('Evaluation', 'WHITE TO MOVE\\n-note')
    """
    text = (comment or "").strip()
    m = marker_re.search(text)
    if not m:
        return "", text
    matched = m.group(0)
    kind = matched.split()[0].capitalize()  # e.g. 'Diagram', 'Evaluation', 'Exercise'
    before = text[:m.start()].strip()
    after = text[m.end():]

    num_label = ""
    num_match = _MARKER_NUM_RE.match(after)
    if num_match:
        token = num_match.group(1)
        # Only treat as a diagram number if it contains a digit (avoid eating words like "WHITE")
        if any(ch.isdigit() for ch in token):
            num_label = token
            after = after[num_match.end():]

    marker_label = f"{kind} {num_label}".strip()
    # Strip leading separators like '--', '-', ':', '—' from remaining prompt text
    after = re.sub(r"^\s*(?:--|—|–|-|:)\s*", "", after).strip()
    prompt_parts = [p for p in (before, after) if p]
    prompt = "\n\n".join(prompt_parts).strip()
    # Normalize wrapped single newlines inside paragraphs while preserving blank-line paragraphs
    prompt = _unwrap_comment(prompt)
    return marker_label, prompt


def _unwrap_comment(text):
    """Normalize SCID PGN comments.

    Unwraps soft line-wraps into spaces and collapses blank-line breaks to single newlines.
    """
    if not text:
        return ""
    text = text.replace("\r\n", "\n").strip()
    paragraphs = re.split(r"\n\s*\n", text)
    cleaned = []
    for para in paragraphs:
        lines = [ln.strip() for ln in para.split("\n") if ln.strip()]
        if not lines:
            continue
        # Keep bulleted/list lines separate
        if len(lines) > 1 and any(ln.startswith(("-", "*", "•", "1.", "2.")) for ln in lines):
            cleaned.append("\n".join(lines))
        else:
            cleaned.append(" ".join(lines))
    return "\n".join(cleaned)


def _find_marker_nodes(game, marker_re):
    """Walk the game tree in pre-order and collect all nodes whose comment matches marker_re."""
    found = []

    def _walk(node):
        comment = common.pgn_comment(node)
        if comment and marker_re.search(comment):
            found.append(node)
        for child in node.variations:
            _walk(child)

    _walk(game)
    return found


def exercise_starts(game, marker_re):
    """Where a game's exercises start, as (node, whether it has a mark): at its marks, or at its first
    position when it has none."""
    return [(node, True) for node in _find_marker_nodes(game, marker_re)] or [(game, False)]


def _build_tree(start_pgn_node, solver_color, prompt_text, marker_re, stop_at_markers=True):
    """Convert a python-chess GameNode subtree into our lightweight MoveNode tree."""
    start_board = start_pgn_node.board()
    root = MoveNode(
        uci="",
        san="",
        fen=start_board.fen(),
        comment=prompt_text,
        nags=(),
        ply_from_start=0,
        is_mainline=True,
    )

    def _populate(pgn_node, parent_move_node, board, is_main_branch):
        for idx, child_pgn in enumerate(pgn_node.variations):
            move = child_pgn.move
            if move is None or move not in board.legal_moves:
                continue
            child_is_main = is_main_branch and idx == 0
            child_text = common.pgn_comment(child_pgn)
            has_marker = bool(stop_at_markers and child_text and marker_re.search(child_text))

            if has_marker and child_is_main:
                # Hit the next diagram marker along the mainline!
                # If the solver just moved into the next diagram, include this final move and stop.
                # If the opponent moved into the next diagram, stop right before it so this drill
                # ends cleanly on the solver's move.
                if board.turn != solver_color:
                    continue
                san = board.san(move)
                next_board = board.copy(stack=False)
                next_board.push(move)
                child_node = MoveNode(
                    uci=move.uci(),
                    san=san,
                    fen=next_board.fen(),
                    comment="",
                    nags=tuple(sorted(child_pgn.nags)),
                    parent=parent_move_node,
                    ply_from_start=parent_move_node.ply_from_start + 1,
                    is_mainline=True,
                )
                parent_move_node.children.append(child_node)
                continue

            san = board.san(move)
            next_board = board.copy(stack=False)
            next_board.push(move)
            child_comment = "" if has_marker else _unwrap_comment(child_text)
            child_node = MoveNode(
                uci=move.uci(),
                san=san,
                fen=next_board.fen(),
                comment=child_comment,
                nags=tuple(sorted(child_pgn.nags)),
                parent=parent_move_node,
                ply_from_start=parent_move_node.ply_from_start + 1,
                is_mainline=child_is_main,
            )
            parent_move_node.children.append(child_node)
            if not has_marker:
                _populate(child_pgn, child_node, next_board, child_is_main)

    _populate(start_pgn_node, root, start_board.copy(stack=False), True)
    return root


def _mainline_length(root):
    count = 0
    cur = root.mainline_child
    while cur is not None:
        count += 1
        cur = cur.mainline_child
    return count


def parse_game_exercises(game, db_name, game_index, start_order_index=0, marker_re=None, seen_fens=None, used=None):
    """Extract 0, 1, or multiple Exercise objects from a single parsed python-chess Game.

    used: {id: whether a card has it already} for the ids written in the book's file."""
    marker_re = marker_re or compile_marker_regex()
    seen_fens = seen_fens if seen_fens is not None else {}
    used = used if used is not None else {}

    event = _clean_header(game.headers.get("Event"))
    site = _clean_header(game.headers.get("Site"))
    white = _clean_header(game.headers.get("White"))
    black = _clean_header(game.headers.get("Black"))
    date = _clean_date(game.headers.get("Date"))
    db_label = common.pretty_db_name(db_name)

    starts = [(node, marked) for node, marked in exercise_starts(game, marker_re) if node.variations]

    out = []
    order_idx = start_order_index
    clean_site = shorten_site(site)
    multi = len(starts) > 1
    for part_idx, (start_node, is_marker) in enumerate(starts):
        board = start_node.board()
        solver_color = board.turn
        if is_marker:
            marker_label, prompt = parse_marker_comment(
                _MARK_ID_RE.sub("", common.pgn_comment(start_node)), marker_re)
        else:
            marker_label = ""
            prompt = _unwrap_comment(common.pgn_comment(start_node))

        root = _build_tree(
            start_node,
            solver_color=solver_color,
            prompt_text=prompt,
            marker_re=marker_re,
            stop_at_markers=is_marker,
        )
        ml_len = _mainline_length(root)
        if ml_len == 0:
            continue

        fen = board.fen()
        f4 = fen4_key(fen)
        ex_id = own_id(start_node, is_marker)
        if not ex_id or used.get(ex_id):
            while True:
                seen_fens[f4] = seen_fens.get(f4, 0) + 1
                ex_id = make_exercise_id(db_name, f4, occurrence=seen_fens[f4])
                if ex_id not in used:
                    break
        used[ex_id] = True

        # Build crisp reference label:
        # - Multi-position numbered diagram: "4 (4-5)"
        # - Multi-position unnumbered diagram: "4-5a", "4-5b" (or "#1a", "#1b")
        # - Single exercise: shortened Site (e.g. "3", "1", "1-4"), else "#n"
        marker_num = extract_marker_number(marker_label)
        if marker_num:
            if clean_site and clean_site.casefold() != marker_num.casefold():
                ref = f"{marker_num} ({clean_site})"
            else:
                ref = marker_num
        elif multi:
            suffix = chr(ord("a") + part_idx) if part_idx < 26 else f".{part_idx + 1}"
            ref = f"{clean_site}{suffix}" if clean_site else f"#{game_index}{suffix}"
        elif clean_site:
            ref = clean_site
        else:
            ref = f"#{game_index}"

        last_move = start_node.move.uci() if start_node.move is not None else None
        side_str = "White" if solver_color == chess.WHITE else "Black"
        out.append(Exercise(
            id=ex_id,
            db_name=db_name,
            db_label=db_label,
            game_index=game_index,
            order_index=order_idx,
            event=event,
            site=site,
            ref=ref,
            white=white,
            black=black,
            date=date,
            fen=fen,
            fen4=f4,
            side=side_str,
            last_move=last_move,
            prompt=prompt,
            marker_label=marker_label,
            root=root,
            mainline_plies=ml_len,
            solver_moves=(ml_len + 1) // 2,
            decisive_ply=find_decisive_stop_ply(root, side_str),
        ))
        order_idx += 1
    return out


DECISIVE_WHITE_NAGS = frozenset((16, 18, 20))  # +/-, +-, +--
DECISIVE_BLACK_NAGS = frozenset((17, 19, 21))  # -/+, -+, --+


def find_decisive_stop_ply(root, side):
    """Return the ply of the first solver move carrying a clear/decisive eval NAG favoring `side`
    (±/+-/+-- for White, ∓/-+/--+ for Black) when further mainline moves follow, else 0."""
    wanted = DECISIVE_WHITE_NAGS if side == "White" else DECISIVE_BLACK_NAGS
    cur = root
    while True:
        nxt = cur.mainline_child
        if nxt is None:
            return 0
        if nxt.ply_from_start % 2 == 1 and wanted.intersection(nxt.nags):
            return nxt.ply_from_start if nxt.mainline_child is not None else 0
        cur = nxt


def record_parse_issue(issues, game, game_index):
    """Append a summary of python-chess parse errors (illegal/unreadable moves) for one game.

    python-chess skips the rest of a variation after an illegal or unparsable move and only
    records it in game.errors, so without this an affected exercise or line silently vanishes.
    """
    if issues is None or not getattr(game, "errors", None):
        return
    label = _clean_header(game.headers.get("Event")) or ""
    site = _clean_header(game.headers.get("Site")) or ""
    issues.append({
        "game": game_index,
        "label": " / ".join(p for p in (label, site) if p),
        "error": str(game.errors[0]),
        "error_count": len(game.errors),
    })


def load_pgn_text(pgn_text, db_name, marker_pattern=None, issues=None):
    """Parse all exercises from a PGN string.

    issues: optional list that receives one dict per game python-chess could not fully read.
    """
    marker_re = compile_marker_regex(marker_pattern)
    stream = io.StringIO(pgn_text)
    exercises = []
    seen_fens = {}
    used = ids_in(pgn_text)
    game_index = 0
    while True:
        game = chess.pgn.read_game(stream)
        if game is None:
            break
        game_index += 1
        record_parse_issue(issues, game, game_index)
        exercises.extend(
            parse_game_exercises(
                game,
                db_name=db_name,
                game_index=game_index,
                start_order_index=len(exercises),
                marker_re=marker_re,
                seen_fens=seen_fens,
                used=used,
            )
        )
    return exercises, game_index


def load_pgn_file(pgn_path, db_name=None, marker_pattern=None, issues=None):
    """Parse all exercises from a PGN file on disk."""
    if db_name is None:
        db_name = os.path.splitext(os.path.basename(pgn_path))[0]
    with open(pgn_path, encoding="utf-8", errors="replace") as f:
        text = f.read()
    return load_pgn_text(text, db_name=db_name, marker_pattern=marker_pattern, issues=issues)
