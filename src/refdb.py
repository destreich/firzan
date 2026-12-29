"""Reference databases: big game collections (Lumbra's Gigabase) copied once into the app's own indexed
files, then looked up straight from disk.

The importer (importer.cs) is compiled on first use with the C# compiler Windows comes with, and runs
only during an import. A database is a folder in data/databases:

  meta.json    what was imported, when, and how many games and positions
  games.bin    40 bytes a game: first move (u64), players, event, site (u32 each), date (u32: year << 9 |
               month << 5 | day), ratings (u16 x 2), half-moves (u16), result (u8: 1 White, 2 Black, 3 draw),
               a spare byte, round (u32)
  moves.bin    2 bytes a move: from | to << 6 | promotion piece << 12, as python-chess numbers them
  players.bin, events.bin, sites.bin, rounds.bin
               a count, then each name's start (u32, one more than the count), then the names in UTF-8
  keys.bin     the Polyglot key of every position MIN_GAMES games reached, sorted
  offsets.bin  where each one's record starts in tree.bin (one more than the keys)
  tree.bin     the records: games, moves, then for each move its code (0: the game ended here), its
               (cell, games) pairs and an average rating per rated band and era; from TOP_FROM games on,
               the top-rated games since ever, 2010 and 2020; below TOP_FROM, every game that got here,
               as gaps

A cell is (band * 17 + period) * 3 + result: see GameTable.CellOf in importer.cs.
"""
import contextlib
import functools
import hashlib
import json
import mmap
import os
import re
import shutil
import struct
import subprocess
import threading
import time

import chess
import chess.polyglot

import common

FORMAT = 2                 # bump when the files change: older databases then ask to be imported again
MIN_GAMES = 3              # importer.cs: Program.MinGames
TOP_FROM = 100             # importer.cs: Program.TopFrom
MEMORY_MB = 640            # what the importer sorts at a time; more makes fewer passes
# How much of an import's time goes into reading; the rest builds the index. PGN is text to work through.
READ_SHARE = {".si5": 0.05, ".pgn": 0.4}
DATABASES_DIR = os.path.join(common.DATA_DIR, "databases")
BIN_DIR = os.path.join(common.DATA_DIR, "bin")
IMPORTER_SOURCE = os.path.join(common.SRC_DIR, "importer.cs")
COMPILERS = [rf"C:\Windows\Microsoft.NET\{fw}\v4.0.30319\csc.exe" for fw in ("Framework64", "Framework")]
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
IMPORTING, OLD = ".importing", ".old"   # endings of folders an interrupted import leaves behind

_U64 = struct.Struct("<Q")
_GAME = struct.Struct("<QIIIIIHHHBBI")
_RATINGS = struct.Struct("<IHH")            # a game's date and ratings, from byte 24 of its record
RESULTS = ("*", "1-0", "0-1", "1/2-1/2")
_building = threading.Lock()
_importer_cache = {}


def importer_exe(bin_dir=BIN_DIR):
    """The compiled importer, built now if it's missing or its source has changed."""
    try:
        st = os.stat(IMPORTER_SOURCE)
        stamp = (bin_dir, st.st_mtime_ns, st.st_size)
    except OSError:
        stamp = None
    if stamp is not None and stamp in _importer_cache and os.path.isfile(_importer_cache[stamp]):
        return _importer_cache[stamp]
    with open(IMPORTER_SOURCE, "rb") as f:
        version = hashlib.sha1(f.read()).hexdigest()[:12]
    exe = os.path.join(bin_dir, f"importer-{version}.exe")
    with _building:
        if not os.path.isfile(exe):
            _build(exe, bin_dir)
    if stamp is not None:
        _importer_cache[stamp] = exe
    return exe


def _build(exe, bin_dir):
    compiler = next((c for c in COMPILERS if os.path.isfile(c)), None)
    if compiler is None:
        raise RuntimeError("Windows' C# compiler (.NET Framework 4) wasn't found, and importing needs it")
    os.makedirs(bin_dir, exist_ok=True)
    building = f"{exe}.{os.getpid()}.tmp"
    done = subprocess.run(
        [compiler, "/nologo", "/unsafe", "/optimize+", "/platform:x64", f"/out:{building}", IMPORTER_SOURCE],
        capture_output=True, text=True, errors="replace", creationflags=NO_WINDOW, timeout=120, check=False)
    if done.returncode or not os.path.isfile(building):
        raise RuntimeError(f"The importer couldn't be built: {(done.stdout or done.stderr).strip()[:300]}")
    os.replace(building, exe)
    for name in os.listdir(bin_dir):
        if name.startswith("importer-") and name != os.path.basename(exe):
            try:
                os.remove(os.path.join(bin_dir, name))
            except OSError:
                pass   # still running for another window


def write_keys(path):
    """The Polyglot numbers, so the importer hashes positions as python-chess does."""
    with open(path, "wb") as f:
        f.write(struct.pack("<781Q", *chess.polyglot.POLYGLOT_RANDOM_ARRAY))


def source_stamp(path):
    """Size and time of a database's files, to notice a newer version; None if it's gone."""
    base, ext = os.path.splitext(path)
    files = [path] if ext.lower() == ".pgn" else [base + e for e in (".si5", ".sg5", ".sn5")]
    try:
        stats = [os.stat(f) for f in files]
    except OSError:
        return None
    return {"size": sum(s.st_size for s in stats), "mtime": max(s.st_mtime for s in stats)}


def _varint(buf, at):
    value = shift = 0
    while True:
        b = buf[at]
        at += 1
        value |= (b & 127) << shift
        if b < 128:
            return value, at
        shift += 7


def rating_group(cell):
    """Which of a move's average ratings a rated cell counts towards: band * 3 + era."""
    period = cell // 3 % 17
    return cell // 51 * 3 + (2 if period >= 15 else 1 if period >= 13 else 0)


def move_uci(code):
    """A stored move as UCI, e.g. 'e7e8q'."""
    move = chess.Move(code & 63, code >> 6 & 63, (code >> 12) or None)
    return move.uci()


class Reader:
    """One imported database, open for lookups. The files are mapped, not loaded."""

    def __init__(self, folder):
        self.folder = folder
        self._maps = []
        try:
            with open(os.path.join(folder, "meta.json"), encoding="utf-8") as f:
                self.meta = json.load(f)
            self._games, self._moves, self._keys, self._offsets, self._tree = (
                self._map(n, random_access=(n != "moves.bin"))
                for n in ("games.bin", "moves.bin", "keys.bin", "offsets.bin", "tree.bin"))
            self._names = {
                k: self._map(f"{k}.bin", random_access=True)
                for k in ("players", "events", "sites", "rounds")
            }
        except Exception:
            self.close()
            raise
        self.game_count = len(self._games) // _GAME.size
        self.position_count = len(self._keys) // 8
        self._top_from = TOP_FROM if self.meta.get("format", 1) >= 2 else 5000
        self._name_meta = {}
        for kind, buf in self._names.items():
            if len(buf) >= 4:
                count = struct.unpack_from("<I", buf)[0]
                self._name_meta[kind] = (count, 4 + 4 * (count + 1))
            else:
                self._name_meta[kind] = (0, 0)
        # Per-instance bounded caches (bound to closures so Reader GC isn't retained by class state)
        self._name_cached = functools.lru_cache(maxsize=8192)(self._name_uncached)
        self._pos_cached = functools.lru_cache(maxsize=512)(self._position_by_key_uncached)
        self._cells_cached = functools.lru_cache(maxsize=1024)(self._position_cells_uncached)

    def _map(self, name, random_access=False):
        path = os.path.join(self.folder, name)
        if not os.path.getsize(path):
            return b""
        with open(path, "rb") as f:
            m = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
        if random_access and hasattr(m, "madvise") and hasattr(mmap, "MADV_RANDOM"):
            try:
                m.madvise(mmap.MADV_RANDOM)
            except OSError:
                pass
        self._maps.append(m)
        return m

    def close(self):
        maps, self._maps = self._maps, []
        for m in maps:
            m.close()
        for cache in ("_name_cached", "_pos_cached", "_cells_cached"):
            fn = getattr(self, cache, None)
            if fn is not None:
                fn.cache_clear()

    def _find(self, key):
        """The position's place in the index, or None.

        Polyglot Zobrist keys are uniformly distributed over [0, 2^64), so an initial uniform-rank
        probe followed by an exponential bracket lands within a page or two on cold lookups while
        keeping O(log n) worst-case probes on skewed key distributions.
        """
        n = self.position_count
        if not n:
            return None
        read, keys = _U64.unpack_from, self._keys
        lo, hi = 0, n
        est = min(n - 1, (key * n) >> 64)
        k_est = read(keys, est * 8)[0]
        if k_est == key:
            return est
        if k_est < key:
            lo = est + 1
            if lo < hi:
                step = 64
                probe = min(hi - 1, lo + step)
                k_p = read(keys, probe * 8)[0]
                while probe < hi - 1 and k_p < key:
                    lo = probe + 1
                    step <<= 2
                    probe = min(hi - 1, lo + step)
                    k_p = read(keys, probe * 8)[0]
                if k_p == key:
                    return probe
                if k_p < key:
                    return None
                hi = probe
        else:
            hi = est
            if lo < hi:
                step = 64
                probe = max(lo, hi - 1 - step)
                k_p = read(keys, probe * 8)[0]
                while probe > lo and k_p > key:
                    hi = probe
                    step <<= 2
                    probe = max(lo, hi - 1 - step)
                    k_p = read(keys, probe * 8)[0]
                if k_p == key:
                    return probe
                if k_p > key:
                    return None
                lo = probe + 1
        while lo < hi:
            mid = (lo + hi) // 2
            k_mid = read(keys, mid * 8)[0]
            if k_mid < key:
                lo = mid + 1
            elif k_mid > key:
                hi = mid
            else:
                return mid
        return None

    def _position_by_key_uncached(self, key):
        i = self._find(key)
        if i is None:
            return None
        at, end = struct.unpack_from("<QQ", self._offsets, i * 8)
        buf = self._tree
        games, at = _varint(buf, at)
        count, at = _varint(buf, at)
        moves = []
        for _ in range(count):
            code = buf[at] | buf[at + 1] << 8
            used, at = _varint(buf, at + 2)
            cells, groups = {}, []
            for _ in range(used):
                cell = buf[at]
                cells[cell], at = _varint(buf, at + 1)
                if cell >= 51:
                    group = rating_group(cell)
                    if not groups or groups[-1] != group:
                        groups.append(group)
            ratings = dict(zip(groups, struct.unpack_from(f"<{len(groups)}H", buf, at), strict=True))
            at += 2 * len(groups)
            moves.append({"move": move_uci(code) if code else None, "cells": cells, "ratings": ratings})
        top = None
        if games >= self._top_from:
            top = []
            for _ in range(3):
                n, at = _varint(buf, at)
                top.append(list(struct.unpack_from(f"<{n}I", buf, at)))
                at += 4 * n
        return {"games": games, "moves": moves, "top": top, "list": (at, end)}

    def _position_cells_uncached(self, key):
        """Lightweight decode for tree expansion: [(move_uci_or_None, cells_dict)] without ratings/top."""
        i = self._find(key)
        if i is None:
            return None
        at = _U64.unpack_from(self._offsets, i * 8)[0]
        buf = self._tree
        _, at = _varint(buf, at)
        count, at = _varint(buf, at)
        moves = []
        for _ in range(count):
            code = buf[at] | buf[at + 1] << 8
            used, at = _varint(buf, at + 2)
            cells = {}
            last_group = -1
            n_groups = 0
            for _ in range(used):
                cell = buf[at]
                cells[cell], at = _varint(buf, at + 1)
                if cell >= 51:
                    group = rating_group(cell)
                    if group != last_group:
                        last_group = group
                        n_groups += 1
            at += 2 * n_groups
            moves.append((move_uci(code) if code else None, cells))
        return tuple(moves)

    def position_by_key(self, key):
        return self._pos_cached(key)

    def position_cells(self, key):
        return self._cells_cached(key)

    def position(self, board):
        """How the games went on from a position: {"games", "moves": [{"move", "cells", "ratings"}],
        "top": game numbers for each era or None, "list": (start, end)}. None below MIN_GAMES games."""
        return self._pos_cached(chess.polyglot.zobrist_hash(board))

    def game_ids(self, position):
        """The numbers of every game that reached a position (as `position` returned it), in order."""
        at, end = position["list"]
        buf, game = self._tree[at:end], 0
        value = shift = 0
        for b in buf:
            value |= (b & 127) << shift
            if b < 128:
                game += value
                yield game
                value = shift = 0
            else:
                shift += 7

    def ratings(self, ids):
        """(number, White's rating, Black's rating, year) of each game."""
        read, games = _RATINGS.unpack_from, self._games
        for i in ids:
            date, white, black = read(games, i * _GAME.size + 24)
            yield i, white, black, date >> 9

    def _name_uncached(self, kind, number):
        count, base = self._name_meta[kind]
        if number == 0xFFFFFFFF or number >= count:
            return ""
        buf = self._names[kind]
        start, end = struct.unpack_from("<II", buf, 4 + 4 * number)
        return buf[base + start:base + end].decode("utf-8", "replace")

    def _name(self, kind, number):
        if number == 0xFFFFFFFF:
            return ""
        return self._name_cached(kind, number)

    def game_moves(self, number):
        """One game's moves as UCI, without reading player/event/site/round string tables."""
        if not 0 <= number < self.game_count:
            raise IndexError("No such game")
        first, plies = struct.unpack_from("<Q24xH", self._games, number * _GAME.size)
        return [move_uci(c) for c in struct.unpack_from(f"<{plies}H", self._moves, first * 2)]

    def game_summary(self, number):
        """Game metadata for the Explorer's top-games table (skips site & round string tables)."""
        if not 0 <= number < self.game_count:
            raise IndexError("No such game")
        _, white, black, event, _, date, we, be, plies, result, _, _ = _GAME.unpack_from(
            self._games, number * _GAME.size)
        return {
            "id": number, "white": self._name("players", white), "black": self._name("players", black),
            "white_elo": we, "black_elo": be, "event": self._name("events", event),
            "year": date >> 9, "month": date >> 5 & 15, "day": date & 31,
            "result": RESULTS[result], "plies": plies,
        }

    def game(self, number, moves=True):
        """One game's details, with its moves as UCI."""
        if not 0 <= number < self.game_count:
            raise IndexError("No such game")
        first, white, black, event, site, date, we, be, plies, result, _, rnd = _GAME.unpack_from(
            self._games, number * _GAME.size)
        out = {
            "id": number, "white": self._name("players", white), "black": self._name("players", black),
            "white_elo": we, "black_elo": be, "event": self._name("events", event), "site": self._name("sites", site),
            "round": self._name("rounds", rnd), "year": date >> 9, "month": date >> 5 & 15, "day": date & 31,
            "result": RESULTS[result], "plies": plies,
        }
        if moves:
            out["moves"] = [move_uci(c) for c in struct.unpack_from(f"<{plies}H", self._moves, first * 2)]
        return out


class Library:
    """The databases in data/databases, and the one import that may be running."""

    def __init__(self, root=DATABASES_DIR, bin_dir=BIN_DIR, threads=None):
        self.root = root
        self.bin_dir = bin_dir
        # Half the machine, and the importer runs at low priority: the app and the computer stay usable
        self.threads = threads or max(1, (os.cpu_count() or 2) // 2)
        self._lock = threading.RLock()
        self._idle = threading.Condition(self._lock)   # told each time a lookup ends
        self._readers = {}
        self._lookups = {}                             # database id: lookups going on in its files
        self._closing = set()
        self._job = None
        self._clean_up()

    # ------------------------------------------------------------------ the databases

    def _clean_up(self):
        """Remove what an import that was cut short left behind."""
        if not os.path.isdir(self.root):
            return
        for name in os.listdir(self.root):
            path = os.path.join(self.root, name)
            if (name.endswith(OLD) and not os.path.isdir(path[:-len(OLD)])
                    and os.path.isfile(os.path.join(path, "meta.json"))):
                os.replace(path, path[:-len(OLD)])   # stopped between the two renames: put it back
            elif name.endswith((IMPORTING, OLD)):
                shutil.rmtree(path, ignore_errors=True)

    def databases(self):
        out = []
        with self._lock:
            names = sorted(os.listdir(self.root)) if os.path.isdir(self.root) else []
            for name in names:
                if name.endswith((IMPORTING, OLD)):
                    continue
                try:
                    with open(os.path.join(self.root, name, "meta.json"), encoding="utf-8") as f:
                        meta = json.load(f)
                except (OSError, ValueError):
                    continue
                stamp = source_stamp(meta.get("source", ""))
                out.append({
                    **meta, "id": name, "outdated": meta.get("format") != FORMAT,
                    "source_found": stamp is not None,
                    "source_changed": stamp is not None and stamp != meta.get("source_stamp"),
                })
        return sorted(out, key=lambda d: d["name"].lower())

    def _folder(self, db_id):
        """A database's folder; exact directory match rejects paths, drive letters, and case aliases
        without calling source_stamp() or reading meta.json for every database."""
        if (not isinstance(db_id, str) or not db_id or db_id.endswith((IMPORTING, OLD))
                or not os.path.isdir(self.root) or db_id not in os.listdir(self.root)):
            raise ValueError("That database isn't there any more")
        folder = os.path.join(self.root, db_id)
        if not os.path.isfile(os.path.join(folder, "meta.json")):
            raise ValueError("That database isn't there any more")
        return folder

    def reader(self, db_id):
        with self._lock:
            if db_id not in self._readers:
                self._readers[db_id] = Reader(self._folder(db_id))
            return self._readers[db_id]

    @contextlib.contextmanager
    def using(self, db_id):
        """A database's reader for one lookup. An update or removal waits until it's done."""
        with self._lock:
            self._idle.wait_for(lambda: db_id not in self._closing)
            reader = self.reader(db_id)
            self._lookups[db_id] = self._lookups.get(db_id, 0) + 1
        try:
            yield reader
        finally:
            with self._lock:
                self._lookups[db_id] -= 1
                self._idle.notify_all()

    def _release(self, db_id):
        """Close a database's files, once the lookups in them have ended. The caller holds the lock,
        keeps new lookups out with `_closing`, and gives it back with `_reopen`."""
        self._closing.add(db_id)
        self._idle.wait_for(lambda: not self._lookups.get(db_id), timeout=90)
        reader = self._readers.pop(db_id, None)
        if reader is not None:
            reader.close()

    def _reopen(self, db_id):
        self._closing.discard(db_id)
        self._idle.notify_all()

    def finder(self):
        """The importer, which also searches, and the keys file it needs."""
        exe = importer_exe(self.bin_dir)
        keys = os.path.join(self.bin_dir, "polyglot.bin")
        with _building:
            if not os.path.isfile(keys):
                write_keys(keys + ".tmp")
                os.replace(keys + ".tmp", keys)
        return exe, keys

    def rename(self, db_id, name):
        name = " ".join(str(name or "").split())[:80]
        with self._lock:
            path = os.path.join(self._folder(db_id), "meta.json")
            if not name:
                raise ValueError("Give the database a name")
            with open(path, encoding="utf-8") as f:
                meta = json.load(f)
            common.atomic_write_json(path, {**meta, "name": name, "renamed": True})
            if self._job and self._job["state"] == "running" and self._job["replace"] == db_id:
                self._job.update(name=name, renamed=True)   # for the new version too

    def remove(self, db_id):
        with self._lock:
            if self._job and self._job["state"] == "running" and self._job["replace"] == db_id:
                raise ValueError("This database is being updated. Cancel that first.")
            folder = self._folder(db_id)
            self._release(db_id)
            try:
                os.replace(folder, folder + OLD)
                # meta.json goes first, so a leftover is never put back
                os.remove(os.path.join(folder + OLD, "meta.json"))
            finally:
                self._reopen(db_id)
        shutil.rmtree(folder + OLD, ignore_errors=True)

    # ------------------------------------------------------------------ importing

    def start(self, source, replace=None):
        """Import a PGN file or SCID 5 database in the background; `replace`: the database it's a new version of,
        which stays in use until the new one is complete."""
        source = os.path.abspath(source or "")
        kind = os.path.splitext(source)[1].lower()
        if kind not in READ_SHARE:
            raise ValueError("Choose a PGN file (.pgn) or a SCID 5 database (.si5). Unpack a .zip or .7z first")
        stamp = source_stamp(source)
        if stamp is None:
            raise ValueError("That file isn't there" if kind == ".pgn"
                             else "The .si5, .sg5 and .sn5 files must be in the same folder")
        with self._lock:
            if self._job and self._job["state"] == "running":
                raise ValueError("Another import is running")
            if replace is not None:
                self._folder(replace)
            renamed = next((d["name"] for d in self.databases() if d["id"] == replace and d.get("renamed")), None)
            os.makedirs(self.root, exist_ok=True)
            needed = stamp["size"] + 500_000_000
            if stamp["size"] > 50_000_000 and shutil.disk_usage(self.root).free < needed:
                raise ValueError(f"Not enough free disk space: this import needs about {needed / 1e9:.0f} GB")
            name = os.path.splitext(os.path.basename(source))[0]
            slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "database"
            db_id, n = replace or slug, 2
            while replace is None and os.path.exists(os.path.join(self.root, db_id)):
                db_id, n = f"{slug}-{n}", n + 1
            job = self._job = {
                "state": "running", "id": db_id, "replace": replace, "name": renamed or name.replace("_", " "),
                "renamed": bool(renamed), "source": source, "kind": kind,
                "stamp": stamp, "stage": "prepare", "done": 0, "total": 0, "started": time.time(),
                "index_started": None, "finished": None, "error": None, "process": None, "cancel": False,
            }
            job["thread"] = threading.Thread(target=self._run, args=(job,), daemon=True)
            job["thread"].start()
        return self.status()

    def _run(self, job):
        folder = os.path.join(self.root, job["id"])
        building = folder + IMPORTING
        try:
            exe = importer_exe(self.bin_dir)
            shutil.rmtree(building, ignore_errors=True)
            os.makedirs(building)
            keys = os.path.join(building, "polyglot.bin")
            write_keys(keys)
            result = self._run_importer(job, [exe, job["source"], building, keys, str(self.threads), str(MEMORY_MB)])
            os.remove(keys)
            if source_stamp(job["source"]) != job["stamp"]:
                raise RuntimeError("The database changed while it was being read. Try again when it's done copying.")
            size = sum(e.stat().st_size for e in os.scandir(building))
            with self._lock:
                if job["cancel"]:
                    raise InterruptedError
                common.atomic_write_json(os.path.join(building, "meta.json"), {
                    "format": FORMAT, "name": job["name"], "renamed": job["renamed"],
                    "source": job["source"], "source_stamp": job["stamp"],
                    "imported": time.time(), "size": size, "games": result["games"], "plies": result["plies"],
                    "positions": result["positions"], "skipped": result["skipped"],
                    "seconds": round(time.time() - job["started"], 1),
                })
                self._release(job["id"])
                try:
                    if os.path.isdir(folder):
                        os.replace(folder, folder + OLD)
                    os.replace(building, folder)
                finally:
                    self._reopen(job["id"])
                job.update(state="done", finished=time.time(), result=result)
            shutil.rmtree(folder + OLD, ignore_errors=True)
        except Exception as exc:
            shutil.rmtree(building, ignore_errors=True)
            with self._lock:
                stopped = job["cancel"]
                job.update(state="cancelled" if stopped else "failed", finished=time.time(),
                           error=None if stopped else str(exc))

    def _run_importer(self, job, command):
        with self._lock:
            if job["cancel"]:
                raise InterruptedError
            process = job["process"] = subprocess.Popen(
                command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                creationflags=NO_WINDOW)
        last = {}
        with process:
            for line in process.stdout:
                try:
                    last = json.loads(line)
                except ValueError:
                    continue
                if "stage" in last:
                    with self._lock:
                        if last["stage"] == "index" and job["index_started"] is None:
                            job["index_started"] = time.time()
                        job.update(stage=last["stage"], done=last["done"], total=last["total"])
        if process.returncode or not last.get("done") or "games" not in last:
            raise RuntimeError(last.get("error") or f"The importer stopped unexpectedly (code {process.returncode})")
        return last

    def status(self):
        """The running or last import, for the page: how far, how long so far, and how much longer."""
        with self._lock:
            job = self._job
            if job is None:
                return None
            now = job["finished"] or time.time()
            part = job["done"] / job["total"] if job["total"] else 0.0
            share = READ_SHARE[job["kind"]]
            done = {"read": share * part, "index": share + (1 - share) * part}.get(job["stage"], 0.0)
            left = None
            if job["state"] == "running" and job["index_started"] and part > 0.03:
                left = (now - job["index_started"]) * (1 - part) / part
            elif job["state"] == "running" and job["kind"] == ".pgn" and done > 0.04:
                left = (now - job["started"]) * (1 - done) / done      # reading takes long enough to go by
            return {
                "state": job["state"], "id": job["id"], "replace": job["replace"], "name": job["name"],
                "stage": job["stage"], "done": job["done"], "total": job["total"],
                "unit": "bytes" if job["kind"] == ".pgn" else "games",
                "fraction": 1.0 if job["state"] == "done" else round(done, 4),
                "elapsed": round(now - job["started"], 1), "remaining": None if left is None else round(left, 1),
                "error": job["error"],
            }

    def cancel(self, wait=0.0):
        """Stop the running import and delete what it wrote; the databases stay as they were."""
        with self._lock:
            job = self._job
            if not job or job["state"] != "running":
                return False
            job["cancel"] = True
            if job["process"] is not None:
                job["process"].kill()
        if wait:
            job["thread"].join(wait)
        return True

    def dismiss(self):
        """Forget a finished import, so the page stops showing it."""
        with self._lock:
            if self._job and self._job["state"] != "running":
                self._job = None

    def close(self):
        """For shutting down: no importer left running, no files held open."""
        self.cancel(wait=5.0)
        with self._lock:
            for db_id in list(self._readers):
                self._release(db_id)
                self._reopen(db_id)
