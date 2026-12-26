"""Your library: every book you train from, kept in the app's own folder as an ordinary PGN file.

data/library holds a folder for each kind of book, library.json (what each book is and where it came
from), and two more folders: "Earlier versions" and "Deleted".

A PGN file you put in one of the folders yourself becomes a book the next time the books are read.

Whatever changes a book's file goes through here, so the version it replaces is always kept: one from
before the first change of each day.
"""
import copy
import datetime
import json
import os
import re
import shutil
import threading
import time

import common
import exercises
import games
import repertoire

KINDS = ("exercise", "repertoire", "game", "mine")
FOLDERS = {
    "exercise": "Exercise books",
    "repertoire": "Opening repertoires",
    "game": "Master games",
    "mine": "My games",
}
VERSIONS_DIR = "Earlier versions"
DELETED_DIR = "Deleted"
KEEP_VERSIONS = 30          # of each book
MAX_BOOK_CHARS = 3_000_000   # books are read in full each time the app starts

# Proper names for books known by a short file name. Only what is shown: a card's id comes from the
# file name, so its history stays.
TITLES = {
    "300_micp": "300 Most Important Chess Positions",
    "300_mitcp": "300 Most Important Tactical Positions",
    "palliser_ccw": "Palliser: Complete Chess Workout",
    "amateurs_mind": "The Amateur's Mind",
    "yusupov_boost": "Yusupov: Boost Your Chess",
    "yususpov_build_up": "Yusupov: Build Up Your Chess",
    "master_games": "Master games",
    "otb_games": "OTB",
    "online_games": "Online",
}


def title_of(name):
    return TITLES.get(name.casefold()) or common.pretty_db_name(name)


def file_name_for(title, taken):
    """A file name for a new book: plain characters, and none that is in use."""
    stem = re.sub(r"[^\w\- ]+", "", title).strip().replace(" ", "_")[:60].strip("_") or "Book"
    if re.fullmatch(r"(?i)con|prn|aux|nul|com\d|lpt\d", stem):
        stem += "_book"
    used = {t.casefold() for t in taken}
    name, n = stem, 2
    while name.casefold() in used:
        name, n = f"{stem}_{n}", n + 1
    return name


def check(kind, text, marker_pattern=None):
    """Refuse text that gives a book nothing to train on, saying why."""
    if len(text) > MAX_BOOK_CHARS:
        raise ValueError("That file is too big for a book you train from. Add it as a reference database instead.")
    try:
        if kind == "exercise":
            found, count = exercises.load_pgn_text(text, "check", marker_pattern=marker_pattern)
        elif kind == "repertoire":
            found, count = repertoire.load_repertoire_pgn_text(text, "check")
        else:
            found, count = games.load_games_pgn_text(text, "check")
    except Exception as exc:
        raise ValueError(f"That file can't be read as PGN: {exc}") from exc
    if not found:
        raise ValueError("There are no games in that file." if not count else "The games in that file have no moves.")


class Library:
    def __init__(self, root):
        self.root = root
        self.index_path = os.path.join(root, "library.json")
        self._lock = threading.RLock()
        # "kind/name" -> {"kind", "name", "origin": the SCID database it came from or "",
        # "side": of a repertoire made here, "added", "edited"}
        self.books = {}
        self.deleted = {}
        self._load()

    # ------------------------------------------------------------------ files
    def folder(self, kind):
        return os.path.join(self.root, FOLDERS[kind])

    def path(self, kind, name):
        return os.path.join(self.folder(kind), f"{name}.pgn")

    def _versions_folder(self, kind, name):
        return os.path.join(self.root, VERSIONS_DIR, FOLDERS[kind], name)

    def _deleted_path(self, kind, name):
        return os.path.join(self.root, DELETED_DIR, FOLDERS[kind], f"{name}.pgn")

    def _load(self):
        try:
            with open(self.index_path, encoding="utf-8") as f:
                raw = json.load(f)
            books, deleted = raw["books"], raw.get("deleted") or {}
            if not isinstance(books, dict) or not isinstance(deleted, dict):
                raise ValueError("library.json has another shape")
            for book in (*books.values(), *deleted.values()):
                book.pop("follow", None)   # books used to be copied from SCID again when they changed there
            self.books, self.deleted = books, deleted
            return
        except FileNotFoundError:
            pass
        except (OSError, ValueError, KeyError, TypeError) as exc:
            common.log_event(f"library.json could not be read, so the library is listed from its files: {exc!r}",
                             os.path.dirname(self.root))
            try:
                os.replace(self.index_path, f"{self.index_path}.corrupt-{int(time.time())}")
            except OSError:
                pass
        # No index: the files say which books there are
        for kind in KINDS:
            for name in self._files(os.path.join(self.root, DELETED_DIR, FOLDERS[kind])):
                self.deleted[f"{kind}/{name}"] = self._entry(kind, name)
        self.find_new()

    def reload(self):
        """The files were replaced: read again which books there are."""
        with self._lock:
            self.books, self.deleted = {}, {}
            self._load()

    def without_file(self):
        """Books in the list whose file is gone."""
        with self._lock:
            return sorted(k for k, b in self.books.items() if not os.path.isfile(self.path(b["kind"], b["name"])))

    def find_new(self):
        """Files that were put in the library's folders by hand are books too."""
        with self._lock:
            new = [(kind, name) for kind in KINDS for name in self._files(self.folder(kind))
                   if f"{kind}/{name}" not in self.books]
            for kind, name in new:
                if f"{kind}/{name}" in self.deleted:
                    if os.path.isfile(self._deleted_path(kind, name)):
                        # Another book than the deleted one, which can still come back under this name
                        free = file_name_for(title_of(name), self._names(kind) + self._files(self.folder(kind)))
                        try:
                            os.rename(self.path(kind, name), self.path(kind, free))
                        except OSError:   # another program has it open: the next time
                            continue
                        name = free
                    else:
                        del self.deleted[f"{kind}/{name}"]
                self._put(kind, name, edited=os.path.getmtime(self.path(kind, name)))
            if new:
                self._save()

    @staticmethod
    def _files(folder):
        try:
            return sorted(f[:-4] for f in os.listdir(folder) if f.lower().endswith(".pgn"))
        except OSError:
            return []

    def _save(self):
        common.atomic_write_json(self.index_path, {"format": 1, "books": self.books, "deleted": self.deleted})

    @staticmethod
    def _entry(kind, name, **values):
        return {"kind": kind, "name": name, "origin": "", "side": "",
                "added": time.time(), "edited": time.time(), **values}

    def _put(self, kind, name, **values):
        key = f"{kind}/{name}"
        if key in self.books:
            self.books[key].update(values)
        else:
            self.books[key] = self._entry(kind, name, **values)
        return self.books[key]

    def get(self, kind, name):
        with self._lock:
            return copy.copy(self.books.get(f"{kind}/{name}"))

    def _names(self, kind):
        """The file names of a kind's books, the deleted ones too."""
        return [b["name"] for b in (*self.books.values(), *self.deleted.values()) if b["kind"] == kind]

    def _need(self, kind, name):
        book = self.books.get(f"{kind}/{name}")
        if book is None:
            raise ValueError("That book isn't in the library any more")
        return book

    # ------------------------------------------------------------------ the list
    def list(self, kind):
        """The books of a kind, by name."""
        with self._lock:
            found = [b["name"] for b in self.books.values() if b["kind"] == kind]
            return [{"name": n, "display_name": title_of(n)} for n in sorted(found, key=str.casefold)]

    # ------------------------------------------------------------------ earlier versions
    def _keep_version(self, kind, name, always=False):
        """Copy a book aside before it changes: once a day, or `always` (with the time)."""
        source = self.path(kind, name)
        if not os.path.isfile(source):
            return
        folder = self._versions_folder(kind, name)
        now = datetime.datetime.now()
        target = os.path.join(folder, f"{now:%Y-%m-%d}.pgn")
        if os.path.exists(target):
            if not always:
                return
            target = os.path.join(folder, f"{now:%Y-%m-%d %H%M%S}.pgn")
        os.makedirs(folder, exist_ok=True)
        shutil.copy2(source, target + ".tmp")
        os.replace(target + ".tmp", target)
        for old in self._files(folder)[:-KEEP_VERSIONS]:
            os.remove(os.path.join(folder, f"{old}.pgn"))

    def versions(self, kind, name):
        """Earlier versions of a book, newest first: {"id", "games", "size"}."""
        with self._lock:
            self._need(kind, name)
            folder, out = self._versions_folder(kind, name), []
            for version in reversed(self._files(folder)):
                with open(os.path.join(folder, f"{version}.pgn"), encoding="utf-8", errors="replace") as f:
                    text = f.read()
                out.append({"id": version, "games": len(re.findall(r"(?m)^\[Event ", text)), "size": len(text)})
            return out

    def restore(self, kind, name, version):
        """Go back to an earlier version, keeping the one it replaces."""
        with self._lock:
            book = self._need(kind, name)
            folder = self._versions_folder(kind, name)
            if version not in self._files(folder):
                raise ValueError("That version isn't there any more")
            target = self.path(kind, name)
            shutil.copyfile(os.path.join(folder, f"{version}.pgn"), target + ".tmp")
            self._keep_version(kind, name, always=True)
            os.replace(target + ".tmp", target)
            book.update(edited=time.time())
            self._save()

    # ------------------------------------------------------------------ changes you make
    def add(self, kind, title, text, side="", taken=()):
        """A new book of your own; returns its (file) name."""
        with self._lock:
            name = file_name_for(title, [*self._names(kind), *taken])
            target = self.path(kind, name)
            common.ensure_parent_dir(target)
            with open(target + ".tmp", "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
            os.replace(target + ".tmp", target)
            self._put(kind, name, side=side if kind == "repertoire" else "")
            self._save()
            return name

    def append(self, kind, name, text):
        """Add games at the end of a book."""
        with self._lock:
            book, target = self._need(kind, name), self.path(kind, name)
            before = self.read(kind, name).rstrip()
            self._keep_version(kind, name)
            with open(target + ".tmp", "w", encoding="utf-8", errors="surrogateescape", newline="\n") as f:
                f.write(f"{before}\n\n{text.strip()}\n")
            os.replace(target + ".tmp", target)
            book.update(edited=time.time())
            self._save()

    def read(self, kind, name):
        """A book's text. Bytes that aren't UTF-8 come back as they were when it's written again."""
        with open(self.path(kind, name), encoding="utf-8", errors="surrogateescape") as f:
            return f.read()

    def change(self, kind, name, text):
        """Put a changed text in a book's place."""
        if len(text) > MAX_BOOK_CHARS:
            raise ValueError("The book is full")
        with self._lock:
            book, target = self._need(kind, name), self.path(kind, name)
            self._keep_version(kind, name)
            with open(target + ".tmp", "w", encoding="utf-8", errors="surrogateescape", newline="\n") as f:
                f.write(text)
            os.replace(target + ".tmp", target)
            book.update(edited=time.time())
            self._save()

    def delete(self, kind, name, title):
        """Take a book out of the library. Its file moves to "Deleted", so it can come back."""
        with self._lock:
            book = self._need(kind, name)
            source, target = self.path(kind, name), self._deleted_path(kind, name)
            if os.path.isfile(source):
                common.ensure_parent_dir(target)
                os.replace(source, target)
            del self.books[f"{kind}/{name}"]
            self.deleted[f"{kind}/{name}"] = {**book, "title": title, "deleted": time.time()}
            self._save()

    def undelete(self, kind, name):
        with self._lock:
            key = f"{kind}/{name}"
            book = self.deleted.get(key)
            if book is None:
                raise ValueError("That book isn't among the deleted ones any more")
            source, target = self._deleted_path(kind, name), self.path(kind, name)
            if not os.path.isfile(source):
                raise ValueError(f"The file of that book is gone: {source}")
            common.ensure_parent_dir(target)
            os.replace(source, target)
            del self.deleted[key]
            self.books[key] = {k: v for k, v in book.items() if k not in ("title", "deleted")}
            self._save()

    def deleted_books(self):
        with self._lock:
            return [{"kind": b["kind"], "name": b["name"], "title": b.get("title") or title_of(b["name"]),
                     "deleted": b.get("deleted")}
                    for b in self.deleted.values()]
