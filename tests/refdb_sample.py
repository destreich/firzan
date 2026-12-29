"""Pure-Python FORMAT=1 reference database builder for cross-platform refdb/explore tests.

Produces the exact binary layout that `src/importer.cs` builds and `src/refdb.py` reads, so
`Reader`, `Library`, and `Explorer` can be tested hermetically on any OS without `csc.exe`.
"""
import json
import os
import struct
import time

import chess
import chess.polyglot

import explore
import refdb

RESULT_CODES = {"*": 0, "1-0": 1, "0-1": 2, "1/2-1/2": 3}
MISSING = 0xFFFFFFFF


def _put_varint(out, n):
    while True:
        b = n & 127
        n >>= 7
        if n:
            out.append(b | 128)
        else:
            out.append(b)
            return


def _move_code(move):
    return move.from_square | (move.to_square << 6) | ((move.promotion or 0) << 12)


def _write_strings(path, values):
    encoded = [v.encode("utf-8") for v in values]
    out = bytearray(struct.pack("<I", len(encoded)))
    offset = 0
    out.extend(struct.pack("<I", 0))
    for blob in encoded:
        offset += len(blob)
        out.extend(struct.pack("<I", offset))
    for blob in encoded:
        out.extend(blob)
    with open(path, "wb") as f:
        f.write(out)


def build_refdb(folder, games, *, name="Sample DB", source="", format_version=refdb.FORMAT,
                top_from=refdb.TOP_FROM, min_games=refdb.MIN_GAMES, imported=None):
    """Write a complete FORMAT=1 indexed database into `folder` from a list of game dicts.

    Each game dict may have:
      moves: list[str] (UCI) or space-separated UCI string
      white, black, event, site, round: str (empty -> sentinel 0xFFFFFFFF)
      white_elo, black_elo: int (default 0)
      year, month, day: int (default 0)
      result: "1-0" | "0-1" | "1/2-1/2" | "*" (default "1-0")
    """
    os.makedirs(folder, exist_ok=True)
    tables = {k: [] for k in ("players", "events", "sites", "rounds")}
    table_ids = {k: {} for k in tables}

    def intern(kind, text):
        if not text:
            return MISSING
        idx = table_ids[kind].get(text)
        if idx is None:
            idx = len(tables[kind])
            table_ids[kind][text] = idx
            tables[kind].append(text)
        return idx

    games_buf = bytearray()
    moves_buf = bytearray()
    # key -> {"games": [gid, ...], "moves": {code: {"cells": {cell: n}, "rsum": {grp: [sum, n]}}}}
    pos_map = {}
    first_ply = 0

    for gid, g in enumerate(games):
        raw_moves = g.get("moves", ())
        ucis = raw_moves.split() if isinstance(raw_moves, str) else list(raw_moves)
        res_code = RESULT_CODES.get(g.get("result", "1-0"), 0)
        we = int(g.get("white_elo", 0))
        be = int(g.get("black_elo", 0))
        year = int(g.get("year", 0))
        month = int(g.get("month", 0))
        day = int(g.get("day", 0))
        date = (year << 9) | (month << 5) | day

        board = chess.Board()
        codes = []
        seen_keys = set()
        cell = explore.cell_of(we, be, year, res_code) if res_code else None
        grp = refdb.rating_group(cell) if (cell is not None and cell >= 51) else None

        for uci in ucis:
            mv = chess.Move.from_uci(uci)
            code = _move_code(mv)
            if res_code:
                key = chess.polyglot.zobrist_hash(board)
                if key not in seen_keys:
                    seen_keys.add(key)
                    rec = pos_map.setdefault(key, {"games": [], "moves": {}})
                    rec["games"].append((gid, we, be, year))
                    mrec = rec["moves"].setdefault(code, {"cells": {}, "rsum": {}})
                    mrec["cells"][cell] = mrec["cells"].get(cell, 0) + 1
                    if grp is not None:
                        s, n = mrec["rsum"].get(grp, (0, 0))
                        mrec["rsum"][grp] = (s + we + be, n + 1)
            codes.append(code)
            board.push(mv)

        if res_code:
            key = chess.polyglot.zobrist_hash(board)
            if key not in seen_keys:
                seen_keys.add(key)
                rec = pos_map.setdefault(key, {"games": [], "moves": {}})
                rec["games"].append((gid, we, be, year))
                mrec = rec["moves"].setdefault(0, {"cells": {}, "rsum": {}})
                mrec["cells"][cell] = mrec["cells"].get(cell, 0) + 1
                if grp is not None:
                    s, n = mrec["rsum"].get(grp, (0, 0))
                    mrec["rsum"][grp] = (s + we + be, n + 1)

        games_buf.extend(refdb._GAME.pack(
            first_ply,
            intern("players", g.get("white", "")),
            intern("players", g.get("black", "")),
            intern("events", g.get("event", "")),
            intern("sites", g.get("site", "")),
            date, we, be, len(codes), res_code, 0,
            intern("rounds", g.get("round", "")),
        ))
        for c in codes:
            moves_buf.extend(struct.pack("<H", c))
        first_ply += len(codes)

    indexed = sorted((k, v) for k, v in pos_map.items() if len(v["games"]) >= min_games)
    keys_buf = bytearray()
    offsets_buf = bytearray()
    tree_buf = bytearray()

    for key, rec in indexed:
        keys_buf.extend(struct.pack("<Q", key))
        offsets_buf.extend(struct.pack("<Q", len(tree_buf)))
        glist = rec["games"]
        _put_varint(tree_buf, len(glist))
        # Moves descending by game count, code 0 last
        ordered_moves = sorted(
            rec["moves"].items(),
            key=lambda item: (item[0] == 0, -sum(item[1]["cells"].values()), item[0]),
        )
        _put_varint(tree_buf, len(ordered_moves))
        for code, mrec in ordered_moves:
            tree_buf.extend(struct.pack("<H", code))
            ordered_cells = sorted(mrec["cells"].items())
            _put_varint(tree_buf, len(ordered_cells))
            groups = []
            for cell, count in ordered_cells:
                tree_buf.append(cell)
                _put_varint(tree_buf, count)
                if cell >= 51:
                    grp = refdb.rating_group(cell)
                    if not groups or groups[-1] != grp:
                        groups.append(grp)
            for grp in groups:
                s, n = mrec["rsum"][grp]
                tree_buf.extend(struct.pack("<H", (s + n) // (2 * n)))

        if len(glist) >= top_from:
            ranked = sorted(
                glist,
                key=lambda item: (-(item[1] + item[2]) if item[1] > 0 and item[2] > 0 else 0, item[0]),
            )
            for min_year in (0, 2010, 2020):
                top_ids = [item[0] for item in ranked if not min_year or item[3] >= min_year][:explore.TOP_COUNT]
                _put_varint(tree_buf, len(top_ids))
                for gid in top_ids:
                    tree_buf.extend(struct.pack("<I", gid))

        if len(glist) < top_from or format_version < 2:
            prev = 0
            for gid, _, _, _ in glist:
                _put_varint(tree_buf, gid - prev)
                prev = gid

    offsets_buf.extend(struct.pack("<Q", len(tree_buf)))

    for fname, data in (
        ("games.bin", games_buf),
        ("moves.bin", moves_buf),
        ("keys.bin", keys_buf),
        ("offsets.bin", offsets_buf),
        ("tree.bin", tree_buf),
    ):
        with open(os.path.join(folder, fname), "wb") as f:
            f.write(data)
    for kind, values in tables.items():
        _write_strings(os.path.join(folder, f"{kind}.bin"), values)

    meta = {
        "format": format_version,
        "name": name,
        "renamed": False,
        "source": source,
        "source_stamp": refdb.source_stamp(source) if source else None,
        "imported": time.time() if imported is None else imported,
        "size": sum(os.path.getsize(os.path.join(folder, f)) for f in os.listdir(folder)),
        "games": len(games),
        "plies": first_ply,
        "positions": len(indexed),
        "skipped": {"engine": 0, "custom_start": 0, "deleted": 0, "empty": 0, "unreadable": 0},
        "seconds": 0.01,
    }
    with open(os.path.join(folder, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f)
    return meta
