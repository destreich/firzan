"""Single-writer SQLite unit of work. JSON files remain portable rollback exports."""

import copy
import functools
import json
import os
import shutil
import sqlite3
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
        self.meta = {}
        self.extra = {}
        self.log = Path(app.review_log_path)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS documents(name TEXT PRIMARY KEY, body TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, response TEXT NOT NULL)")
            saved = dict(db.execute("SELECT name, body FROM documents"))
            if saved:
                for name, store in self.stores.items():
                    store.data = json.loads(saved[name])
                self.events = json.loads(saved["events"])
                self.extra = json.loads(saved["extra"])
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

    def documents(self):
        return dict(events=self.events, extra=self.extra, **{k: v.data for k, v in self.stores.items()})

    def persist(self, db):
        db.executemany(
            "INSERT OR REPLACE INTO documents VALUES (?,?)",
            ((k, json.dumps(v, separators=(",", ":"))) for k, v in self.documents().items()),
        )

    def export(self):
        try:
            folder = self.path.parent / "backups"
            folder.mkdir(exist_ok=True)
            target = folder / time.strftime("training-%Y-%m-%d.sqlite3")
            if not target.exists():
                tmp = target.with_suffix(".tmp")
                with closing(sqlite3.connect(self.path)) as source, closing(sqlite3.connect(tmp)) as dest:
                    source.backup(dest)
                os.replace(tmp, target)
                for old in sorted(folder.glob("training-*.sqlite3"))[:-10]:
                    old.unlink()
            for store in self.stores.values():
                if store.data or Path(store.path).exists():
                    common.atomic_write_json(store.path, store.data)
                    if hasattr(store, "_maybe_backup"):
                        store._maybe_backup()
            if self.events or self.log.exists():
                temp = self.log.with_suffix(".tmp")
                temp.write_text(
                    "".join(json.dumps(e, separators=(",", ":")) + "\n" for e in self.events), encoding="utf8"
                )
                os.replace(temp, self.log)
            common.atomic_write_json(str(self.path.parent / "training-extra.json"), self.extra)
            self.warning = ""
        except (OSError, sqlite3.Error) as exc:
            self.warning = f"SQLite saved. Backup or JSON export needs attention. {exc}"

    def flush(self):
        if not self.busy:
            with closing(sqlite3.connect(self.path)) as db, db:
                self.persist(db)
            self.export()

    def execute(self, operation, args, kwargs, request):
        app = self.app
        req_id = str(request.get("request_id") or "")
        with closing(sqlite3.connect(self.path)) as db:
            if req_id:
                hit = db.execute("SELECT response FROM requests WHERE id=?", (req_id,)).fetchone()
                if hit:
                    result = json.loads(hit[0])
                    result["training"] = training.dashboard(app)
                    return result
            saved = copy.deepcopy(self.documents())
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
                        if operation.__name__ != "training_action":
                            fn_name = operation.__name__
                            if fn_name == "record_game_attempt":
                                training.session(app, "review")["games"] += 1
                            if fn_name.startswith(("record_", "undo_", "regrade_")):
                                training.rebuild(app)
                                result["training"] = training.dashboard(app)
                        self.persist(db)
                        if req_id:
                            db.execute(
                                "INSERT INTO requests VALUES (?,?)",
                                (req_id, json.dumps({k: v for k, v in result.items() if k != "training"})),
                            )
            except Exception:
                for key, store in self.stores.items():
                    store.data = saved[key]
                self.events, self.extra = saved["events"], saved["extra"]
                app._last_record_undo, app._last_opening_undo = undo
                app.exercises, app.exercises_by_id, app._missed_new_ids = cards
                raise
            finally:
                self.busy = False
                self.meta = {}
        if result is not None and not (operation.__name__ == "training_action" and args[0].get("action") == "touch"):
            self.export()
        return result

    def append(self, event):
        event["attempt_id"] = self.meta.get("attempt_id") or uuid.uuid4().hex
        event["study"] = self.meta.get("study") or {}
        if event["study"] and not event["study"].get("session"):
            event["study"]["session"] = training.session(self.app, "review")["id"]
        prog = self.app.rep_progress if event["kind"] == "opening" else self.app.progress
        prog.data[event["id"]].update(version=uuid.uuid4().hex, attempt_id=event["attempt_id"])
        self.events.append(event)
        self.flush()

    def undo(self, key):
        for i in range(len(self.events) - 1, -1, -1):
            event = self.events[i]
            if event.get("id") == key:
                self.events.pop(i)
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
