"""Shared paths, formatting helpers, and PGN NAG display symbols."""
import json
import os
import re
import threading
import time

# Lichess's centipawn -> winning-chance slope (shared by engine grading and the eval graph)
WIN_PCT_K = 0.00368208

# "E1 Ruy Lopez - Main Line" -> "Ruy Lopez" (shared by Lichess matching and Openings/Stats)
FAMILY_RE = re.compile(r"^\s*(?:[A-Za-z]{0,3}\d+[A-Za-z]?[.:)]?\s+)?(.+?)\s+[-–—]\s+\S")


def opening_family(chapter):
    """The opening name before ' - ', or None when the chapter doesn't use that form."""
    m = FAMILY_RE.match(str(chapter or ""))
    return m.group(1).strip() if m else None


def family_of(chapter):
    """The opening family a chapter belongs to: the name before ' - ', else the whole chapter."""
    return opening_family(chapter) or chapter

SRC_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_DIR = os.path.dirname(SRC_DIR)
DATA_DIR = os.path.join(PROJECT_DIR, "data")
SETTINGS_PATH = os.path.join(DATA_DIR, "settings.json")
PROGRESS_PATH = os.path.join(DATA_DIR, "drill_progress.json")
REPERTOIRE_PROGRESS_PATH = os.path.join(DATA_DIR, "repertoire_progress.json")
REVIEW_LOG_PATH = os.path.join(DATA_DIR, "review_log.jsonl")
REPERTOIRE_MIGRATION_LOG_PATH = os.path.join(DATA_DIR, "repertoire_migrations.jsonl")
SYNC_STATE_PATH = os.path.join(DATA_DIR, "sync_state.json")
REPERTOIRE_SYNC_STATE_PATH = os.path.join(DATA_DIR, "repertoire_sync_state.json")
GAMES_SYNC_STATE_PATH = os.path.join(DATA_DIR, "games_sync_state.json")
GUESS_HISTORY_PATH = os.path.join(DATA_DIR, "guess_history.json")
LICHESS_GAMES_PATH = os.path.join(DATA_DIR, "lichess_games.json")
LICHESS_BLUNDERS_PATH = os.path.join(DATA_DIR, "lichess_blunders.json")

NAG_SYMBOLS = {
    1: "!",
    2: "?",
    3: "!!",
    4: "??",
    5: "!?",
    6: "?!",
    7: "□",
    10: "=",
    13: "∞",
    14: "⩲",
    15: "⩱",
    16: "±",
    17: "∓",
    18: "+−",
    19: "−+",
    20: "+−−",
    21: "−−+",
    22: "⊙",
    32: "⟳",
    36: "→",
    40: "↑",
    44: "⯹",
    132: "⇄",
    146: "N",
}


def ensure_parent_dir(path):
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)


def log_event(message, data_dir):
    """Append one dated line to app.log in the data folder it is about, which for a test or a copy isn't
    DATA_DIR (rare events worth a trace: the window app has no console)."""
    try:
        path = os.path.join(data_dir, "app.log")
        ensure_parent_dir(path)
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')}  {message}\n")
    except OSError:
        pass


def atomic_write_json(path, payload, **how):
    """Replace a JSON file in one go, with `how` json.dumps is to write it (indented by default)."""
    text = json.dumps(payload, **(how or {"indent": 2}))
    atomic_write_bytes(path, text.replace("\n", os.linesep).encode("utf-8"))


def replace_with_retry(src, dst):
    """Atomically replace `dst` with `src`, retrying briefly if Windows AV or OneDrive holds a lock."""
    for wait in (0.2, 0.5, 1.0, None):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if wait is None:
                raise
            time.sleep(wait)


def remove_with_retry(path):
    """Remove `path`, ignoring FileNotFoundError and retrying briefly on Windows PermissionError."""
    for wait in (0.2, 0.5, 1.0, None):
        try:
            os.remove(path)
            return
        except FileNotFoundError:
            return
        except PermissionError:
            if wait is None:
                raise
            time.sleep(wait)


def atomic_write_bytes(path, data):
    """Replace a file in one go. A sync service or virus scanner may hold it for a moment."""
    path = os.fspath(path)
    ensure_parent_dir(path)
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    try:
        for wait in (0.2, 0.5, 1.0, None):
            try:
                with open(tmp, "wb") as f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
                break
            except PermissionError:
                if wait is None:
                    raise
                time.sleep(wait)
        replace_with_retry(tmp, path)
    finally:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass


def pgn_comment(node):
    """A python-chess node's comment as one string. python-chess 2 keeps each {...} comment
    separately (node.comments); they are joined with a space, as python-chess 1 did."""
    return " ".join(c for c in node.comments if c)


def format_nags(nags):
    """Turn iterable of integer PGN NAGs into standard glyph string (e.g. '! +-')."""
    if not nags:
        return ""
    move_marks = []
    eval_marks = []
    for n in sorted(set(int(x) for x in nags)):
        sym = NAG_SYMBOLS.get(n)
        if not sym:
            continue
        if n <= 7:
            move_marks.append(sym)
        else:
            eval_marks.append(sym)
    out = "".join(move_marks)
    if eval_marks:
        out = (out + " " if out else "") + " ".join(eval_marks)
    return out


def pretty_db_name(stem):
    """Turn a book's file name like 'yusupov_boost' into 'yusupov boost'."""
    return stem.replace("_", " ").strip()


