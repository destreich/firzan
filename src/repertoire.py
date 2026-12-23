"""Parse SCID opening repertoire PGNs into line-based FSRS drillable OpeningLine objects.

Designed for branching opening repertoire games (such as White_Repertoire.si5 and
Black_Repertoire.si5):
- Auto-detects repertoire side ("White" or "Black") from Site/player headers or filename.
- Expands every opponent variation into its own root-to-leaf OpeningLine.
- Treats annotated error moves (?, ??, ?!) on the player's turn as trap sidelines rather
  than lines to memorize — attaching them to the MoveNode tree so the trainer warns with
  your SCID trap note if you fall for them during a drill, and lets you inspect the
  refutation post-solve.
- Computes each line's exact divergence ply (`branch_ply`) so "From branch" mode can
  skip redundant shared intro moves and start cleanly where the line diverges.
"""
import hashlib
import io
import os
import re
from dataclasses import dataclass

import chess
import chess.pgn

import common
import exercises as ex_mod

TRAP_NAGS = {2, 4, 6}  # ?, ??, ?!


@dataclass
class OpeningLine:
    """One root-to-leaf line extracted from an opening repertoire chapter."""
    id: str
    db_name: str
    db_label: str
    game_index: int
    order_index: int
    chapter: str                  # Game Event header, e.g. "W4 Berlin 3...Nf6 4.d3"
    ref: str                      # Distinguishing branch move label, e.g. "4...Ne7" or "main"
    side: str                     # "White" or "Black"
    fen: str                      # Root FEN (usually standard startpos)
    leaf_fen4: str
    intro_comment: str            # Chapter root comment (strategic overview)
    leaf_comment: str             # Leaf plan comment (revealed after completing line)
    branch_ply: int               # Ply index to start from in "From branch" mode
    root: ex_mod.MoveNode         # Mainline path + player trap sidelines attached for refutation viewing
    mainline_plies: int
    player_moves_full: int        # Total player moves from move 1
    player_moves_branch: int      # Player moves from branch_ply to leaf
    is_new: bool = False

    def mainline_nodes(self):
        nodes = []
        cur = self.root.mainline_child
        while cur is not None:
            nodes.append(cur)
            cur = cur.mainline_child
        return nodes

    def mainline_san(self):
        nodes = self.mainline_nodes()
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
        game = chess.pgn.Game()
        game.headers["Event"] = self.chapter or self.db_label
        game.headers["Site"] = f"Rep_{self.side}"
        game.headers["White"] = "Repertoire" if self.side == "White" else "Opponent"
        game.headers["Black"] = "Repertoire" if self.side == "Black" else "Opponent"
        game.headers["Result"] = "*"
        start_board = chess.Board(self.fen)
        if start_board.fen() != chess.STARTING_FEN:
            game.setup(start_board)
        if self.intro_comment:
            game.comments = [self.intro_comment]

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


def detect_repertoire_side(game, db_name=""):
    """Determine whether a repertoire game is played as White or Black."""
    site = (game.headers.get("Site") or "").strip().lower()
    if "black" in site:
        return "Black"
    if "white" in site:
        return "White"

    white_h = (game.headers.get("White") or "").strip().lower()
    black_h = (game.headers.get("Black") or "").strip().lower()
    if black_h == "opponent" and white_h and white_h != "opponent":
        return "White"
    if white_h == "opponent" and black_h and black_h != "opponent":
        return "Black"

    name_l = (db_name or "").lower()
    if "black" in name_l and "white" not in name_l:
        return "Black"
    if "white" in name_l and "black" not in name_l:
        return "White"
    return "White"


def _is_player_trap(pgn_node, board, rep_color):
    """True if pgn_node is a mistake/trap move (?, ??, ?!) on the repertoire player's turn."""
    if board.turn != rep_color:
        return False
    return bool(set(pgn_node.nags) & TRAP_NAGS)


def _format_move_short(board, move):
    num = board.fullmove_number
    san = board.san(move)
    return f"{num}.{san}" if board.turn == chess.WHITE else f"{num}...{san}"


def _build_trap_subtree(pgn_node, parent_move_node, board):
    """Attach a trap sideline and its refutation moves as non-mainline MoveNodes."""
    move = pgn_node.move
    if move is None or move not in board.legal_moves:
        return None
    san = board.san(move)
    next_board = board.copy(stack=False)
    next_board.push(move)
    node = ex_mod.MoveNode(
        uci=move.uci(),
        san=san,
        fen=next_board.fen(),
        comment=ex_mod._unwrap_comment(common.pgn_comment(pgn_node)),
        nags=tuple(sorted(pgn_node.nags)),
        parent=parent_move_node,
        ply_from_start=parent_move_node.ply_from_start + 1,
        is_mainline=False,
    )
    parent_move_node.children.append(node)
    for child in pgn_node.variations:
        _build_trap_subtree(child, node, next_board)
    return node


def make_line_id(db_name, leaf_fen4, occurrence=1):
    digest = hashlib.sha1(f"rep|{db_name}|{leaf_fen4}".encode()).hexdigest()[:12]
    base = f"rep:{db_name}:{digest}"
    return base if occurrence <= 1 else f"{base}#{occurrence}"


def _playable_children(pgn_node, board, rep_color):
    """Split a PGN node's variations into (playable_children, trap_children)."""
    playable = []
    traps = []
    for idx, child in enumerate(pgn_node.variations):
        if child.move is None or child.move not in board.legal_moves:
            continue
        # Only treat non-primary player error moves as traps (never drop a sole mainline move)
        if idx > 0 and _is_player_trap(child, board, rep_color):
            traps.append(child)
        else:
            playable.append(child)
    return playable, traps


def parse_game_repertoire(game, db_name, game_index, start_order_index=0, seen_fens=None, side=""):
    """Extract all root-to-leaf OpeningLine objects from one repertoire game. `side`: the one you play,
    when it is known; otherwise the game or the file name says."""
    seen_fens = seen_fens if seen_fens is not None else {}
    side = side or detect_repertoire_side(game, db_name=db_name)
    rep_color = chess.WHITE if side == "White" else chess.BLACK
    chapter = ex_mod._clean_header(game.headers.get("Event")) or f"Chapter {game_index}"
    db_label = common.pretty_db_name(db_name)
    intro_comment = ex_mod._unwrap_comment(common.pgn_comment(game))
    start_board = game.board()

    # Collect every playable root-to-leaf path:
    # path elements: (pgn_node, parent_board, traps_at_parent, was_branch_choice, branch_label)
    raw_lines = []

    def _walk(pgn_node, board, path, last_branch_ply, branch_labels):
        playable, traps = _playable_children(pgn_node, board, rep_color)
        if not playable:
            if path:
                raw_lines.append((list(path), last_branch_ply, list(branch_labels)))
            return

        is_branch = len(playable) > 1
        for child_idx, child in enumerate(playable):
            next_board = board.copy(stack=False)
            next_board.push(child.move)
            ply = len(path) + 1
            new_last_branch = last_branch_ply
            new_labels = branch_labels
            if is_branch and child_idx > 0:
                lbl = _format_move_short(board, child.move)
                new_labels = branch_labels + [lbl]
                # Trunk-first: primary continuation (child_idx == 0) inherits the parent's
                # start ply so the shared mainline/sub-trunk leading into this branch is always
                # drilled. Sidelines (child_idx > 0) start right at their own divergence ply.
                new_last_branch = ply if board.turn != rep_color else (ply - 1)
            path.append((child, board.copy(stack=False), traps))
            _walk(child, next_board, path, new_last_branch, new_labels)
            path.pop()

    _walk(game, start_board.copy(stack=False), [], 0, [])

    out = []
    order_idx = start_order_index
    for line_idx, (path, raw_branch_ply, branch_labels) in enumerate(raw_lines):
        # Build lightweight MoveNode chain with any trap sidelines attached at their exact parent
        root = ex_mod.MoveNode(
            uci="",
            san="",
            fen=start_board.fen(),
            comment=intro_comment,
            nags=(),
            ply_from_start=0,
            is_mainline=True,
        )
        cur_node = root
        player_plies = []
        for ply_i, (pgn_child, parent_board, traps_at_parent) in enumerate(path, start=1):
            move = pgn_child.move
            san = parent_board.san(move)
            next_board = parent_board.copy(stack=False)
            next_board.push(move)
            if parent_board.turn == rep_color:
                player_plies.append(ply_i)
            child_node = ex_mod.MoveNode(
                uci=move.uci(),
                san=san,
                fen=next_board.fen(),
                comment=ex_mod._unwrap_comment(common.pgn_comment(pgn_child)),
                nags=tuple(sorted(pgn_child.nags)),
                parent=cur_node,
                ply_from_start=ply_i,
                is_mainline=True,
            )
            cur_node.children.append(child_node)
            for trap_pgn in traps_at_parent:
                _build_trap_subtree(trap_pgn, cur_node, parent_board)
            cur_node = child_node

        if not player_plies:
            continue

        # Align branch_ply so it always lands on the repertoire player's turn and leaves >= 1 move:
        # - White (startpos): player moves at plies 1, 3, 5... -> min_start_ply = 0 (even)
        # - Black (startpos): player moves at plies 2, 4, 6... -> min_start_ply = 1 (odd, after White's move 1)
        min_start_ply = player_plies[0] - 1
        branch_ply = max(min_start_ply, min(raw_branch_ply, player_plies[-1] - 1))
        if (branch_ply % 2) != (min_start_ply % 2):
            branch_ply = max(min_start_ply, branch_ply - 1)

        moves_from_branch = sum(1 for p in player_plies if p > branch_ply)
        leaf_fen4 = ex_mod.fen4_key(cur_node.fen)
        occ = seen_fens.get(leaf_fen4, 0) + 1
        seen_fens[leaf_fen4] = occ
        line_id = make_line_id(db_name, leaf_fen4, occurrence=occ)

        if branch_labels:
            # Show the last 2 branch moves if deeply nested so labels stay crisp
            ref = " / ".join(branch_labels[-2:])
        else:
            ref = "main" if line_idx == 0 else f"line {line_idx + 1}"

        out.append(OpeningLine(
            id=line_id,
            db_name=db_name,
            db_label=db_label,
            game_index=game_index,
            order_index=order_idx,
            chapter=chapter,
            ref=ref,
            side=side,
            fen=start_board.fen(),
            leaf_fen4=leaf_fen4,
            intro_comment=intro_comment,
            leaf_comment=cur_node.comment,
            branch_ply=branch_ply,
            root=root,
            mainline_plies=len(path),
            player_moves_full=len(player_plies),
            player_moves_branch=moves_from_branch,
        ))
        order_idx += 1

    return out


def mend(pgn_text):
    """SCID 5 can write a blank line between a long {comment} before the game and its first move, which
    would split the game in two."""
    return re.sub(r"\}[ \t]*\r?\n[ \t]*\r?\n(?=\d+\.)", "}\n", pgn_text)


def number_lines(lines):
    """Give a book's lines their places and ids, after a change to one of its chapters."""
    seen = {}
    for i, line in enumerate(lines):
        seen[line.leaf_fen4] = seen.get(line.leaf_fen4, 0) + 1
        line.order_index = i
        line.id = make_line_id(line.db_name, line.leaf_fen4, occurrence=seen[line.leaf_fen4])


def load_repertoire_pgn_text(pgn_text, db_name, issues=None, side=""):
    """Parse all OpeningLine items from a repertoire PGN string."""
    stream = io.StringIO(mend(pgn_text))
    lines = []
    seen_fens = {}
    game_index = 0
    while True:
        game = chess.pgn.read_game(stream)
        if game is None:
            break
        game_index += 1
        ex_mod.record_parse_issue(issues, game, game_index)
        lines.extend(
            parse_game_repertoire(
                game,
                db_name=db_name,
                game_index=game_index,
                start_order_index=len(lines),
                seen_fens=seen_fens,
                side=side,
            )
        )
    return lines, game_index


def load_repertoire_pgn_file(pgn_path, db_name=None, issues=None, side=""):
    """Parse all OpeningLine items from a repertoire PGN file on disk."""
    if db_name is None:
        db_name = os.path.splitext(os.path.basename(pgn_path))[0]
    with open(pgn_path, encoding="utf-8", errors="replace") as f:
        text = f.read()
    return load_repertoire_pgn_text(text, db_name=db_name, issues=issues, side=side)


# --------------------------------------------------------------------------- progress carry-over
#
# Line IDs hash the leaf position, so editing a repertoire in SCID (adding moves to the end of a
# line, trimming it, or inserting an earlier line that ends in the same position) changes IDs and
# would orphan FSRS progress. Each sync records every line's full move path; the planner below
# matches lines that disappeared to lines that appeared so their progress can follow them.

MIGRATION_RENUMBERED = "renumbered"  # identical moves, different ID (occurrence order shifted)
MIGRATION_EXTENDED = "extended"      # new line continues the old one
MIGRATION_SHORTENED = "shortened"    # new line is a trimmed version of the old one
_KIND_RANK = {MIGRATION_RENUMBERED: 0, MIGRATION_EXTENDED: 1, MIGRATION_SHORTENED: 2}


def line_path_key(line):
    """Stable text key for a line's full mainline: '<root fen4>|<uci> <uci> ...'."""
    moves = " ".join(node.uci for node in line.mainline_nodes())
    return f"{ex_mod.fen4_key(line.fen)}|{moves}"


def _split_path_key(key):
    root, _, moves = str(key or "").partition("|")
    return root, tuple(moves.split())


def plan_line_migrations(old_paths, new_paths, has_progress, priority=None, new_order=None):
    """Decide which studied lines' progress should move to which new line IDs.

    old_paths / new_paths: {line_id: path_key} from the previous and current sync of ONE database.
    has_progress(line_id): True if that ID currently holds FSRS progress.
    priority: optional {old_id: number}; higher wins ties (e.g. review count).
    new_order: optional {new_id: order_index}; lower wins ties (main branch before sidelines).

    Returns a list of (old_id, new_id, kind). Guarantees:
      - only old lines that have progress and whose ID no longer names the same moves move;
      - only lines that are new or changed receive progress, and never one that keeps its own;
      - each old line moves at most once and each new line receives at most once.
    """
    priority = priority or {}
    new_order = new_order or {}
    old_parsed = {lid: _split_path_key(p) for lid, p in (old_paths or {}).items()}
    new_parsed = {lid: _split_path_key(p) for lid, p in (new_paths or {}).items()}

    sources = [
        lid for lid, path in old_parsed.items()
        if has_progress(lid) and new_parsed.get(lid) != path
    ]
    source_set = set(sources)
    targets = [lid for lid, path in new_parsed.items() if old_parsed.get(lid) != path]

    pairs = []
    for src in sources:
        s_root, s_moves = old_parsed[src]
        if not s_moves:
            continue
        for tgt in targets:
            if tgt == src:
                continue
            t_root, t_moves = new_parsed[tgt]
            if t_root != s_root or not t_moves:
                continue
            if t_moves == s_moves:
                kind = MIGRATION_RENUMBERED
            elif t_moves[:len(s_moves)] == s_moves:
                kind = MIGRATION_EXTENDED
            elif s_moves[:len(t_moves)] == t_moves:
                kind = MIGRATION_SHORTENED
            else:
                continue
            pairs.append((
                abs(len(t_moves) - len(s_moves)),
                _KIND_RANK[kind],
                -float(priority.get(src, 0)),
                new_order.get(tgt, float("inf")),
                src,
                tgt,
                kind,
            ))
    pairs.sort()

    moved_out = set()   # sources already assigned
    filled = set()      # targets already assigned
    plan = []
    changed = True
    # A target that still holds progress becomes available only once that progress has itself
    # been assigned elsewhere (IDs can shift along a chain), so repeat until nothing changes.
    while changed:
        changed = False
        for *_rank, src, tgt, kind in pairs:
            if src in moved_out or tgt in filled:
                continue
            if has_progress(tgt) and not (tgt in source_set and tgt in moved_out):
                continue
            plan.append((src, tgt, kind))
            moved_out.add(src)
            filled.add(tgt)
            changed = True
    return plan
