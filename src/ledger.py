"""Single-writer SQLite unit of work. JSON files remain portable rollback exports."""

import copy
import functools
import itertools
import json
import os
import shutil
import sqlite3
import threading
import time
import uuid
from contextlib import closing
from pathlib import Path

import common
import training


class Ledger:
    def __init__(self, app, directory):
        self.app = app
        self.path = Path(directory) / "training.sqlite3"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.stores = dict(
            exercises=app.progress, openings=app.rep_progress, games=app.guess_history, missed=app.missed_moves
        )
        self.warning = ""
        self.busy = False
        self.version = 0
        self.meta = {}
        self.extra = {}
        self.moves = []  # (time, {old id: new id}) for each time edited lines were found
        self._moves_version = 0
        self._ratings_cache = {}
        self.log = Path(app.review_log_path)
        with closing(self._connect()) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS documents(name TEXT PRIMARY KEY, body TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, response TEXT NOT NULL)")
            saved = dict(db.execute("SELECT name, body FROM documents"))
            if saved:
                for name, store in self.stores.items():
                    store.data = json.loads(saved[name])
                self.events = json.loads(saved["events"])
                self.extra = json.loads(saved["extra"])
                self.extra.pop("sessions", None)
            else:
                archive = self.path.parent / "before-sqlite"
                archive.mkdir(exist_ok=True)
                for file in [self.log, *(Path(store.path) for store in self.stores.values())]:
                    if file.exists() and not (archive / file.name).exists():
                        shutil.copy2(file, archive / file.name)
                if any(getattr(s, "_save_blocked", False) for s in self.stores.values()):
                    raise OSError("Fix unreadable progress before importing.")
                self.events = (
                    [json.loads(line) for line in self.log.read_text(encoding="utf8").splitlines() if line.strip()]
                    if self.log.exists()
                    else []
                )
                if not all(isinstance(e, dict) for e in self.events):
                    raise ValueError("Review history contains an invalid event. Originals retained.")
                for key in ("games", "missed"):
                    store = self.stores[key]
                    if (
                        Path(store.path).exists()
                        and json.loads(Path(store.path).read_text(encoding="utf8")) != store.data
                    ):
                        raise ValueError(f"Check {store.path} before migration. Originals retained.")
                self.persist(db)
                if self.documents() != {k: json.loads(v) for k, v in db.execute("SELECT name,body FROM documents")}:
                    raise ValueError("Import verification failed")
        for store in self.stores.values():
            store.ledger = self
        self.export()

    def _connect(self, path=None):
        return sqlite3.connect(self.path if path is None else path, timeout=15.0)

    def align_reviews(self, hour):
        """Migrate legacy times once and keep both queues on the configured local boundary."""
        app = self.app
        previous = self.extra.get("review_hour")
        schedules = (app.progress, app.rep_progress)
        if previous != hour:
            old_hour = hour if previous is None else previous
            originals = [p.data for p in schedules]
            try:
                for progress in schedules:
                    progress.data = copy.deepcopy(progress.data)
                    for entry in progress.data.values():
                        progress.align_review(entry, old_hour, hour)
                self.extra["review_hour"] = hour
                with closing(self._connect()) as db, db:
                    self.persist(db)
            except Exception:
                for progress, original in zip(schedules, originals, strict=True):
                    progress.data = original
                if previous is None:
                    self.extra.pop("review_hour", None)
                else:
                    self.extra["review_hour"] = previous
                raise
            # Undoing the latest grade must not bring back the previous start hour.
            for undo in (app._last_record_undo, app._last_opening_undo):
                if undo:
                    app.progress.align_review(undo["snapshot"], old_hour, hour)
        for progress in schedules:
            progress.day_hour = hour
        if previous != hour:
            self.export()

    def documents(self):
        return dict(events=self.events, extra=self.extra, **{k: v.data for k, v in self.stores.items()})

    def persist(self, db):
        db.executemany(
            "INSERT OR REPLACE INTO documents VALUES (?,?)",
            ((k, json.dumps(v, separators=(",", ":"))) for k, v in self.documents().items()),
        )
        self.version += 1

    def replace(self, data):
        """Another computer's training history in place of this one's: all of it, or nothing."""
        app, saved = self.app, self.documents()

        def put(docs):
            for name, store in self.stores.items():
                store.data = docs[name]
            self.events, self.extra = docs["events"], docs["extra"]

        put({name: data[name] for name in saved})
        self._ratings_cache.clear()
        try:
            with closing(self._connect()) as db, db:
                self.persist(db)
        except Exception:
            put(saved)
            self._ratings_cache.clear()
            raise
        app._last_record_undo = app._last_opening_undo = None
        self.export()

    def export(self):
        try:
            folder = self.path.parent / "backups"
            folder.mkdir(exist_ok=True)
            target = folder / time.strftime("training-%Y-%m-%d.sqlite3")
            if not target.exists():
                tmp = target.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
                try:
                    with closing(self._connect()) as source, closing(self._connect(tmp)) as dest:
                        source.backup(dest)
                    common.replace_with_retry(tmp, target)
                finally:
                    try:
                        tmp.unlink(missing_ok=True)
                    except OSError:
                        pass
                for old in sorted(folder.glob("training-*.sqlite3"))[:-10]:
                    try:
                        old.unlink()
                    except OSError:
                        pass
            for store in self.stores.values():
                if store.data or Path(store.path).exists():
                    common.atomic_write_json(store.path, store.data)
                    if hasattr(store, "_maybe_backup"):
                        store._maybe_backup()
            if self.events or self.log.exists():
                common.atomic_write_bytes(
                    str(self.log),
                    "".join(json.dumps(e, separators=(",", ":")) + "\n" for e in self.events).encode("utf-8"),
                )
            common.atomic_write_json(str(self.path.parent / "training-extra.json"), self.extra)
            self.warning = ""
        except (OSError, sqlite3.Error) as exc:
            self.warning = f"SQLite saved. Backup or JSON export needs attention. {exc}"

    def flush(self):
        if not self.busy:
            with closing(self._connect()) as db, db:
                self.persist(db)
            self.export()

    def execute(self, operation, args, kwargs, request):
        app = self.app
        req_id = str(request.get("request_id") or "")
        with closing(self._connect()) as db:
            if req_id:
                hit = db.execute("SELECT response FROM requests WHERE id=?", (req_id,)).fetchone()
                if hit:
                    result = json.loads(hit[0])
                    result["training"] = training.dashboard(app)
                    return result
            saved = copy.deepcopy(self.documents())
            saved_moves = list(self.moves)
            undo = app._last_record_undo, app._last_opening_undo
            cards = app.exercises, app.exercises_by_id, app._missed_new_ids.copy()
            self.busy = True
            try:
                with db:
                    self.meta = request
                    key = request.get("line_id") or request.get("exercise_id")
                    if key:
                        prog = app.rep_progress if request.get("line_id") else app.progress
                        current = prog.data.get(key, {})
                        if "version" in request and request["version"] != current.get("version", ""):
                            raise ValueError("This card changed in another window. Reload the queue.")
                        if request.get("edit_attempt") and request["edit_attempt"] != current.get("attempt_id"):
                            raise ValueError("This review is no longer current.")
                    result = operation(app, *args, **kwargs)
                    if result is not None:
                        fn_name = operation.__name__
                        if fn_name.startswith(("record_", "undo_", "regrade_")):
                            result["training"] = training.dashboard(app)
                        self.persist(db)
                        if req_id:
                            db.execute(
                                "INSERT INTO requests VALUES (?,?)",
                                (req_id, json.dumps({k: v for k, v in result.items() if k != "training"})),
                            )
                            db.execute(
                                "DELETE FROM requests WHERE rowid NOT IN "
                                "(SELECT rowid FROM requests ORDER BY rowid DESC LIMIT 200)"
                            )
            except Exception:
                for key, store in self.stores.items():
                    store.data = saved[key]
                self.events, self.extra = saved["events"], saved["extra"]
                if len(self.moves) != len(saved_moves) or self.moves != saved_moves:
                    self.moves = saved_moves
                    self._moves_version += 1
                self._ratings_cache.clear()
                app._last_record_undo, app._last_opening_undo = undo
                app.exercises, app.exercises_by_id, app._missed_new_ids = cards
                raise
            finally:
                self.busy = False
                self.meta = {}
        if result is not None:
            self.export()
        return result

    def append(self, event):
        event["attempt_id"] = self.meta.get("attempt_id") or uuid.uuid4().hex
        event["study"] = self.meta.get("study") or {}
        prog = self.app.rep_progress if event["kind"] == "opening" else self.app.progress
        prog.data[event["id"]].update(version=uuid.uuid4().hex, attempt_id=event["attempt_id"])
        self.events.append(event)
        self._ratings_cache.clear()
        self.flush()

    def load_moves(self, path):
        """Read the log of edited lines (repertoire_migrations.jsonl), oldest first."""
        try:
            with open(path, encoding="utf-8") as f:
                rows = [json.loads(line) for line in f if line.strip()]
            self.moves = [
                (ts, {m["from"]: m["to"] for m in batch})
                for ts, batch in itertools.groupby(rows, key=lambda m: m["ts"])
            ]
        except (OSError, ValueError, KeyError, TypeError):
            self.moves = []  # none yet, or unreadable: edited lines then show only their later reviews
        self._moves_version += 1
        self._ratings_cache.clear()

    def add_moves(self, ts, mapping):
        """Record a batch of repertoire line id migrations and invalidate cached ratings."""
        self.moves.append((ts, dict(mapping)))
        self._moves_version += 1
        self._ratings_cache.clear()

    def item_id(self, event):
        """The id a review's item has now. Editing a line in the repertoire gives it a new id, and
        its earlier reviews keep the old one."""
        item_id = event.get("id")
        for ts, moved in self.moves:
            if event.get("ts", 0) < ts:
                item_id = moved.get(item_id, item_id)
        return item_id

    def _recent_ratings_cached(self, limit):
        key = (limit, self.version, len(self.events), self._moves_version)
        cached = self._ratings_cache.get(key)
        if cached is not None:
            return cached
        out = {}
        for ev in self.events:
            item_id = self.item_id(ev)
            rating = ev.get("rating")
            if not item_id or rating not in (1, 2, 3, 4):
                continue
            bucket = out.get(item_id)
            if bucket is None:
                out[item_id] = [rating]
            else:
                bucket.append(rating)
                if len(bucket) > limit:
                    del bucket[:-limit]
        frozen = {k: tuple(v) for k, v in out.items()}
        if len(self._ratings_cache) > 8:
            self._ratings_cache.clear()
        self._ratings_cache[key] = frozen
        return frozen

    def recent_ratings_map(self, limit=5):
        """Return {item_id: [r1, ..., rk]} (oldest -> newest) of up to `limit` ratings."""
        return {k: list(v) for k, v in self._recent_ratings_cached(limit).items()}

    def recent_ratings(self, item_id, limit=5):
        """Return up to `limit` recent ratings (oldest -> newest) for one item."""
        return list(self._recent_ratings_cached(limit).get(item_id, ()))

    def undo(self, key):
        for i in range(len(self.events) - 1, -1, -1):
            event = self.events[i]
            if event.get("id") == key:
                self.events.pop(i)
                self._ratings_cache.clear()
                self.meta.update(attempt_id=event.get("attempt_id"), study=event.get("study", {}))
                self.flush()
                return True
        return False


def atomic(fn):
    @functools.wraps(fn)
    def apply(app, *args, **kwargs):
        request = dict(kwargs.pop("request", None) or {})
        with app.lock:
            return app.ledger.execute(fn, args, kwargs, request)

    return apply
