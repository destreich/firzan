"""Your library: every book you train from, kept in the app's own folder as an ordinary PGN file.

data/library holds a folder for each kind of book, library.json (what each book is and where it came
from), and two more folders: "Earlier versions" and "Deleted".

A book that came from SCID keeps following it: each sync copies the SCID database again if it changed,
until you stop that for the book. SCID's own files are only ever read.

Whatever changes a book's file goes through here, so the version it replaces is always kept: one from
before the first change of each day.
"""
import copy
import datetime
import hashlib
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


def _same_file(a, b):
    try:
        if os.path.getsize(a) != os.path.getsize(b):
            return False
        with open(a, "rb") as fa, open(b, "rb") as fb:
            return fa.read() == fb.read()
    except OSError:
        return False


class Library:
    def __init__(self, root):
        self.root = root
        self.index_path = os.path.join(root, "library.json")
        self._lock = threading.RLock()
        # "kind/name" -> {"kind", "name", "origin": the .si5 it came from or "", "follow": copy it
        # again when that changes, "side": of a repertoire made here, "added", "edited"}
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
            self.books, self.deleted = books, deleted
            return
        except FileNotFoundError:
            pass
        except (OSError, ValueError, KeyError, TypeError) as exc:
            common.log_event(f"library.json could not be read, so the library is listed from its files: {exc!r}")
            try:
                os.replace(self.index_path, f"{self.index_path}.corrupt-{int(time.time())}")
            except OSError:
                pass
        # No index: the files say which books there are, and SCID books find theirs again by name
        for kind in KINDS:
            for name in self._files(self.folder(kind)):
                self._put(kind, name, follow=True, edited=os.path.getmtime(self.path(kind, name)))
            for name in self._files(os.path.join(self.root, DELETED_DIR, FOLDERS[kind])):
                self.deleted[f"{kind}/{name}"] = self._entry(kind, name, follow=True)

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
        return {"kind": kind, "name": name, "origin": "", "follow": False, "side": "",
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

    def _need(self, kind, name):
        book = self.books.get(f"{kind}/{name}")
        if book is None:
            raise ValueError("That book isn't in the library any more")
        return book

    # ------------------------------------------------------------------ the list
    def merge(self, kind, found):
        """The books of a kind: the SCID databases `found` in its folder, then the library's other
        books. Those are "local": there is nothing to copy again."""
        with self._lock:
            out, listed = [], set()
            for db in found:
                db = dict(db)
                own = self.books.get(f"{kind}/{db['name']}") or self.deleted.get(f"{kind}/{db['name']}")
                if own and not own["follow"] and not own["origin"]:
                    # A book made here has that name: the SCID one gets another, always the same
                    digest = hashlib.sha1(os.path.normcase(db["si5_path"]).encode("utf-8")).hexdigest()[:6]
                    db["display_name"] = f"{title_of(db['name'])} (SCID)"
                    db["name"] = f"{db['name']}~{digest}"
                elif db["name"].casefold() in TITLES:
                    db["display_name"] = title_of(db["name"])
                key = f"{kind}/{db['name']}"
                if key in self.deleted or (key in self.books and not self.books[key]["follow"]):
                    continue
                listed.add(key)
                out.append({**db, "kind": kind, "local": False, "follow": True})
            for key, book in self.books.items():
                if book["kind"] != kind or key in listed:
                    continue
                out.append({
                    "name": book["name"],
                    "display_name": title_of(book["name"]),
                    "si5_path": book["origin"],
                    "base_path": "",
                    "files": [],
                    "fingerprint": None,
                    "kind": kind,
                    "local": True,
                    "follow": book["follow"],
                })
            # In one order, whether a book still follows SCID or not
            return sorted(out, key=lambda b: b["name"].casefold())

    # ------------------------------------------------------------------ copies from SCID
    def adopt(self, db, old_copy):
        """Take over the copy an earlier version of the app made, instead of exporting it again."""
        with self._lock:
            kind, name = db["kind"], db["name"]
            if f"{kind}/{name}" in self.books or f"{kind}/{name}" in self.deleted or not os.path.isfile(old_copy):
                return False
            target = self.path(kind, name)
            if not os.path.isfile(target):
                common.ensure_parent_dir(target)
                shutil.copy2(old_copy, target + ".tmp")
                os.replace(target + ".tmp", target)
            self._put(kind, name, origin=db.get("si5_path") or "", follow=True, edited=self._changed_at(db, old_copy))
            self._save()
            return True

    @staticmethod
    def _changed_at(db, otherwise):
        times = [os.path.getmtime(p) for p in db.get("files") or () if os.path.isfile(p)]
        return max(times) if times else os.path.getmtime(otherwise)

    def store(self, db, new_file):
        """Put a fresh copy of a SCID book in its place. Returns whether the book is still wanted."""
        with self._lock:
            kind, name = db["kind"], db["name"]
            book = self.books.get(f"{kind}/{name}")
            if f"{kind}/{name}" in self.deleted or (book and not book["follow"]):
                return False   # deleted, or on its own, since the sync began
            target = self.path(kind, name)
            edited = self._changed_at(db, new_file)
            if not _same_file(new_file, target):
                self._keep_version(kind, name)
                common.ensure_parent_dir(target)
                os.replace(new_file, target)
            elif book:
                edited = book["edited"]
            self._put(kind, name, origin=db.get("si5_path") or "", follow=True, edited=edited)
            self._save()
            return True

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
        """Go back to an earlier version, keeping the one it replaces. SCID no longer changes it."""
        with self._lock:
            book = self._need(kind, name)
            folder = self._versions_folder(kind, name)
            if version not in self._files(folder):
                raise ValueError("That version isn't there any more")
            target = self.path(kind, name)
            shutil.copyfile(os.path.join(folder, f"{version}.pgn"), target + ".tmp")
            self._keep_version(kind, name, always=True)
            os.replace(target + ".tmp", target)
            book.update(follow=False, edited=time.time())
            self._save()

    # ------------------------------------------------------------------ changes you make
    def add(self, kind, title, text, side="", taken=()):
        """A new book of your own; returns its (file) name."""
        with self._lock:
            used = [b["name"] for b in (*self.books.values(), *self.deleted.values()) if b["kind"] == kind]
            name = file_name_for(title, [*used, *taken])
            target = self.path(kind, name)
            common.ensure_parent_dir(target)
            with open(target + ".tmp", "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
            os.replace(target + ".tmp", target)
            self._put(kind, name, side=side if kind == "repertoire" else "")
            self._save()
            return name

    def append(self, kind, name, text):
        """Add games at the end of a book. SCID no longer changes it."""
        with self._lock:
            book, target = self._need(kind, name), self.path(kind, name)
            with open(target, encoding="utf-8", errors="replace") as f:
                before = f.read().rstrip()
            self._keep_version(kind, name)
            with open(target + ".tmp", "w", encoding="utf-8", newline="\n") as f:
                f.write(f"{before}\n\n{text.strip()}\n")
            os.replace(target + ".tmp", target)
            book.update(follow=False, edited=time.time())
            self._save()

    def read(self, kind, name):
        """A book's text. Bytes that aren't UTF-8 come back as they were when it's written again."""
        with open(self.path(kind, name), encoding="utf-8", errors="surrogateescape") as f:
            return f.read()

    def change(self, kind, name, text):
        """Put a changed text in a book's place. SCID no longer changes it; returns whether it did."""
        if len(text) > MAX_BOOK_CHARS:
            raise ValueError("The book is full")
        with self._lock:
            book, target = self._need(kind, name), self.path(kind, name)
            self._keep_version(kind, name)
            with open(target + ".tmp", "w", encoding="utf-8", errors="surrogateescape", newline="\n") as f:
                f.write(text)
            os.replace(target + ".tmp", target)
            followed = book["follow"] and bool(book["origin"])
            book.update(follow=False, edited=time.time())
            self._save()
            return followed

    def follow(self, kind, name, on):
        """Whether syncs copy the book from SCID again when it changes there."""
        with self._lock:
            book = self._need(kind, name)
            if on and not os.path.isfile(book["origin"]):
                raise ValueError("The SCID database this book came from isn't there any more")
            book["follow"] = bool(on)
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
