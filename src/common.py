"""Shared paths, formatting helpers, and PGN NAG display symbols."""
import json
import os
import re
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
PGN_CACHE_DIR = os.path.join(DATA_DIR, "pgn_cache")
REPERTOIRE_CACHE_DIR = os.path.join(DATA_DIR, "repertoire_cache")
SETTINGS_PATH = os.path.join(DATA_DIR, "settings.json")
PROGRESS_PATH = os.path.join(DATA_DIR, "drill_progress.json")
REPERTOIRE_PROGRESS_PATH = os.path.join(DATA_DIR, "repertoire_progress.json")
REVIEW_LOG_PATH = os.path.join(DATA_DIR, "review_log.jsonl")
REPERTOIRE_MIGRATION_LOG_PATH = os.path.join(DATA_DIR, "repertoire_migrations.jsonl")
SYNC_STATE_PATH = os.path.join(DATA_DIR, "sync_state.json")
REPERTOIRE_SYNC_STATE_PATH = os.path.join(DATA_DIR, "repertoire_sync_state.json")
GAMES_CACHE_DIR = os.path.join(DATA_DIR, "games_cache")
GAMES_SYNC_STATE_PATH = os.path.join(DATA_DIR, "games_sync_state.json")
GUESS_HISTORY_PATH = os.path.join(DATA_DIR, "guess_history.json")
LICHESS_GAMES_PATH = os.path.join(DATA_DIR, "lichess_games.json")
LICHESS_BLUNDERS_PATH = os.path.join(DATA_DIR, "lichess_blunders.json")

# Defaults only: every path is editable in Settings -> Folders, and saved values win.
DEFAULT_SCID_DATA_DIR = os.path.join(os.path.expanduser("~"), "SCID_Data")
DEFAULT_EXERCISES_DIR = os.path.join(DEFAULT_SCID_DATA_DIR, "exercises")
DEFAULT_REPERTOIRE_DIR = os.path.join(DEFAULT_SCID_DATA_DIR, "repertoire")
DEFAULT_GAMES_DIR = os.path.join(DEFAULT_SCID_DATA_DIR, "collections")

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


def log_event(message):
    """Append one dated line to data/app.log (rare events worth a trace: the window app has no console)."""
    try:
        path = os.path.join(DATA_DIR, "app.log")
        ensure_parent_dir(path)
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')}  {message}\n")
    except OSError:
        pass


def atomic_write_json(path, payload):
    ensure_parent_dir(path)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
    os.replace(tmp, path)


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
    """Turn a SCID database filename stem like 'yusupov_boost' into 'yusupov boost'."""
    return stem.replace("_", " ").strip()


SCID_EXE_NAMES = ("scid.exe", "tkscid.exe", "tkscid", "scid")


def find_scid_exe(scid_dir):
    """Locate scid.exe inside a SCID 5.x installation directory (or direct exe path).

    A direct file path is only accepted if it is actually named like a SCID executable, so a
    tampered `scid_dir` setting cannot point the sync step at an arbitrary program.
    """
    if not scid_dir:
        return None
    scid_dir = os.path.expanduser(str(scid_dir).strip())
    if os.path.isfile(scid_dir):
        if os.path.basename(scid_dir).lower() in SCID_EXE_NAMES:
            return scid_dir
        return None
    for candidate in (
        os.path.join(scid_dir, "bin", "scid.exe"),
        os.path.join(scid_dir, "scid.exe"),
        os.path.join(scid_dir, "bin", "tkscid"),
        os.path.join(scid_dir, "bin", "scid"),
    ):
        if os.path.isfile(candidate):
            return candidate
    return None


def _detect_scid_dir():
    """Best-guess SCID install folder: 'SCID 5.2' under Program Files, else the newest 'SCID*'
    folder there that contains a SCID executable, else the conventional path."""
    roots = []
    for var in ("ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"):
        root = os.environ.get(var)
        if root and root not in roots:
            roots.append(root)
    if not roots:
        roots.append(os.path.join("C:" + os.sep, "Program Files"))
    preferred = os.path.join(roots[0], "SCID 5.2")
    if os.path.isdir(preferred):
        return preferred
    found = []
    for root in roots:
        try:
            names = os.listdir(root)
        except OSError:
            continue
        for name in names:
            path = os.path.join(root, name)
            if name.lower().startswith("scid") and find_scid_exe(path):
                found.append(path)
    if found:
        return sorted(found, key=lambda p: os.path.basename(p).lower())[-1]
    return preferred


DEFAULT_SCID_DIR = _detect_scid_dir()
