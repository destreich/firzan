"""Books for the tests: PGN files put straight into a library folder, as if they had always been there."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "src"))

import library  # noqa: E402

FIXTURES = os.path.join(HERE, "e2e", "fixtures")


def put(data_dir, kind, name, text=None):
    """Write a book (the fixture of that name without a text) for an app whose data is in data_dir."""
    if text is None:
        with open(os.path.join(FIXTURES, f"{name}.pgn"), encoding="utf-8") as f:
            text = f.read()
    folder = os.path.join(data_dir, "library", library.FOLDERS[kind])
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, f"{name}.pgn")
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    return path
