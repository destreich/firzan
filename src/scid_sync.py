"""Strictly read-only SCID 5 (.si5/.sg5/.sn5) discovery, PGN export, and incremental sync.

Safety guarantee:
    Original SCID database files are NEVER opened directly by scid.exe and NEVER written to.
    Before conversion, the .si5/.sg5/.sn5 files are copied read-only into an isolated
    temporary directory, scid.exe exports the temporary copy to a cached PGN file, and the
    temporary directory is deleted immediately afterward.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

import common
import exercises as ex_mod
import games as games_mod
import repertoire as rep_mod
import settings as settings_mod

SCID5_EXTS = (".si5", ".sg5", ".sn5")
MAX_REPORTED_ISSUES = 5  # Per database: how many unreadable games to describe individually

_EXPORT_TCL = r"""lassign $argv baseName outFile errFile
if {$baseName eq "" || $outFile eq ""} {
    exit 2
}
set baseName [file nativename $baseName]
if {[catch { sc_base open SCID5 $baseName } baseId]} {
    if {$errFile ne ""} {
        set ef [open $errFile w]
        puts $ef "Error opening SCID5 database: $baseId"
        close $ef
    }
    exit 1
}
set fp [open $outFile w]
fconfigure $fp -encoding utf-8
set nGames [sc_base numGames $baseId]
for {set i 1} {$i <= $nGames} {incr i} {
    if {[catch { sc_game load $i } err]} {
        continue
    }
    puts $fp [sc_game pgn -tags 1 -comments 1 -var 1 -width 200]
    puts $fp ""
}
close $fp
sc_base close $baseId
exit 0
"""


def database_files(si5_path):
    """Return existing sibling SCID5 files (.si5, .sg5, .sn5) for a given .si5 path."""
    base = os.path.splitext(os.path.abspath(si5_path))[0]
    found = []
    for ext in SCID5_EXTS:
        p = base + ext
        if os.path.isfile(p):
            found.append(p)
    return found


def database_fingerprint(si5_path):
    """Deterministic fingerprint of sizes and mtimes across .si5/.sg5/.sn5 (read-only stat)."""
    parts = []
    for p in database_files(si5_path):
        st = os.stat(p)
        ext = os.path.splitext(p)[1].lower()
        parts.append(f"{ext}:{st.st_size}:{st.st_mtime_ns}")
    return "|".join(parts)


def discover_databases(exercises_dir=None, extra_dbs=()):
    """Find all SCID5 (.si5) databases in exercises_dir plus any explicit extra_dbs."""
    seen = {}
    candidates = []

    if exercises_dir and os.path.isdir(exercises_dir):
        try:
            for entry in sorted(os.scandir(exercises_dir), key=lambda e: e.name.casefold()):
                if entry.is_file() and entry.name.lower().endswith(".si5"):
                    candidates.append(entry.path)
        except OSError:
            pass

    for extra in extra_dbs or ():
        if extra and os.path.isfile(extra) and extra.lower().endswith(".si5"):
            candidates.append(extra)

    dbs = []
    used_names = set()
    for path in candidates:
        norm = os.path.normcase(os.path.abspath(path))
        if norm in seen:
            continue
        seen[norm] = True
        stem = os.path.splitext(os.path.basename(path))[0]
        # The name keys the PGN cache file, sync state, selection, and exercise IDs, so it must
        # be unique (case-insensitively, as on Windows). The first database with a given stem
        # keeps the plain name (preserving existing progress); later same-named databases from
        # other folders get a stable suffix derived from their full path.
        name = stem
        display_name = common.pretty_db_name(stem)
        if name.casefold() in used_names:
            digest = hashlib.sha1(norm.encode("utf-8")).hexdigest()[:6]
            name = f"{stem}~{digest}"
            parent = os.path.basename(os.path.dirname(os.path.abspath(path))) or digest
            display_name = f"{display_name} ({parent})"
        used_names.add(name.casefold())
        dbs.append({
            "name": name,
            "display_name": display_name,
            "si5_path": os.path.abspath(path),
            "base_path": os.path.splitext(os.path.abspath(path))[0],
            "files": database_files(path),
            "fingerprint": database_fingerprint(path),
        })
    return dbs


EXPORT_TIMEOUT_BASE_S = 60          # Startup + small databases
EXPORT_TIMEOUT_PER_MB_S = 5          # Extra time per MB of .si5/.sg5/.sn5 data
EXPORT_TIMEOUT_MAX_S = 30 * 60       # Never hang a sync longer than this


def export_timeout_for(src_files):
    """Seconds to allow scid.exe for an export, scaled by the database's size on disk."""
    total = 0
    for p in src_files:
        try:
            total += os.path.getsize(p)
        except OSError:
            pass
    mb = total / (1024 * 1024)
    return int(min(EXPORT_TIMEOUT_MAX_S, EXPORT_TIMEOUT_BASE_S + EXPORT_TIMEOUT_PER_MB_S * mb))


def export_scid_to_pgn(si5_path, out_pgn_path, scid_dir=None, timeout=None):
    """Convert a SCID5 database to PGN strictly read-only via a temporary copy.

    timeout: seconds for scid.exe; default scales with database size (see export_timeout_for).
    """
    scid_exe = common.find_scid_exe(scid_dir or common.DEFAULT_SCID_DIR)
    if not scid_exe:
        raise FileNotFoundError(
            f"Could not find scid.exe in '{scid_dir}'. Set your SCID 5.2 directory in Settings."
        )
    src_files = database_files(si5_path)
    if not src_files:
        raise FileNotFoundError(f"SCID database not found: {si5_path}")

    if timeout is None:
        timeout = export_timeout_for(src_files)

    common.ensure_parent_dir(out_pgn_path)
    with tempfile.TemporaryDirectory(prefix="scid_drills_ro_") as tmpdir:
        temp_base = os.path.join(tmpdir, "db")
        for src in src_files:
            ext = os.path.splitext(src)[1].lower()
            shutil.copy2(src, temp_base + ext)

        tcl_path = os.path.join(tmpdir, "export.tcl")
        temp_pgn = os.path.join(tmpdir, "out.pgn")
        temp_err = os.path.join(tmpdir, "err.txt")
        with open(tcl_path, "w", encoding="utf-8") as f:
            f.write(_EXPORT_TCL)

        kwargs = {"capture_output": True, "text": True, "timeout": timeout}
        if sys.platform == "win32":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)

        try:
            proc = subprocess.run([scid_exe, tcl_path, temp_base, temp_pgn, temp_err], **kwargs)
        except subprocess.TimeoutExpired:
            raise RuntimeError(
                f"SCID export of {os.path.basename(si5_path)} timed out after {timeout} s"
            ) from None
        err_detail = ""
        if os.path.isfile(temp_err):
            with open(temp_err, encoding="utf-8", errors="replace") as ef:
                err_detail = ef.read().strip()

        if proc.returncode != 0 or not os.path.isfile(temp_pgn):
            msg = err_detail or proc.stderr.strip() or f"scid.exe exited with code {proc.returncode}"
            raise RuntimeError(f"SCID export failed for {os.path.basename(si5_path)}: {msg}")

        tmp_target = out_pgn_path + ".tmp"
        shutil.copyfile(temp_pgn, tmp_target)
        os.replace(tmp_target, out_pgn_path)

    return out_pgn_path


class SyncState:
    """Persists per-database fingerprints and previously seen exercise IDs."""

    def __init__(self, path=None):
        self.path = path or common.SYNC_STATE_PATH
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
            self.dbs = data.get("dbs", {}) if isinstance(data, dict) else {}
        except (OSError, ValueError):
            self.dbs = {}

    def get(self, db_name):
        return self.dbs.get(db_name)

    def update(self, db_name, fingerprint, pgn_path, exercise_ids, game_count, now=None, extra=None):
        now = time.time() if now is None else now
        self.dbs[db_name] = {
            **(extra or {}),
            "fingerprint": fingerprint,
            "pgn_path": pgn_path,
            "last_synced": now,
            "exercise_ids": list(exercise_ids),
            "game_count": int(game_count),
            "exercise_count": len(exercise_ids),
        }

    def save(self):
        common.atomic_write_json(self.path, {"dbs": self.dbs})


def note_change(path, db_name, pgn_path, ids, game_count, extra=None):
    """A book was changed in the app: the next sync starts from what it has now."""
    state = SyncState(path)
    prev = state.get(db_name) or {}
    state.update(db_name, prev.get("fingerprint"), pgn_path, ids, game_count, extra=extra)
    state.save()


def _skip_off(db, pgn_path, prev, off, exported):
    """A book that is off is read only when its file has changed since the last time."""
    return (db["name"] in off and prev is not None and db["name"] not in exported
            and os.path.getmtime(pgn_path) <= (prev.get("last_synced") or 0))


def _off_stats(db, pgn_path, prev, count_key):
    """What is known about a book that is off, from the last time it was read."""
    return {
        "name": db["name"], "display_name": db["display_name"], "si5_path": db["si5_path"], "pgn_path": pgn_path,
        "game_count": prev.get("game_count", 0), count_key: prev.get("exercise_count", 0),
        "exported": False, "added_count": 0, "last_synced": prev.get("last_synced"), "off": True,
    }


def _needs_export(db, prev, pgn_path, force):
    """Whether a book must be copied from SCID (again). A local one lives in the library alone."""
    if db.get("local"):
        return False
    return force or prev is None or prev.get("fingerprint") != db["fingerprint"] or not os.path.isfile(pgn_path)


def _copy_from_scid(db, pgn_path, scid_dir, library):
    """Export a SCID database to its place; the library keeps the version it replaces."""
    if library is None:
        export_scid_to_pgn(db["si5_path"], pgn_path, scid_dir=scid_dir)
        return
    fresh = pgn_path + ".new"
    try:
        export_scid_to_pgn(db["si5_path"], fresh, scid_dir=scid_dir)
        library.store(db, fresh)
    finally:
        if os.path.exists(fresh):
            os.remove(fresh)


def sync_databases(
    selected_dbs,
    scid_dir=None,
    cache_dir=None,
    sync_state_path=None,
    marker_pattern=None,
    force=False,
    progress_cb=None,
    cached_only=False,
    export=True,
    library=None,
    off=(),
):
    """Sync all selected SCID databases (read-only export if changed) and parse all exercises.

    cached_only: just load the PGNs cached by earlier syncs. Nothing is exported and the sync
    state isn't touched, so the next real sync still finds what changed or was added. Databases
    without a cached PGN are skipped. The same goes for sync_repertoires and sync_games.
    export: False reads the books again without looking at SCID (one was added or changed here).
    library: the library.Library that keeps the files in cache_dir, with their earlier versions.
    off: names of books to copy but not to drill. They have their counts in db_stats ("off").

    Returns a dict:
        {
            "exercises": list[Exercise],
            "db_stats": dict[db_name -> stats dict],
            "exported_dbs": list[str],
            "initial_dbs": list[str],
            "new_exercise_ids": list[str],       # newly added exercises in previously synced DBs
            "errors": list[tuple[db_name, str]],
        }
    """
    cache_dir = cache_dir or common.PGN_CACHE_DIR
    os.makedirs(cache_dir, exist_ok=True)
    export = export and not cached_only
    state = SyncState(sync_state_path)
    marker_pattern = marker_pattern or settings_mod.DEFAULT_MARKER_PATTERN

    all_exercises = []
    db_stats = {}
    exported_dbs = []
    initial_dbs = []
    new_exercise_ids = []
    errors = []

    total = len(selected_dbs)
    for idx, db in enumerate(selected_dbs):
        name = db["name"]
        if progress_cb:
            progress_cb(idx, total, f"Checking {db['display_name']}…")

        pgn_path = os.path.join(cache_dir, f"{name}.pgn")
        prev = state.get(name)
        fp = db["fingerprint"]
        needs_export = _needs_export(db, prev, pgn_path, force)
        if not export and not os.path.isfile(pgn_path):
            continue

        if needs_export and export:
            if progress_cb:
                progress_cb(idx, total, f"Exporting {db['display_name']} (read-only)…")
            try:
                _copy_from_scid(db, pgn_path, scid_dir, library)
                exported_dbs.append(name)
            except Exception as exc:
                errors.append((name, str(exc)))
                # Fall back to cached PGN if one exists so the user isn't blocked
                if not os.path.isfile(pgn_path):
                    continue

        if _skip_off(db, pgn_path, prev, off, exported_dbs):
            db_stats[name] = _off_stats(db, pgn_path, prev, "exercise_count")
            continue
        issues = []
        try:
            ex_list, game_count = ex_mod.load_pgn_file(
                pgn_path, db_name=name, marker_pattern=marker_pattern, issues=issues
            )
        except Exception as exc:
            errors.append((name, f"Failed to parse PGN: {exc}"))
            continue

        for e in ex_list:
            e.db_label = db["display_name"]
        cur_ids = [e.id for e in ex_list]
        if cached_only:
            added_ids = []
        elif prev is None:
            initial_dbs.append(name)
            added_ids = []
        else:
            prev_set = set(prev.get("exercise_ids") or ())
            added_ids = [eid for eid in cur_ids if eid not in prev_set]
            added_set = set(added_ids)
            for e in ex_list:
                if e.id in added_set:
                    e.is_new = True
            new_exercise_ids.extend(added_ids)

        now_ts = time.time()
        fresh = not cached_only and (not needs_export or name in exported_dbs)
        if fresh:
            state.update(name, fp, pgn_path, cur_ids, game_count, now=now_ts)
        db_stats[name] = {
            "name": name,
            "display_name": db["display_name"],
            "si5_path": db["si5_path"],
            "pgn_path": pgn_path,
            "game_count": game_count,
            "exercise_count": len(ex_list),
            "exported": name in exported_dbs,
            "initial": name in initial_dbs,
            "added_count": len(added_ids),
            "last_synced": now_ts if fresh else (prev or {}).get("last_synced"),
            "stale": needs_export and name not in exported_dbs,
            "parse_issue_count": len(issues),
            "parse_issues": issues[:MAX_REPORTED_ISSUES],
            "off": name in off,
        }
        if name in off:
            new_exercise_ids = [i for i in new_exercise_ids if i not in cur_ids]
            continue
        all_exercises.extend(ex_list)

    if selected_dbs and not cached_only:
        state.save()
    if progress_cb:
        progress_cb(total, total, "Sync complete.")

    return {
        "exercises": all_exercises,
        "db_stats": db_stats,
        "exported_dbs": exported_dbs,
        "initial_dbs": initial_dbs,
        "new_exercise_ids": new_exercise_ids,
        "errors": errors,
    }


def sync_repertoires(
    repertoire_dbs,
    scid_dir=None,
    cache_dir=None,
    sync_state_path=None,
    force=False,
    cached_only=False,
    export=True,
    library=None,
    off=(),
):
    """Strictly read-only SCID sync for opening repertoire databases."""
    cache_dir = cache_dir or common.REPERTOIRE_CACHE_DIR
    os.makedirs(cache_dir, exist_ok=True)
    export = export and not cached_only
    state = SyncState(sync_state_path or common.REPERTOIRE_SYNC_STATE_PATH)

    all_lines = []
    db_stats = {}
    exported_dbs = []
    new_line_ids = []
    errors = []
    # Per-database {"old": {line_id: path_key}, "new": {...}} so the caller can carry FSRS
    # progress over to lines whose ID changed because the repertoire was edited in SCID.
    line_history = {}

    for db in repertoire_dbs:
        name = db["name"]
        pgn_path = os.path.join(cache_dir, f"{name}.pgn")
        prev = state.get(name)
        fp = db["fingerprint"]
        needs_export = _needs_export(db, prev, pgn_path, force)
        if not export and not os.path.isfile(pgn_path):
            continue

        if needs_export and export:
            try:
                _copy_from_scid(db, pgn_path, scid_dir, library)
                exported_dbs.append(name)
            except Exception as exc:
                errors.append((name, str(exc)))
                if not os.path.isfile(pgn_path):
                    continue

        if _skip_off(db, pgn_path, prev, off, exported_dbs):
            db_stats[name] = _off_stats(db, pgn_path, prev, "line_count")
            continue
        issues = []
        try:
            side = (library.get("repertoire", name) or {}).get("side") if library else ""
            lines_list, game_count = rep_mod.load_repertoire_pgn_file(
                pgn_path, db_name=name, issues=issues, side=side)
        except Exception as exc:
            errors.append((name, f"Failed to parse repertoire PGN: {exc}"))
            continue

        for ln in lines_list:
            ln.db_label = db["display_name"]
        cur_ids = [ln.id for ln in lines_list]
        if prev is not None and not cached_only:
            prev_set = set(prev.get("exercise_ids") or ())
            added_ids = [lid for lid in cur_ids if lid not in prev_set]
            added_set = set(added_ids)
            for ln in lines_list:
                if ln.id in added_set:
                    ln.is_new = True
            new_line_ids.extend(added_ids)
        else:
            added_ids = []

        now_ts = time.time()
        # Keep path history even for a standalone cache, but retry the failed export.
        fresh = not cached_only and (not needs_export or name in exported_dbs)
        if not cached_only:
            cur_paths = {ln.id: rep_mod.line_path_key(ln) for ln in lines_list}
            line_history[name] = {
                "old": dict((prev or {}).get("line_paths") or {}),
                "new": cur_paths,
            }
            state.update(name, fp if fresh else (prev or {}).get("fingerprint"), pgn_path, cur_ids, game_count,
                         now=now_ts if fresh else (prev or {}).get("last_synced", 0), extra={"line_paths": cur_paths})
        db_stats[name] = {
            "name": name,
            "display_name": db["display_name"],
            "si5_path": db["si5_path"],
            "pgn_path": pgn_path,
            "game_count": game_count,
            "line_count": len(lines_list),
            "exported": name in exported_dbs,
            "added_count": len(added_ids),
            "last_synced": now_ts if fresh else (prev or {}).get("last_synced"),
            "stale": needs_export and name not in exported_dbs,
            "parse_issue_count": len(issues),
            "parse_issues": issues[:MAX_REPORTED_ISSUES],
            "off": name in off,
        }
        if name in off:
            new_line_ids = [i for i in new_line_ids if i not in cur_ids]
            continue
        all_lines.extend(lines_list)

    if repertoire_dbs and not cached_only:
        state.save()

    return {
        "lines": all_lines,
        "db_stats": db_stats,
        "exported_dbs": exported_dbs,
        "new_line_ids": new_line_ids,
        "line_history": line_history,
        "errors": errors,
    }


def sync_games(game_dbs, scid_dir=None, cache_dir=None, sync_state_path=None, force=False, cached_only=False,
               export=True, library=None):
    """Strictly read-only SCID sync for master game collections (guess-the-move).

    Each database is exported to PGN only when it changed since the last sync, as for exercises
    and repertoires. Returns {"games", "db_stats", "exported_dbs", "errors"}.
    """
    cache_dir = cache_dir or common.GAMES_CACHE_DIR
    os.makedirs(cache_dir, exist_ok=True)
    export = export and not cached_only
    state = SyncState(sync_state_path or common.GAMES_SYNC_STATE_PATH)

    all_games = []
    db_stats = {}
    exported_dbs = []
    errors = []

    for db in game_dbs:
        name = db["name"]
        pgn_path = os.path.join(cache_dir, f"{name}.pgn")
        prev = state.get(name)
        fp = db["fingerprint"]
        needs_export = _needs_export(db, prev, pgn_path, force)
        if not export and not os.path.isfile(pgn_path):
            continue

        if needs_export and export:
            try:
                _copy_from_scid(db, pgn_path, scid_dir, library)
                exported_dbs.append(name)
            except Exception as exc:
                errors.append((name, str(exc)))
                if not os.path.isfile(pgn_path):
                    continue

        issues = []
        try:
            game_list, game_count = games_mod.load_games_pgn_file(pgn_path, db_name=name, issues=issues)
        except Exception as exc:
            errors.append((name, f"Failed to parse games PGN: {exc}"))
            continue

        for g in game_list:
            g.db_label = db["display_name"]
        now_ts = time.time()
        fresh = not cached_only and (not needs_export or name in exported_dbs)
        if fresh:
            state.update(name, fp, pgn_path, [g.id for g in game_list], game_count, now=now_ts)
        db_stats[name] = {
            "name": name,
            "display_name": db["display_name"],
            "si5_path": db["si5_path"],
            "pgn_path": pgn_path,
            "game_count": len(game_list),
            "comment_count": sum(g.comment_count for g in game_list),
            "exported": name in exported_dbs,
            "last_synced": now_ts if fresh else (prev or {}).get("last_synced"),
            "stale": needs_export and name not in exported_dbs,
            "parse_issue_count": len(issues),
            "parse_issues": issues[:MAX_REPORTED_ISSUES],
        }
        all_games.extend(game_list)

    if game_dbs and not cached_only:
        state.save()

    return {
        "games": all_games,
        "db_stats": db_stats,
        "exported_dbs": exported_dbs,
        "errors": errors,
    }
