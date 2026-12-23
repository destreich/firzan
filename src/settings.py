"""Persisted user settings for SCID Drills."""
import json

import common

DEFAULT_MARKER_PATTERN = r"\b(?:DIAGRAM|EVALUATION|EXERCISE|TEST|PUZZLE)\s+POSITION\b"

DEFAULTS = {
    "scid_dir": common.DEFAULT_SCID_DIR,
    "exercises_dir": common.DEFAULT_EXERCISES_DIR,
    "repertoire_dir": common.DEFAULT_REPERTOIRE_DIR,
    "games_dir": common.DEFAULT_GAMES_DIR,       # Master game collections for guess-the-move
    "my_games_dir": "",            # Your own games; "" = the "games" folder next to the exercises folder
    "engine_path": "",             # Stockfish (file or folder) for grading guesses; "" = detect it
    "engine_check_depth": 16,      # how deep Stockfish looks: move checks in drills and games,
    "engine_depth": 18,            # whole games and blunder scans,
    "engine_live_depth": 26,       # and the engine under the board (see engine.Options)
    "engine_threads": 1,           # 1 up to half the cores (engine.MAX_THREADS)
    "engine_strictness": "normal",  # "strict" | "normal" | "lenient" (see engine.STRICTNESS)
    "selected_dbs": None,          # None on first run -> auto-select discovered .si5 DBs
    "excluded_dbs": [],            # Databases explicitly toggled off by the user
    "excluded_repertoires": [],    # Repertoires kept in the library but not drilled
    "auto_import_new_dbs": True,   # Automatically import new .si5 DBs unless explicitly excluded
    "extra_dbs": [],               # Optional list of extra .si5 file paths outside exercises_dir
    # Names the user gave databases on the Databases page: {"exercise": {name: label}, "repertoire": {...}}
    "db_display_names": {},
    "theme": "slate",
    # "encroissant" (Silver & Slate) | "winter" (Ice & Steel Blue) |
    # "science" (Ivory & Sage Green) | "classic" (Cream & Teal)
    "board_theme": "encroissant",
    "board_coords": "inside",      # "inside" | "outside" | "hidden"
    "ui_scale": 1.0,               # User zoom multiplier (0.75 - 1.50) applied on top of fluid scale
    "new_per_day": 15,
    "opening_new_per_day": 15,
    "fsrs_retention": 0.90,        # Target recall probability (0.70 - 0.98)
    "fsrs_max_interval": 365,      # Maximum interval in days (30 - 3650)
    "fsrs_relearn_minutes": 10,    # Minutes before a missed exercise returns
    "fsrs_enable_fuzz": True,      # Small +/-5% jitter on >=7d intervals to prevent clumps
    "opponent_delay_ms": 800,
    "auto_play_reply": True,       # True = auto-play opponent reply after delay; False = manual advance
    "game_auto_reply": False,      # The same for guess the move (Games page): manual, to leave time for notes
    "game_start_repertoire": False,  # Games: start guessing where the game leaves your repertoire
    "opening_start_mode": "branch",     # "branch" (start at branch point) | "start" (from move 1)
    "training": {},
    "opening_learn_new": True,          # Walk through a never-drilled opening line once before testing it
    "auto_sync_on_startup": True,
    "sound_enabled": True,
    "sound_volume": 50,                # Master sound volume (0 - 100); 50% is calibrated studio default
    "marker_pattern": DEFAULT_MARKER_PATTERN,
    "filter_db": "__all__",
    "filter_chapter": "__all__",
    "filter_status": "all",
    "filter_order": "review",
    "filter_hide_retired": True,
    "opening_filter_side": "__all__",
    "opening_filter_chapter": "__all__",
    "opening_filter_status": "all",
    "opening_filter_order": "review",
    "opening_filter_hide_retired": True,
    "queue_view": "list",              # Exercise queue: "list" (table) | "grid" (tiles by chapter)
    "opening_queue_view": "list",      # The same for repertoire lines
    "sidebar_collapsed": True,         # Left navigation rail collapsed to icon-only mode
    "stats_collapsed": [],             # Collapsed list sections on the Stats page
    "stats_ch_side": "all",            # Stats -> Openings chapter filter: "all" | "White" | "Black"
    "stats_ch_started_only": False,    # Stats -> Openings: show only started chapters
    "variation_collapsed": False,      # Solution & Variations card folded to its header (all pages)
    "game_filter_db": "__all__",       # Games page: collection
    "game_filter_era": "__all__",      # "__all__" | a decade ("1920") | "unknown" (no year)
    "game_filter_status": "all",       # see games.GAME_FILTER_STATUSES
    "game_filter_order": "collection",  # see games.GAME_FILTER_ORDERS
    "explorer": {},                    # Explorer page: database, filters, side and views (server.explorer_options)
    "games_page": {},                  # Games page: pane sizes, the list and the last game (server.games_page_options)
    "lichess_username": "",            # Your games on Lichess, measured against your repertoires
    "lichess_months": 12,              # Games from the last N months (0: all of them)
    "lichess_speeds": ["blitz", "rapid", "classical"],
    "lichess_rated_only": True,
    "lichess_blunders_enabled": True,  # Create blunder drill cards from your Lichess games
    "lichess_blunder_speeds": ["rapid", "classical"],  # Speeds eligible for blunder cards
    # This PC as the home of your training: reachable from your other devices over Tailscale,
    # kept running in the tray after its window closes, and started with Windows
    "remote_access": False,
    "remote_port": 8765,
    "run_in_background": False,
    "start_with_windows": False,
}


# About the depth the old presets reached ("normal", which most people never chose, is the new default)
THINK_DEPTHS = {"quick": 14, "deep": 18, "thorough": 20}


def load(path=None):
    path = path or common.SETTINGS_PATH
    data = dict(DEFAULTS)
    raw = None
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
        if isinstance(raw, dict):
            for k in DEFAULTS:
                if k in raw:
                    data[k] = raw[k]
    except (OSError, ValueError):
        pass
    # Stockfish's searches used to be set by their time
    if isinstance(raw, dict):
        for old, key in (("engine_check_think", "engine_check_depth"), ("engine_think", "engine_depth")):
            if key not in raw and raw.get(old) in THINK_DEPTHS:
                data[key] = THINK_DEPTHS[raw[old]]
    # Books that became "Game mistakes"
    if data["filter_db"] in ("Lichess blunders", "Missed game moves"):
        data["filter_db"] = "Game mistakes"
    return data


def save(settings_dict, path=None):
    path = path or common.SETTINGS_PATH
    out = {k: settings_dict.get(k, v) for k, v in DEFAULTS.items()}
    common.atomic_write_json(path, out)
