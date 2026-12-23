"""Writes small SCID 5 databases (.si5, .sg5, .sn5) for the tests, from python-chess games."""
import random
import struct

import chess
import chess.pgn

KNIGHT = {d: i for i, d in enumerate([0, -17, -15, -10, -6, 6, 10, 15, 17]) if d}
KING = {d: i for i, d in enumerate([0, -9, -8, -7, -1, 1, 7, 8, 9]) if d}
PROMO = {None: 0, chess.QUEEN: 1, chess.ROOK: 2, chess.BISHOP: 3, chess.KNIGHT: 4}
RESULTS = {"*": 0, "1-0": 1, "0-1": 2, "1/2-1/2": 3}


class _Pieces:
    """Each side's pieces in SCID's order; a captured piece's place goes to the last one."""

    def __init__(self):
        self.lists = [[f + 56 * side for f in (4, 0, 1, 2, 3, 5, 6, 7)] + [(48 if side else 8) + f for f in range(8)]
                      for side in (0, 1)]

    def copy(self):
        new = _Pieces.__new__(_Pieces)
        new.lists = [list(x) for x in self.lists]
        return new

    def encode(self, board, move):
        side = 0 if board.turn else 1
        mine, theirs = self.lists[side], self.lists[1 - side]
        if not move:
            return bytes([0])
        a, b = move.from_square, move.to_square
        place, kind, extra = mine.index(a), board.piece_type_at(a), b""
        if board.is_castling(move):
            code = 10 if b > a else 9
            rook = mine.index(a + 3 if b > a else a - 4)
            mine[rook] = a + 1 if b > a else a - 1
        elif kind == chess.KING:
            code = KING[b - a]
        elif kind == chess.KNIGHT:
            code = KNIGHT[b - a]
        elif kind == chess.ROOK or kind == chess.QUEEN and (a & 7 == b & 7 or a >> 3 == b >> 3):
            code = b & 7 if a >> 3 == b >> 3 else 8 + (b >> 3)
        elif kind == chess.QUEEN:
            code, extra = a & 7, bytes([b + 64])
        elif kind == chess.BISHOP:
            code = (b & 7) + (0 if ((b >> 3) - (a >> 3)) == ((b & 7) - (a & 7)) else 8)
        else:
            step = abs(b - a)
            code = 15 if step == 16 else step - 7 + 3 * PROMO[move.promotion]
        if board.is_capture(move):
            taken = b if not board.is_en_passant(move) else (b - 8 if board.turn else b + 8)
            i = theirs.index(taken)
            theirs[i] = theirs[-1]
            theirs.pop()
        mine[place] = b
        return bytes([place << 4 | code]) + extra


def _encode_line(node, board, pieces, out):
    """The moves after `node`: each main move, then the variations that could replace it."""
    while node.variations:
        main = node.variations[0]
        before = pieces.copy()
        out += pieces.encode(board, main.move)
        if main.nags:
            out += bytes([11, sorted(main.nags)[0]])
        if main.comments:
            out.append(12)
        for other in node.variations[1:]:
            out.append(13)
            branch = before.copy()
            out += branch.encode(board, other.move)
            after = board.copy(stack=False)
            after.push(other.move)
            _encode_line(other, after, branch, out)
            out.append(14)
        board.push(main.move)
        node = main


def write(base, games):
    """games: chess.pgn.Game objects with White, Black, Event, Site, Round, Date, WhiteElo, BlackElo, Result."""
    names, spans = [{}, {}, {}, {}], bytearray()

    def name(kind, text):
        if text not in names[kind]:
            names[kind][text] = len(names[kind])
            raw = text.encode()
            v = len(raw) << 3 | kind
            while v > 127:
                spans.append(v & 127 | 128)
                v >>= 7
            spans.append(v)
            spans.extend(raw)
        return names[kind][text]

    index, data = bytearray(), bytearray()
    for game in games:
        h, start = game.headers, len(data)
        custom = game.board().fen() != chess.STARTING_FEN
        data += b"\x03ECO\x03C65" + bytes([255, 1, 2, 3]) + b"\x00" + bytes([1 if custom else 0])
        if custom:
            data += game.board().fen().encode() + b"\x00"
        else:
            _encode_line(game, game.board(), _Pieces(), data)
        data.append(15)
        y, m, d = (int(x) if x.isdigit() else 0 for x in h.get("Date", "????.??.??").split("."))
        plies = sum(1 for _ in game.mainline_moves())
        index += struct.pack(
            "<12I8s", name(0, h["White"]), name(0, h["Black"]), name(1, h["Event"]), name(2, h["Site"]),
            name(3, h["Round"]), int(h.get("WhiteElo", 0)) << 20 | y << 9 | m << 5 | d,
            int(h.get("BlackElo", 0)) << 20, plies << 22 | int(custom) | (8 if h.get("Deleted") else 0),
            (len(data) - start) << 15 | start >> 32, start & 0xFFFFFFFF, 0, RESULTS[h["Result"]] << 16, b"\x00" * 8)
    for ext, raw in ((".si5", index), (".sg5", data), (".sn5", spans)):
        with open(str(base) + ext, "wb") as f:
            f.write(raw)


def write_pgn(path, games):
    """The same games as a PGN file, with their variations and comments."""
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        for game in games:
            f.write(f"{game}\n\n")


def random_games(count, seed=1, variations=True):
    """Legal random games that share openings, with some variations, comments and every kind of move."""
    rnd, out = random.Random(seed), []
    for i in range(count):
        game = chess.pgn.Game()
        e = [rnd.choice((0, 1900, 2150, 2250, 2399, 2450, 2650, 2800)) for _ in range(2)]
        game.headers.update({
            "White": f"Player{i % 7}, Ann", "Black": f"Müller{i % 5}, Bo", "Event": f"Event {i % 3}", "Site": "Here",
            "Round": str(i % 9), "Result": rnd.choice(("1-0", "0-1", "1/2-1/2")),
            "Date": rnd.choice(("????.??.??", "1931.05.02", "1954.12.31", "1955.01.01", "2009.06.??", "2010.01.01",
                                "2019.03.04", "2020.02.02", "2025.11.30")),
        })
        game.headers["WhiteElo"], game.headers["BlackElo"] = map(str, e)
        node, board = game, chess.Board()
        for ply in range(rnd.randrange(1, 160)):
            legal = sorted(board.legal_moves, key=lambda m: m.uci())
            if not legal:
                break
            # The first moves come from a few choices, so that games meet; later, prefer the rare kinds of move
            rare = [m for m in legal if m.promotion or board.is_en_passant(m) or board.is_castling(m)]
            move = legal[rnd.randrange(min(3, len(legal)))] if ply < 6 else rnd.choice(rare or legal)
            here = node
            node = node.add_main_variation(move)
            if variations and ply > 2 and rnd.random() < 0.06:
                side = rnd.choice(legal)
                if side != move:
                    alt, after = here.add_variation(side), board.copy(stack=False)
                    after.push(side)
                    replies = list(after.legal_moves)
                    if replies:
                        alt = alt.add_main_variation(rnd.choice(replies))
                        if rnd.random() < 0.3 and len(replies) > 1:
                            alt.parent.add_variation(next(m for m in replies if m != alt.move))
            if variations and rnd.random() < 0.05:
                node.comments = ["A comment"]
                node.nags.add(1)
            board.push(move)
        out.append(game)
    return out
