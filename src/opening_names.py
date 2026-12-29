"""Opening names by position, from Lichess's list (github.com/lichess-org/chess-openings, public domain).

openings.tsv has one named position per line: its Polyglot key, ECO code and name. To rebuild it from
newer copies of Lichess's a.tsv to e.tsv:  python src/opening_names.py <folder with the five files>
"""
import os
import sys
import threading

import chess.pgn
import chess.polyglot

PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "openings.tsv")
_names = None
_names_lock = threading.Lock()


def names():
    """{position key: (eco, name)}, loaded when first needed."""
    global _names
    if _names is None:
        with _names_lock:
            if _names is None:
                with open(PATH, encoding="utf-8") as f:
                    rows = (line.rstrip("\n").split("\t") for line in f)
                    _names = {int(key, 16): (eco, name) for key, eco, name in rows}
    return _names


def latest(keys):
    """The name of the last named position on the way (keys from first to last), or None."""
    table = names()
    return next((table[k] for k in reversed(keys) if k in table), None)


def build(folder):
    import io
    table = {}
    for letter in "abcde":
        with open(os.path.join(folder, f"{letter}.tsv"), encoding="utf-8") as f:
            next(f)
            for line in f:
                eco, name, pgn = line.rstrip("\n").split("\t")
                game = chess.pgn.read_game(io.StringIO(pgn))
                if game.errors:
                    raise ValueError(f"{eco} {name}: {game.errors[0]}")
                table[chess.polyglot.zobrist_hash(game.end().board())] = (eco, name)
    with open(PATH, "w", encoding="utf-8", newline="\n") as f:
        for key, (eco, name) in sorted(table.items(), key=lambda x: (x[1], x[0])):
            f.write(f"{key:016x}\t{eco}\t{name}\n")
    return len(table)


if __name__ == "__main__":
    print(build(sys.argv[1]), "named positions")
