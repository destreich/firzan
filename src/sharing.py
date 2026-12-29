"""Keeping your data in step between computers, through a folder that OneDrive (or the like) syncs.

The app always works on its own data folder. When sharing is on, each computer also keeps one zip file
in the shared folder with everything that's yours: books, reviews and training settings. A computer only
ever writes its own file, whole, and reads the others'. So the sync service never has two versions of a
file to choose from, never has half of a change, and never touches a database that's in use. The zips
are a backup as well: a new computer that is pointed at the folder gets everything from them.

What is newer is not decided by the clock. Your data has three parts (library, training, settings), and
each has a count of changes for every computer: {"id of a computer": how many changes it made}. A
part whose counts are all at least as high contains the other's changes and replaces it. If each has
changes the other lacks, both computers were used while apart: reviews are combined card by card, of the
settings the later ones win, and for the library the user is asked which one to keep.

Books or reviews that are suddenly gone are a loss, not a change: they aren't passed on, but restored
from the shared folder (`_notice_losses`). A computer doesn't take an empty set from another one either.

What can be worked out again (evaluations, Lichess games and what Stockfish says of them) is added to
what's there, and doesn't count as a change. What belongs to a computer (engine, window layout, reference
databases) isn't shared.
"""
import glob
import hashlib
import io
import json
import os
import platform
import re
import threading
import time
import uuid
import zipfile

import common
import settings as settings_mod
import training
from games import GuessHistory

FORMAT = 1
PARTS = ("library", "training", "settings")
CHECK_EVERY_S = 5
SAVE_AFTER_QUIET_S = 15   # a change is saved to the shared folder once nothing changed for this long,
SAVE_AT_LATEST_S = 90     # or once it has waited this long
KEEP_BACKUPS = 10
LOSS_FROM = 3   # so many cards and reviews don't go at once by themselves; undoing the only one is no loss
MAX_UNPACKED = 1_000_000_000
MIGRATIONS = "repertoire_migrations.jsonl"
SHARED_SETTINGS = (
    "excluded_dbs", "excluded_repertoires", "db_display_names", "marker_pattern", "training",
    "new_per_day", "opening_new_per_day", "fsrs_retention", "fsrs_max_interval", "fsrs_relearn_minutes",
    "fsrs_enable_fuzz", "opponent_delay_ms", "auto_play_reply", "game_auto_reply", "game_start_repertoire",
    "opening_start_mode", "opening_learn_new", "board_theme", "board_coords",
    "lichess_username", "lichess_months", "lichess_speeds", "lichess_rated_only",
    "lichess_blunders_enabled", "lichess_blunder_speeds",
)
BOOK_SETTINGS = ("excluded_dbs", "excluded_repertoires", "db_display_names")


def _dumps(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _sha(data):
    return hashlib.sha256(data if isinstance(data, bytes) else data.encode("utf-8", "surrogatepass")).hexdigest()


def newest(mine, theirs):
    """How two counts of changes compare: "same", "mine", "theirs" or "both" (each has some of its own)."""
    keys = mine.keys() | theirs.keys()
    ahead = any(mine.get(k, 0) > theirs.get(k, 0) for k in keys)
    behind = any(theirs.get(k, 0) > mine.get(k, 0) for k in keys)
    return "both" if ahead and behind else "mine" if ahead else "theirs" if behind else "same"


def together(mine, theirs):
    return {k: max(mine.get(k, 0), theirs.get(k, 0)) for k in mine.keys() | theirs.keys()}


def combine_training(mine, theirs, moves=()):
    """The reviews of two computers together. Of a card that was reviewed on both, the later state counts.

    moves: [(time, {old line id: new line id})] of the edited lines, as reviews done elsewhere may still
    be under a line's old id. The outcome is the same whichever computer does it: two that do it at the
    same time must not go on correcting each other."""
    def either(pairs, rank=lambda v: ()):
        out = {}
        for key, value in pairs:
            old = out.get(key)
            out[key] = value if old is None else max(old, value, key=lambda v: (*rank(v), _dumps(v)))
        return out

    def cards(kind):
        return either((pair for data in (mine, theirs) for pair in (data.get(kind) or {}).items()),
                      lambda e: (e.get("seen") or 0, bool(e.get("retired"))))

    events = either(((e.get("ts"), e.get("id")), e) for data in (mine, theirs) for e in data.get("events") or ())
    openings = cards("openings")
    for ts, moved in sorted(moves, key=lambda m: m[0]):
        for old, new in moved.items():
            if old in openings and (openings[old].get("first") or 0) < ts:
                entry = openings.pop(old)
                if (entry.get("seen") or 0) > (openings.get(new, {}).get("seen") or -1):
                    openings[new] = entry
    attempts = either(((game, a.get("ts") or 0), a) for data in (mine, theirs)
                      for game, found in (data.get("games") or {}).items() for a in found)
    games = {}
    for (game, _), attempt in sorted(attempts.items(), key=lambda item: item[0]):
        games.setdefault(game, []).append(attempt)
    return {
        "events": sorted(events.values(), key=lambda e: (e.get("ts") or 0, str(e.get("id")))),
        "extra": {**(theirs.get("extra") or {}), **(mine.get("extra") or {})},
        "exercises": cards("exercises"),
        "openings": openings,
        "games": {g: found[-GuessHistory.MAX_ATTEMPTS_PER_GAME:] for g, found in games.items()},
        "missed": cards("missed"),
        "dismissed": sorted({*(mine.get("dismissed") or ()), *(theirs.get("dismissed") or ())}),
    }


class Busy(Exception):
    """The books are being read: the next round tries again."""


class Other:
    """Another computer's file in the shared folder."""

    def __init__(self, path):
        self.path = path
        with zipfile.ZipFile(path) as z:
            about = json.loads(z.read("about.json"))
        self.format = int(about["format"])
        self.id, self.name = str(about["id"]), str(about["computer"])[:60]
        self.saved = float(about["saved"])
        self.counts = {p: {str(k): int(n) for k, n in about["counts"].get(p, {}).items()} for p in PARTS}
        self.hashes = {p: str(about["hashes"].get(p, "")) for p in PARTS}
        self.changed = {p: float(about["changed"].get(p, 0)) for p in PARTS}
        self.books = {str(k): str(v) for k, v in about.get("books", {}).items()}
        self.lichess = str(about.get("lichess", ""))

    def files(self):
        """{name: bytes}. Everything is read before anything is changed; a damaged file raises here."""
        with zipfile.ZipFile(self.path) as z:
            infos = z.infolist()
            if sum(i.file_size for i in infos) > MAX_UNPACKED:
                raise ValueError(f"{os.path.basename(self.path)} is too big")
            for i in infos:
                parts = i.filename.split("/")
                if not _is_safe_zip_path(i.filename, parts):
                    raise ValueError(f"{os.path.basename(self.path)} has a file with an odd name")
                if parts[0] == "library" and not i.filename.lower().endswith((".pgn", ".json")):
                    raise ValueError(f"{os.path.basename(self.path)} has a file that isn't a book")
            return {i.filename: z.read(i) for i in infos}


_WINDOWS_DEVICE_RE = re.compile(r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$", re.IGNORECASE)


def _is_safe_zip_path(filename, parts):
    if re.search(r'[\\:<>"|?*\x00-\x1f]', filename):
        return False
    for p in parts:
        if not p or p in (".", "..") or p.strip(". ") != p:
            return False
        if _WINDOWS_DEVICE_RE.match(p.split(".", 1)[0].rstrip(" ")):
            return False
    return True


class Sharing:
    def __init__(self, app, data_dir):
        self.app, self.dir = app, data_dir
        self.path = os.path.join(data_dir, "sharing.json")
        self._round_lock = threading.RLock()   # taken before the app's lock, never after it
        self._stop = threading.Event()
        self._thread = None
        self._hash_cache = {}    # library file -> (mtime, size, hash)
        self._training_cache = (None, "", 0)
        self._lichess_cache = (None, "")
        self._merged = {}        # id of a computer -> the Lichess data of it that was looked at
        self._others_cache = {}  # path -> (mtime, size, Other or None)
        self._dirty_since = self._last_change = 0.0
        self._lichess_seen = None
        self.error, self.note = "", ""
        self.others = []
        self.conflict = None     # {"id", "name", "books", "mine", "theirs"}
        self._found = None       # the same, while a round is looking
        self.taken = None        # {"name", "at", "restored"}: the last time another computer's changes came in
        self.state = self._load()

    # ------------------------------------------------------------------ what this computer remembers
    def _load(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                state = json.load(f)
            state = {**self._new_state(), **state}
        except (OSError, ValueError, TypeError):
            state = self._new_state()
        if state["computer"] != platform.node():   # the data folder was copied to another computer
            state.update(id=uuid.uuid4().hex[:12], computer=platform.node(), pushed="", was=[])
        return state

    @staticmethod
    def _new_state():
        return {"id": uuid.uuid4().hex[:12], "computer": platform.node(), "folder": "", "counts": {}, "hashes": {},
                "changed": {}, "pushed": "", "saved": 0, "taking": [],
                "lichess": "",      # what is in this computer's zip of the Lichess games and checks
                "was": [],          # ids this computer had before
                "lost": [],         # parts to be restored
                "gone": [],         # books in the list without a file
                "restored": None}   # {"parts", "name", "at"}: the last time something was

    def _remember(self):
        common.atomic_write_json(self.path, self.state)

    @property
    def folder(self):
        return self.state["folder"]

    def _own_file(self):
        name = re.sub(r"[^\w-]+", "-", self.state["computer"]).strip("-") or "PC"
        return os.path.join(self.folder, f"{name}-{self.state['id'][:4]}.zip")

    # ------------------------------------------------------------------ the parts of your data
    def _library_files(self):
        """{name in the zip: path} of the library's files and the log of edited lines."""
        root, out = self.app.library.root, {}
        for folder, _, names in os.walk(root):
            for name in names:
                if name.lower().endswith((".pgn", ".json")):
                    path = os.path.join(folder, name)
                    out["library/" + os.path.relpath(path, root).replace(os.sep, "/")] = path
        if os.path.isfile(self.app.rep_migration_log_path):
            out[MIGRATIONS] = self.app.rep_migration_log_path
        return out

    def _seen_files(self):
        """Which cards each book had when it was last read: goes with the library, but isn't a change."""
        app = self.app
        return {f"read/{n}.json": p for n, p in (
            ("exercise", app.sync_state_path), ("repertoire", app.rep_sync_state_path),
            ("game", app.games_sync_state_path), ("mine", app.my_games_sync_state_path))}

    def _file_hash(self, path):
        st = os.stat(path)
        cached = self._hash_cache.get(path)
        if cached and cached[:2] == (st.st_mtime_ns, st.st_size):
            return cached[2]
        with open(path, "rb") as f:
            digest = _sha(f.read())
        self._hash_cache[path] = (st.st_mtime_ns, st.st_size, digest)
        return digest

    def _books(self):
        return {n: self._file_hash(p) for n, p in self._library_files().items()}

    def _training(self):
        return {**self.app.ledger.documents(), "dismissed": sorted(self.app.blunder_store.dismissed_set())}

    def _training_hash(self):
        data = self.app.ledger.path
        try:
            st = os.stat(data)
            key = (st.st_mtime_ns, st.st_size, self.app.ledger.version, self.app.blunder_store.dismissed_version)
        except OSError:
            key = None
        if key is None or key != self._training_cache[0]:
            # "extra" also has the day's limits, which the app works out by itself
            training = {k: v for k, v in self._training().items() if k != "extra"}
            size = sum(len(training[k]) for k in ("events", "exercises", "openings"))
            self._training_cache = key, _sha(_dumps(training)) if any(training.values()) else "", size
        return self._training_cache[1]

    def _lichess_hash(self):
        """Of the Lichess games and of which of their mistakes were checked."""
        app = self.app
        checked = app.blunder_store.known()
        key = app.lichess.version, *map(len, checked)
        if key != self._lichess_cache[0]:
            games = app.lichess.shared()["games"]
            self._lichess_cache = key, _sha(_dumps([games, checked])) if games or any(checked) else ""
        return self._lichess_cache[1]

    def _settings(self):
        return {k: self.app.cfg.get(k) for k in SHARED_SETTINGS}

    def _hashes(self):
        """Of each part; "" when there's nothing in it yet."""
        settings = self._settings()
        fresh = {**{k: settings_mod.DEFAULTS[k] for k in SHARED_SETTINGS}, "training": training.options({})}
        books = self._books()
        return {
            "library": _sha(_dumps(books)) if any(n.endswith(".pgn") for n in books) else "",
            "training": self._training_hash(),
            "settings": _sha(_dumps(settings)) if settings != fresh else "",
        }

    def _new_id(self):
        """What this computer's zip has is another computer's from now on, and so can be news here."""
        self.state["was"].append(self.state["id"])
        self.state.update(id=uuid.uuid4().hex[:12], pushed="")

    def _notice_losses(self, hashes):
        """Books or reviews that are gone without the app having deleted them (a disk problem, a folder
        deleted by hand). This computer then counts as having none of the changes in that part, so the
        shared folder has news for it. What is done from now on counts as someone else's work, so it is
        combined with what comes back rather than replaced by it."""
        state, library = self.state, self.app.library
        gone = library.without_file()
        lost = []
        # The app itself never leaves a library without a file: a deleted book goes to "Deleted"
        if state["hashes"].get("library") and (not hashes["library"] or (gone and gone != state["gone"])):
            lost.append("library")
        if state["hashes"].get("training") and not hashes["training"] and state.get("size", LOSS_FROM) >= LOSS_FROM:
            lost.append("training")
        lost = [p for p in lost if p not in state["taking"]]
        if gone != state["gone"] and "library" not in state["taking"]:
            state["gone"] = gone
        if lost:
            common.log_event(f"Sharing: gone from this computer, to be restored: {', '.join(lost)} {gone or ''}",
                             os.path.dirname(self.path))
            self._new_id()
            for part in lost:
                state["counts"][part], state["hashes"][part], state["changed"][part] = {}, hashes[part], 0
            state["lost"] = sorted({*state["lost"], *lost})
            self._remember()

    def _notice(self):
        """Count what was changed here since the last time."""
        state, now = self.state, time.time()
        hashes = self._hashes()
        self._notice_losses(hashes)
        state["size"] = self._training_cache[2]
        for part, digest in hashes.items():
            counts = state["counts"].setdefault(part, {})
            if digest == state["hashes"].get(part, "") or part in state["taking"]:
                continue
            if part == "settings" and not counts and any(o.counts[part] for o in self.others):
                continue   # new to this folder: the settings that are in it count, not this computer's
            state["hashes"][part] = digest
            state["changed"][part] = self._last_change = now
            counts[state["id"]] = counts.get(state["id"], 0) + 1
            self._remember()

    # ------------------------------------------------------------------ reading the others
    def _read_others(self):
        found, own = {}, self._own_file()
        for path in glob.glob(os.path.join(glob.escape(self.folder), "*.zip")):
            try:
                st = os.stat(path)
                cached = self._others_cache.get(path)
                if not cached or cached[:2] != (st.st_mtime_ns, st.st_size):
                    try:
                        cached = (st.st_mtime_ns, st.st_size, Other(path))
                    except (KeyError, TypeError, AttributeError, ValueError):
                        cached = (st.st_mtime_ns, st.st_size, None)   # a zip that isn't one of ours
                    self._others_cache[path] = cached
                other = cached[2]
            except (OSError, zipfile.BadZipFile) as exc:
                # Still arriving, probably: look again next time
                if path != own:
                    self.note = f"{os.path.basename(path)} can't be read yet ({exc.__class__.__name__})"
                continue
            if other is None:
                continue
            if other.id == self.state["id"]:
                mine = {p: self.state["counts"].get(p, {}).get(other.id, 0) for p in PARTS}
                if all(other.counts[p].get(other.id, 0) <= mine[p] for p in PARTS):
                    continue
                # An older copy of the data folder was put back here: what was saved since then is news
                self._new_id()
                self._remember()
            if other.id not in found or found[other.id].saved < other.saved:
                found[other.id] = other
        self.others = sorted(found.values(), key=lambda o: -o.saved)

    def _meet(self, other, files=None):
        """Compare with another computer, and take what's newer there. True if something was taken."""
        if other.format > FORMAT:
            self.note = f"{other.name} has a newer version of the app. Update this one to get its changes."
            return False
        with self.app.lock:
            self._notice()
            take, combine = self._newer(other)
            if not take:
                return False
            if files is not None:
                self._take(other, files, take, combine)
                return True
        # Read without holding up the app (it may have to be downloaded first), then compare again
        return self._meet(other, other.files())

    def _newer(self, other):
        """(the parts to take from another computer, whether its reviews are to be combined with ours)"""
        state, take, combine = self.state, [], False
        for part in PARTS:
            mine, theirs = state["counts"].setdefault(part, {}), other.counts[part]
            which = newest(mine, theirs)
            if part == "training" and self._found and self._found["id"] == other.id:
                continue   # reviews belong to lines of a repertoire: first, which one it is
            if which in ("same", "mine"):
                continue
            if part != "settings" and not other.hashes[part] and state["hashes"].get(part) and (
                    part == "library" or self._training_cache[2] >= LOSS_FROM):
                # It lost its own (an app without `_notice_losses`): ours is what it needs
                self._settle(part, other)
                state["counts"][part][state["id"]] = state["counts"][part].get(state["id"], 0) + 1
                self._remember()
                continue
            same = state["hashes"].get(part, "") == other.hashes[part] and part not in state["taking"]
            if which == "theirs" and not same:
                take.append(part)
            elif which == "both" and not same and part == "training":
                take.append(part)
                combine = True
            else:
                found = self._describe(other) if part == "library" and not same else None
                if found and found["books"]:
                    self._found = found
                elif not same and (other.changed[part], other.id) > (state["changed"].get(part, 0), state["id"]):
                    take.append(part)   # settings, or only what the library remembers about the same books
                else:
                    self._settle(part, other)
        return take, combine

    def _settle(self, part, other):
        """Ours stays, and counts as newer than the other computer's."""
        state = self.state
        state["counts"][part] = together(state["counts"].get(part, {}), other.counts[part])
        state["taking"] = [p for p in state["taking"] if p != part]
        self._remember()

    def _describe(self, other):
        """Which books differ on two computers that both changed some."""
        mine = {n: h for n, h in self._books().items() if re.fullmatch(r"library/[^/]+/[^/]+\.pgn", n)}
        theirs = {n: h for n, h in other.books.items() if re.fullmatch(r"library/[^/]+/[^/]+\.pgn", n)}
        names = {}
        for listed in (self.app.discovered_dbs, self.app.discovered_repertoires,
                       self.app.discovered_games, self.app.discovered_mine):
            names.update({d["name"]: d["display_name"] for d in listed})
        books = []
        for path in sorted(mine.keys() | theirs.keys()):
            name = path.rsplit("/", 1)[1][:-4]
            if mine.get(path) != theirs.get(path):
                where = "" if path in mine and path in theirs else "mine" if path in mine else "theirs"
                books.append({"name": names.get(name) or name.replace("_", " "), "only": where})
        return {"id": other.id, "name": other.name, "books": books,
                "mine": self.state["changed"].get("library", 0), "theirs": other.changed["library"]}

    def _take(self, other, files, parts, combine=False):
        """Put another computer's data in place of this one's, after a copy of this one's. With the app's lock."""
        app, state = self.app, self.state
        if app.loading:
            raise Busy
        theirs = json.loads(files["training.json"])
        settings = json.loads(files["settings.json"])
        self._back_up()
        state["taking"] = list(parts)   # if this is cut short, the next round does it again
        self._remember()
        if "library" in parts:
            self._put_library(files)
            app.ledger.load_moves(app.rep_migration_log_path)
        if "training" in parts:
            if combine:
                theirs = combine_training(self._training(), theirs, app.ledger.moves)
            app.ledger.replace(theirs)
            app.blunder_store.set_dismissed(theirs.get("dismissed") or ())
        books = "library" in parts
        self._add_lichess(files)   # before the settings, which may have the games fetched and checked
        if "settings" in parts:
            books = books or any(app.cfg.get(k) != settings.get(k) for k in BOOK_SETTINGS)
            app.cfg.update({k: settings[k] for k in BOOK_SETTINGS if k in settings})
            app.update_settings({k: v for k, v in settings.items() if k in SHARED_SETTINGS and k not in BOOK_SETTINGS})
        app.ledger.align_reviews(app.cfg["training"]["hour"])
        if "evaluations.json" in files:
            app.evals.put_all(list(json.loads(files["evaluations.json"]).items()))
        if books:
            app.load_books()
        else:   # reading them takes seconds, and reviews arrive often
            app._apply_mistake_cards()
        hashes = self._hashes()
        for part in parts:
            counts = together(state["counts"].get(part, {}), other.counts[part])
            if combine and part == "training" and hashes[part] != other.hashes[part]:
                counts[state["id"]] = counts.get(state["id"], 0) + 1
            state["counts"][part], state["hashes"][part] = counts, hashes[part]
            state["changed"][part] = max(other.changed[part], state["changed"].get(part, 0) if combine else 0)
        state["taking"] = []
        restored = [p for p in parts if p in state["lost"]]
        self.taken = {"name": "" if other.id in state["was"] else other.name, "at": time.time(), "restored": restored}
        if restored:
            state["lost"] = [p for p in state["lost"] if p not in restored]
            state["restored"] = {"parts": restored, "name": self.taken["name"], "at": self.taken["at"]}
            common.log_event(f"Sharing: restored from {os.path.basename(other.path)}: {', '.join(restored)}",
                             os.path.dirname(self.path))
        self._remember()
        app.bump_revision()

    def _add_lichess(self, files):
        """Add the Lichess games and checks in another computer's zip. True if there were new ones."""
        app, before = self.app, self._lichess_hash()
        if "blunders.json" in files:
            app.blunder_store.merge(json.loads(files["blunders.json"]))
        if "lichess.json" in files:
            app.lichess.merge(json.loads(files["lichess.json"]))
        return self._lichess_hash() != before

    def _meet_lichess(self, other):
        """The same when nothing else is new there."""
        if other.format > FORMAT or other.lichess in ("", self._merged.get(other.id), self._lichess_hash()):
            return
        files = other.files()
        with self.app.lock:
            if self.app.loading:
                raise Busy
            if self._add_lichess(files):
                self.app._apply_mistake_cards()
                self.app.bump_revision()
        self._merged[other.id] = other.lichess

    def _put_library(self, files):
        app, root = self.app, self.app.library.root
        root_norm = os.path.realpath(root)
        there = self._library_files()
        wanted = {}
        for name, data in files.items():
            if name == MIGRATIONS:
                wanted[name] = (app.rep_migration_log_path, data)
            elif name.startswith("library/"):
                parts = name.split("/")[1:]
                if not parts or not _is_safe_zip_path(name, parts):
                    continue
                target = os.path.realpath(os.path.join(root_norm, *parts))
                try:
                    if os.path.commonpath([root_norm, target]) != root_norm or target == root_norm:
                        continue
                except ValueError:
                    continue
                wanted[name] = (target, data)
        for name, (path, data) in wanted.items():
            if name not in there or self._file_hash(path) != _sha(data):
                common.atomic_write_bytes(path, data)
        for name, path in there.items():
            if name not in wanted:
                common.remove_with_retry(path)
        for name, path in self._seen_files().items():
            if name in files:
                common.atomic_write_bytes(path, files[name])
        app.library.reload()

    # ------------------------------------------------------------------ writing this computer's file
    def _pack(self, notice=False):
        """This computer's zip, as bytes."""
        app, state = self.app, self.state
        with app.lock:
            if notice:
                self._notice()
            paths = {**self._library_files(), **self._seen_files()}
            files = {}
            for name, path in paths.items():
                if os.path.isfile(path):
                    with open(path, "rb") as f:
                        files[name] = f.read()
            files["training.json"] = _dumps(self._training()).encode("utf-8", "surrogatepass")
            files["settings.json"] = _dumps(self._settings()).encode("utf-8", "surrogatepass")
            files["blunders.json"] = _dumps(app.blunder_store.shared()).encode("utf-8", "surrogatepass")
            files["lichess.json"] = _dumps(app.lichess.shared()).encode("utf-8", "surrogatepass")
            about = {"format": FORMAT, "id": state["id"], "computer": state["computer"], "saved": time.time(),
                     **{k: {p: v for p, v in state[k].items() if p in PARTS} for k in ("counts", "hashes", "changed")},
                     "books": self._books(), "lichess": self._lichess_hash()}
        files["evaluations.json"] = _dumps(app.evals.all()).encode("utf-8", "surrogatepass")
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("about.json", _dumps(about))
            for name, data in files.items():
                z.writestr(name, data)
        return out.getvalue(), about

    def _save(self, now=False):
        state, own = self.state, self._own_file()
        t, lichess = time.time(), self._lichess_hash()
        if _dumps(state["counts"]) == state["pushed"] and lichess == state["lichess"] and os.path.isfile(own):
            self._dirty_since = 0.0
            return
        if lichess != self._lichess_seen:   # a check of many mistakes is saved now and then, not after each
            self._lichess_seen, self._last_change = lichess, t
        self._dirty_since = self._dirty_since or t
        if not now and t - self._last_change < SAVE_AFTER_QUIET_S and t - self._dirty_since < SAVE_AT_LATEST_S:
            return
        data, about = self._pack(notice=True)
        common.atomic_write_bytes(own, data)
        state.update(pushed=_dumps(about["counts"]), lichess=about["lichess"], saved=about["saved"])
        self._dirty_since = 0.0
        self._remember()
        self._tidy()

    def _tidy(self):
        """Remove this computer's zips from before it got a new id, once all that's in them is in the new one."""
        counts = self.state["counts"]
        for other in self.others:
            if other.id in self.state["was"] and all(
                    newest(counts.get(p, {}), other.counts[p]) in ("same", "mine") for p in PARTS):
                try:
                    os.remove(other.path)
                except OSError:
                    pass

    def _back_up(self):
        """A copy of what's here, before another computer's data goes in its place."""
        if not any(self._hashes().values()):
            return
        folder = os.path.join(self.dir, "backups")
        data, _ = self._pack()
        common.atomic_write_bytes(os.path.join(folder, time.strftime("before-sharing-%Y-%m-%d-%H%M%S.zip")), data)
        for old in sorted(glob.glob(os.path.join(glob.escape(folder), "before-sharing-*.zip")))[:-KEEP_BACKUPS]:
            try:
                os.remove(old)
            except OSError:
                pass

    # ------------------------------------------------------------------ running
    def round(self, now=False):
        """Look at the others, take what's newer, and save what changed here (`now`: without waiting)."""
        with self._round_lock:
            if not self.folder or self.app.loading:
                return
            had = self.error, self.conflict
            self.note, self._found = "", None
            try:
                with self.app.lock:
                    self._notice_losses(self._hashes())   # before the folder is read: this computer's own zip can help
                if not os.path.isdir(self.folder):
                    raise OSError(f"The shared folder isn't there: {self.folder}")
                self._read_others()
                with self.app.lock:
                    self._notice()
                took = [self._meet(other) for other in self.others]
                for other in self.others:
                    self._meet_lichess(other)
                self.conflict = self._found
                if self.state["taking"] and not self.conflict:
                    self.state["taking"] = []   # what was cut short isn't on offer any more
                self._save(now or any(took))
                self.error = ""
            except Busy:
                pass
            except Exception as exc:  # noqa: BLE001 - whatever it is, the app goes on with its own data
                self.error = f"{exc.strerror}: {exc.filename}" if getattr(exc, "strerror", None) else str(exc)
                if self.error != had[0]:
                    common.log_event(f"Sharing: {exc!r}", os.path.dirname(self.path))
            if self.error != had[0] or self.conflict != had[1]:
                self.app.bump_revision()

    def start(self):
        """At startup, once the books are there: get what's new, then keep looking in the background."""
        self.round()
        self._keep_looking()

    def _keep_looking(self):
        if self.folder and self._thread is None:
            self._thread = threading.Thread(target=self._watch, name="sharing", daemon=True)
            self._thread.start()

    def _watch(self):
        while not self._stop.wait(CHECK_EVERY_S):
            self.round()

    def close(self):
        """The app quits: save what hasn't been saved yet."""
        self._stop.set()
        self.round(now=True)

    def set_folder(self, folder):
        """Turn sharing on with a folder, or off with "". ValueError says what's wrong with it."""
        folder = os.path.normpath(folder) if str(folder or "").strip() else ""
        with self._round_lock:
            if folder:
                here = os.path.normcase(os.path.abspath(common.PROJECT_DIR))
                if not os.path.isabs(folder) or os.path.normcase(folder + os.sep).startswith(here + os.sep):
                    raise ValueError("Choose a folder outside the app's own folder")
                if not os.path.isdir(os.path.dirname(folder)):
                    raise ValueError(f"There is no folder {os.path.dirname(folder)}")
                try:
                    os.makedirs(folder, exist_ok=True)
                    test = os.path.join(folder, f"{uuid.uuid4().hex}.tmp")
                    with open(test, "w", encoding="utf-8"):
                        pass
                    os.remove(test)
                except OSError as exc:
                    raise ValueError(f"That folder can't be used: {exc.strerror}") from exc
            self.state.update(folder=folder, pushed="", saved=0)
            self.others, self.conflict, self.error, self.note = [], None, "", ""
            self._remember()
            self.round(now=True)
            self._keep_looking()

    def choose(self, other_id, keep):
        """The answer to whose books to keep, when both computers changed some."""
        with self._round_lock:
            other = next((o for o in self.others if o.id == other_id), None)
            if other is None or keep not in ("mine", "theirs"):
                raise ValueError("That has changed meanwhile. Look again.")
            try:
                if keep == "theirs":
                    files = other.files()
                    with self.app.lock:
                        self._notice()
                        self._take(other, files, ["library"])
                else:
                    self._settle("library", other)
            except Busy:
                raise ValueError("Your books are being read right now. Try again in a moment.") from None
            except (OSError, zipfile.BadZipFile) as exc:
                raise ValueError(f"{other.name}'s file can't be read: {exc}") from exc
            self.round(now=True)

    def status(self):
        one_drive = os.environ.get("OneDrive") or ""
        return {
            "folder": self.folder, "error": self.error, "note": self.note, "saved": self.state["saved"],
            "computer": self.state["computer"], "waiting": bool(self._dirty_since),
            "suggested": os.path.join(one_drive, "Firzan") if os.path.isdir(one_drive) else "",
            "others": [{"name": o.name, "saved": o.saved} for o in self.others if o.id not in self.state["was"]],
            "conflict": self.conflict, "taken": self.taken, "restored": self.state["restored"],
        }
