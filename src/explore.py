"""The Explorer's questions about a reference database: what was played from a position, by whom, and
how it went. Results come as cells (rating band x period x result, see refdb.py), so the page can apply
its filters to every number without asking again.

Positions that fewer than refdb.MIN_GAMES games reached aren't in the index. Their games are found by
searching the whole database, which takes a second or two, so the page asks for that separately.
"""
import collections
import json
import re
import subprocess
import threading

import chess
import chess.polyglot

import opening_names
import refdb

ERA_PERIODS = (0, 13, 15)      # ever, since 2010, since 2020: the first period of each
BANDS = (0, 2, 3, 4)           # all, 2200+, 2400+, 2600+ (average rating of both players)
TOP_COUNT = 50
MAX_PLIES = 600
TREE_COLUMNS, TREE_ROWS = 4, 10


class Superseded(Exception):
    """A newer search took this one's place."""


def cell_of(white_elo, black_elo, year, result):
    """importer.cs: GameTable.CellOf."""
    total = white_elo + black_elo if white_elo and black_elo else 0
    band = 0 if not total else 1 if total < 4400 else 2 if total < 4800 else 3 if total < 5200 else 4
    period = 0 if not year else 1 if year < 1955 else min(16, (year - 1955) // 5 + 2)
    return (band * 17 + period) * 3 + result - 1


def _count(cells, band=0, era=0):
    """[White wins, Black wins, draws] in the cells a filter lets through."""
    out, period = [0, 0, 0], ERA_PERIODS[era]
    for cell, n in cells.items():
        if cell >= band * 51 and cell // 3 % 17 >= period:
            out[cell % 3] += n
    return out


def start_board(fen=""):
    """The position a line starts from: the start of the game, or one that was set up."""
    if not fen:
        return chess.Board()
    try:
        board = chess.Board(fen)
    except ValueError:
        raise ValueError("That isn't a position") from None
    # A set-up exercise may have more pieces than a game could
    if board.status() & ~(chess.STATUS_TOO_MUCH_MATERIAL | chess.STATUS_IMPOSSIBLE_CHECK):
        raise ValueError("That position isn't possible")
    return board


def _board(moves, start=""):
    """The board after `moves` (UCI), the keys of every position on the way, and the moves as SAN."""
    if len(moves) > MAX_PLIES:
        raise ValueError("Too many moves")
    board, keys, sans = start_board(start), [], []
    keys.append(chess.polyglot.zobrist_hash(board))
    for uci in moves:
        try:
            move = board.parse_uci(uci)
        except ValueError:
            raise ValueError(f"{uci} isn't a legal move here") from None
        if not move:
            raise ValueError("A move is missing")
        sans.append(board.san(move))
        board.push(move)
        keys.append(chess.polyglot.zobrist_hash(board))
    return board, keys, sans


def sans(moves, start=""):
    return _board(moves, start)[2]


# Typed or pasted moves: what a PGN has around them, then a move number ("3." or "3...") or a word
PGN_EXTRAS = re.compile(r"\{[^}]*\}|;[^\n]*|^\s*\[[^\n]*\]\s*$|\$\d+", re.M)
PGN_VARIATION = re.compile(r"\([^()]*\)")
PGN_TOKEN = re.compile(r"(\d+)\s*((?:\.|…)[.…\s]*)|([^\s.…]+)")
FIGURINES = str.maketrans("♔♕♖♗♘♚♛♜♝♞", "KQRBNKQRBN")


def _typed_move(board, word, last):
    """The move a typed word stands for: SAN, forgiving "nf3" and "0-0", or UCI."""
    word = re.sub(r"[!?+#]+$", "", word.translate(FIGURINES))
    tries = [word]
    if word[:1] in ("n", "b", "r", "q", "k"):
        tries.append(word[0].upper() + word[1:])     # "bc4" is the pawn move if there is one
    elif word.lower() in ("o-o", "o-o-o", "00", "000"):
        tries.append("O-O-O" if word.lower() in ("o-o-o", "000") else "O-O")
    known = False
    for san in tries:
        try:
            return board.parse_san(san)
        except chess.AmbiguousMoveError:
            piece = chess.PIECE_SYMBOLS.index(san[0].lower())
            to = chess.parse_square(re.search(r"[a-h][1-8]", san).group())
            could = sorted(board.san(m).rstrip("+#") for m in board.legal_moves
                           if m.to_square == to and board.piece_type_at(m.from_square) == piece)
            raise ValueError(f"{san} could be {' or '.join(could)}") from None
        except chess.IllegalMoveError:
            known = True
        except ValueError:
            pass
    try:
        move = board.parse_uci(word.lower())
        if move:
            return move
    except chess.IllegalMoveError:
        known = True
    except ValueError:
        pass
    if not known:
        raise ValueError(f"“{word[:20]}” isn't a move")
    ply = board.ply()
    after = f"after {(ply + 1) // 2}{'.' if ply % 2 else '…'}{last}" if last else "in the start position"
    raise ValueError(f"{word} isn't legal {after}")


def read_moves(text, line, at, start=""):
    """A line with typed or pasted moves put into it: (the moves as UCI, how many are on the board, the
    position they start from: a FEN, or "" for the start of the game).

    `line` is the line so far, with `at` of its moves on the board. A move number says where the text
    goes ("1. e4 …" starts again from move one); without one it carries on from the board. Moves the
    line already had next keep what follows them; anything else replaces it. A pasted position, or the
    one a PGN starts from, becomes the new start."""
    text = str(text or "")
    if re.fullmatch(r"\s*(?:\w+/){7}\w+(?:\s+\S+){0,5}\s*", text):
        return [], 0, _start_fen(text)
    if setup := re.search(r'^\s*\[FEN\s+"([^"]*)"', text, re.M):
        line, at, start = [], 0, _start_fen(setup.group(1))
    text = PGN_EXTRAS.sub(" ", text)
    while (shorter := PGN_VARIATION.sub(" ", text)) != text:
        text = shorter
    tokens = PGN_TOKEN.findall(text)
    if start and not setup and tokens and tokens[0][0] == "1" and "…" not in tokens[0][1]:
        # "1. e4": a game from the start, unless it fits the position that was set up (which may well
        # call its own first move 1)
        try:
            return _put(tokens, line, at, start)
        except ValueError:
            return _put(tokens, [], 0, "")
    return _put(tokens, line, at, start)


def _start_fen(text):
    fen = start_board(text.strip()).fen()
    return "" if fen == chess.STARTING_FEN else fen


def _put(tokens, line, at, start):
    board, sans, new = None, [], []
    for number, dots, word in tokens:
        if board is None:
            if number:
                at = 2 * int(number) - 2 + (dots.count(".") > 1 or "…" in dots) - start_board(start).ply()
                if at < 0 or at > len(line):
                    raise ValueError(f"The line {'starts after' if at < 0 else "hasn't got as far as"} move {number}")
            board, _, sans = _board(line[:at], start)
        if number or (word.isdigit() and word not in ("00", "000")):
            continue
        if word in ("1-0", "0-1", "1/2-1/2", "½-½", "*"):
            break                                     # the end of the first game
        move = _typed_move(board, word, sans[-1] if sans else "")
        sans.append(board.san(move))
        board.push(move)
        new.append(move.uci())
        if len(sans) > MAX_PLIES:
            raise ValueError("Too many moves")
    if not new:
        raise ValueError("There are no moves in that")
    out = [*line[:at], *new]
    return (line if line[:len(out)] == out else out), len(out), start


class Explorer:
    def __init__(self, library):
        self.library = library
        self._lock = threading.Lock()
        self._process = None
        self._search = 0          # the newest search; an older one gives up
        self._found = collections.OrderedDict()   # (database, import time, key): the games of a rare position

    def position(self, db_id, moves, search=False, start="", games=True):
        """Everything the page shows for the position after `moves`. A rare position comes without its
        games ("search": true) until it's asked for with search=True."""
        return self.position_with_board(db_id, moves, search=search, start=start, games=games)[0]

    @staticmethod
    def _moves_lookup(reader, band=0, era=0):
        """Memoized Zobrist -> [(uci, total_games)] lookup for fast transposition checks."""
        cache = {}
        filtered = band != 0 or era != 0

        def lookup(board):
            key = chess.polyglot.zobrist_hash(board)
            cached = cache.get(key)
            if cached is not None:
                return cached
            found = reader.position_cells(key)
            if found:
                rows = [
                    (uci, sum(_count(cells, band, era)) if filtered else sum(cells.values()))
                    for uci, cells in found if uci
                ]
                rows = sorted((r for r in rows if r[1] > 0), key=lambda item: -item[1])
            else:
                rows = []
            cache[key] = rows
            return rows

        return lookup

    def position_with_board(self, db_id, moves, search=False, start="", games=True, annotate=None):
        """Like `position`, also returning the final `chess.Board` so callers don't re-parse FEN."""
        board, keys, sans = _board(moves, start)
        name = opening_names.latest(keys)
        out = {
            "db": db_id, "start": start or "", "fen": board.fen(),
            "path": [{"uci": u, "san": s} for u, s in zip(moves, sans, strict=True)],
            "opening": {"eco": name[0], "name": name[1]} if name else None,
            "check": chess.square_name(board.king(board.turn)) if board.is_check() else None,
            "legal": {m.uci(): board.san(m) for m in board.legal_moves},
            "moves": [], "ended": [], "top": [[], [], []], "games": {}, "search": False,
        }
        ids = None
        with self.library.using(db_id) as reader:
            found = reader.position_by_key(keys[-1])
            if found is None:
                ids = self._rare(reader, db_id, board, keys, moves, search)
                if ids is None:
                    out["search"] = True
                    if annotate is not None:
                        annotate(out, board, self._moves_lookup(reader))
                    return out, board
                found = self._replayed(reader, ids, keys[-1])
            for m in found["moves"]:
                cells = [x for pair in m["cells"].items() for x in pair]
                if m["move"] is None:
                    out["ended"] = cells
                else:
                    out["moves"].append({"uci": m["move"], "san": out["legal"][m["move"]], "cells": cells,
                                         "ratings": m["ratings"]})
            if games:
                out["top"] = found["top"] or self._top(reader, reader.game_ids(found) if ids is None else ids)
                out["games"] = {i: reader.game_summary(i) for i in {i for top in out["top"] for i in top}}
            if annotate is not None:
                annotate(out, board, self._moves_lookup(reader))
        return out, board

    @staticmethod
    def _top(reader, ids):
        """The highest-rated games of each era; dated rated games outrank undated ones, and unrated come last."""
        rows = [
            (0 if (we and be and year) else 1 if (we and be) else 2 if year else 3,
             -(we + be) if (we and be) else 0, i, year)
            for i, we, be, year in reader.ratings(ids)
        ]
        rows.sort()
        return [[i for _, _, i, year in rows if not since or year >= since][:TOP_COUNT] for since in (0, 2010, 2020)]

    # ------------------------------------------------------------------ rare positions

    def _rare(self, reader, db_id, board, keys, moves, search):
        key = keys[-1]
        cache_key = (db_id, reader.meta["imported"], key)
        with self._lock:
            if cache_key in self._found:
                self._found.move_to_end(cache_key)
                return self._found[cache_key]
        if not search:
            return None
        ids = self._from_parent(reader, keys, moves)
        if ids is None:
            ids = self._find(reader.folder, board, key)
        with self._lock:
            self._found[cache_key] = ids
            while len(self._found) > 5000:
                self._found.popitem(last=False)
        return ids

    @staticmethod
    def _from_parent(reader, keys, moves):
        """Resolve an unindexed position directly from its parent's game list when possible.

        If the previous position has its game list and exactly MIN_GAMES - 1 games played `moves[-1]`
        from it, no other game can have transposed into this position (otherwise it would have reached
        MIN_GAMES and been indexed). That avoids scanning the whole database with importer.exe.
        """
        if not moves or len(keys) < 2:
            return None
        parent = reader.position_by_key(keys[-2])
        if parent is None or parent["list"][0] >= parent["list"][1] or parent["games"] >= refdb.TOP_FROM:
            return None
        last_uci = moves[-1]
        entry = next((m for m in parent["moves"] if m["move"] == last_uci), None)
        if entry is None or sum(entry["cells"].values()) != refdb.MIN_GAMES - 1:
            return None
        target = keys[-1]
        matches = []
        for i in reader.game_ids(parent):
            game_moves = reader.game_moves(i)
            if last_uci not in game_moves:
                continue
            b = chess.Board()
            for uci in game_moves:
                b.push_uci(uci)
                if chess.polyglot.zobrist_hash(b) == target:
                    matches.append(i)
                    break
            if len(matches) == refdb.MIN_GAMES - 1:
                return matches
        return None

    def _find(self, folder, board, key):
        """The games that reached a position, from a search of the whole database (importer.cs: Finder)."""
        exe, keys_file = self.library.finder()
        pieces = "".join(p.symbol() if (p := board.piece_at(s)) else "." for s in chess.SQUARES)
        rights = sum(bit for bit, corner in ((1, chess.H1), (2, chess.A1), (4, chess.H8), (8, chess.A8))
                     if board.clean_castling_rights() & chess.BB_SQUARES[corner])
        with self._lock:
            self._search += 1
            mine = self._search
            if self._process is not None:
                self._process.kill()
            process = self._process = subprocess.Popen(
                [exe, "--find", folder, keys_file, f"{key:x}", pieces, str(rights), str(self.library.threads)],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                creationflags=refdb.NO_WINDOW)
        try:
            raw = process.communicate(timeout=60)[0]
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            raise RuntimeError("Searching the games took too long") from None
        finally:
            with self._lock:
                if self._process is process:
                    self._process = None
        try:
            last = json.loads(raw)
        except ValueError:
            last = {}
        if "games" in last:
            return last["games"]
        with self._lock:
            if mine != self._search:
                raise Superseded
        raise RuntimeError(last.get("error") or "Searching the games didn't work")

    @staticmethod
    def _replayed(reader, ids, key):
        """What `Reader.position` would say about a position only these games reached."""
        moves = collections.defaultdict(lambda: [collections.Counter(), collections.defaultdict(list)])
        for i in ids:
            game, board = reader.game(i), chess.Board()
            for move in [*game["moves"], None]:
                if chess.polyglot.zobrist_hash(board) == key:
                    break       # `move` is what was played from here
                if move:
                    board.push_uci(move)
            cell = cell_of(game["white_elo"], game["black_elo"], game["year"], refdb.RESULTS.index(game["result"]))
            cells, ratings = moves[move]
            cells[cell] += 1
            if cell >= 51:
                ratings[refdb.rating_group(cell)].append((game["white_elo"] + game["black_elo"]) / 2)
        out = [
            {"move": m, "cells": dict(sorted(c.items())),
             "ratings": {k: round(sum(v) / len(v)) for k, v in r.items()}}
            for m, (c, r) in moves.items()
        ]
        return {"moves": out, "top": None}

    def close(self):
        with self._lock:
            self._search += 1
            if self._process is not None:
                self._process.kill()

    # ------------------------------------------------------------------ the tree

    def tree(self, db_id, moves, band=0, era=0, start=""):
        """The most played lines from a position, as nested moves: up to TREE_ROWS lines, TREE_COLUMNS
        moves deep. The line with the most games is always the next to grow."""
        return self.tree_with_board(db_id, moves, band=band, era=era, start=start)[0]

    def tree_with_board(self, db_id, moves, band=0, era=0, start="", annotate=None):
        """Like `tree`, also returning the starting `chess.Board` for `links.mark_tree`."""
        if band not in BANDS or era not in (0, 1, 2):
            raise ValueError("No such filter")
        board, _, _ = _board(moves, start)
        with self.library.using(db_id) as reader:
            out = {"lines": self._grow(reader, board, band, era)}
            if annotate is not None:
                annotate(out, board, self._moves_lookup(reader, band, era))
            return out, board

    @staticmethod
    def _grow(reader, start, band, era):
        root = {"depth": -1, "kids": [], "board": start}
        waiting, rows, least = [], 1, None

        def open_node(node):
            nonlocal least
            found = reader.position_cells(chess.polyglot.zobrist_hash(node["board"]))
            if found is None:
                return
            played = [(move, _count(cells, band, era)) for move, cells in found]
            total = sum(sum(r) for _, r in played)
            if least is None:
                # A line needs a fair part of the games: 0.2%, but no fewer than 10 where there are plenty
                least = max(1, total * 0.002, min(10, total * 0.05))
            for uci, result in played:
                if uci and sum(result) >= least:
                    waiting.append({"uci": uci, "result": result, "n": sum(result), "share": sum(result) / total,
                                    "parent": node, "depth": node["depth"] + 1, "kids": []})

        def add(node):
            nonlocal rows
            parent = node["parent"]
            if parent["kids"]:
                rows += 1
            parent["kids"].append(node)
            move = chess.Move.from_uci(node["uci"])
            node["san"] = parent["board"].san(move)
            if node["depth"] < TREE_COLUMNS - 1:
                node["board"] = parent["board"].copy(stack=False)
                node["board"].push(move)
                open_node(node)

        open_node(root)
        first = sorted((x for x in waiting if x["share"] >= 0.01), key=lambda x: -x["n"])[:5]
        waiting = [x for x in waiting if x not in first]
        for node in first:
            add(node)
        while waiting:
            node = max(waiting, key=lambda x: x["n"])
            waiting.remove(node)
            if not node["parent"]["kids"] or rows < TREE_ROWS:
                add(node)

        def plain(node):
            return {**{k: node[k] for k in ("uci", "san", "result", "n", "share")},
                    "kids": [plain(k) for k in node["kids"]]}
        return [plain(k) for k in root["kids"]]

    # ------------------------------------------------------------------ one game

    def game(self, db_id, number, moves=(), start=""):
        """A game with its moves as SAN, every position, and where it reached the one after `moves`."""
        _, keys, _ = _board(moves, start)
        with self.library.using(db_id) as reader:
            game = reader.game(number)
        board = chess.Board()
        fens, sans, checks, at = [board.fen()], [], [], None
        for ply, uci in enumerate([*game["moves"], None]):
            if at is None and chess.polyglot.zobrist_hash(board) == keys[-1]:
                at = ply
            checks.append(chess.square_name(board.king(board.turn)) if board.is_check() else None)
            if uci:
                move = chess.Move.from_uci(uci)
                sans.append(board.san(move))
                board.push(move)
                fens.append(board.fen())
        return {**game, "san": sans, "fens": fens, "checks": checks, "at": at or 0}


def game_to_pgn(game):
    """Format an Explorer game dict (`Explorer.game()` output) as a clean standard PGN string."""
    def esc(val):
        clean = re.sub(r"[\r\n\x00-\x1f]+", " ", str(val or "?")).strip() or "?"
        return clean.replace("\\", "\\\\").replace('"', '\\"')

    raw_res = str(game.get("result") or "*").strip()
    result = raw_res if raw_res in ("1-0", "0-1", "1/2-1/2", "*") else "*"
    y = f"{game['year']:04d}" if game.get("year") else "????"
    m = f"{game['month']:02d}" if game.get("month") else "??"
    d = f"{game['day']:02d}" if game.get("day") else "??"
    headers = [
        ("Event", game.get("event") or "?"),
        ("Site", game.get("site") or "?"),
        ("Date", f"{y}.{m}.{d}"),
        ("Round", game.get("round") or "?"),
        ("White", game.get("white") or "?"),
        ("Black", game.get("black") or "?"),
        ("Result", result),
    ]
    if game.get("white_elo"):
        headers.append(("WhiteElo", str(game["white_elo"])))
    if game.get("black_elo"):
        headers.append(("BlackElo", str(game["black_elo"])))
    tokens = []
    for ply, san in enumerate(game.get("san") or ()):
        if ply % 2 == 0:
            tokens.append(f"{ply // 2 + 1}.")
        tokens.append(san)
    tokens.append(result)
    head = "\n".join(f'[{k} "{esc(v)}"]' for k, v in headers)
    return f"{head}\n\n{' '.join(tokens)}\n"


def move_list(text):
    """The moves of a request: UCI, separated by commas."""
    return [m for m in (text or "").split(",") if m]
