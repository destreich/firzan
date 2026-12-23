"""Local HTTP + JSON API backend for SCID Drills.

Serves the static web frontend from src/web/ and exposes JSON endpoints for:
- Strictly read-only SCID 5 database discovery & incremental sync
- Exercise listing, full variation-tree + legal-move inspection
- FSRS-5 spaced-repetition grading (move 1), retire/unretire, reset
- Settings persistence and native OS folder/file pickers
- Offline cburnett SVG chess pieces served directly from python-chess
"""
import json
import mimetypes
import os
import secrets
import subprocess
import sys
import threading
import time
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

import chess
import chess.svg

import blunders as blunders_mod
import bookedit
import common
import engine as engine_mod
import exercises as ex_mod
import explore as explore_mod
import gameedit
import games as games_mod
import library as library_mod
import lichess as lichess_mod
import links as links_mod
import refdb as refdb_mod
import remote as remote_mod
import repertoire as rep_mod
import scid_sync
import settings as settings_mod
import srs
import stats as stats_mod
import training
from ledger import Ledger, atomic

WEB_DIR = os.path.join(common.SRC_DIR, "web")
NEW_PER_DAY_MAX = 200  # Same ceiling as the number boxes in the page
MAX_BODY_BYTES = 16 << 20  # A book added from a PGN file is the only big one
UPCOMING_LIMIT = stats_mod.UPCOMING_LIMIT  # cards listed under "Up next" on the Stats page
_PIECES_CACHE = None

# Ensure modern font MIME types are always registered on Windows
mimetypes.add_type("font/woff2", ".woff2")


def get_pieces_svg_map():
    """Return {symbol: svg_string} for all 12 cburnett chess pieces from python-chess."""
    global _PIECES_CACHE
    if _PIECES_CACHE is not None:
        return _PIECES_CACHE
    out = {}
    for sym in "KQRBNPkqrbnp":
        piece = chess.Piece.from_symbol(sym)
        # chess.svg.piece generates a clean standalone <svg ... viewBox="0 0 45 45">...</svg>
        out[sym] = chess.svg.piece(piece)
    _PIECES_CACHE = out
    return out


def _king_check_square(board):
    if board.is_check():
        sq = board.king(board.turn)
        if sq is not None:
            return chess.square_name(sq)
    return None


def _legal_moves_map(board):
    """Map every legal move UCI -> SAN string for instant zero-bug frontend validation."""
    return {m.uci(): board.san(m) for m in board.legal_moves}


def _regrade_ceiling(auto_rating):
    """The highest grade you can give a review by hand: anything after a clean solve, but only
    Again or Hard after a miss or an assisted one (seeing the answer isn't recalling it)."""
    return srs.EASY if (auto_rating or srs.GOOD) >= srs.GOOD else srs.HARD


def serialize_tree(root_node):
    """Serialize an Exercise's MoveNode tree for the frontend (including legal moves on mainline)."""
    counter = [0]

    def _ser(node):
        nid = counter[0]
        counter[0] += 1
        board = chess.Board(node.fen)
        data = {
            "nid": nid,
            "uci": node.uci,
            "san": node.san,
            "fen": node.fen,
            "comment": node.comment,
            "nags": list(node.nags),
            "nag_text": common.format_nags(node.nags),
            "move_label": node.move_label(),
            "ply": node.ply_from_start,
            "is_mainline": node.is_mainline,
            "turn": "w" if board.turn == chess.WHITE else "b",
            "fullmove": board.fullmove_number,
            "check_sq": _king_check_square(board),
            "children": [_ser(c) for c in node.children],
        }
        # Include legal moves on every node so both solving and post-solve free-play are instant
        data["legal"] = _legal_moves_map(board)
        return data

    return _ser(root_node)


def step_board_move(fen, uci):
    """Apply a legal UCI move to any FEN (used for post-solve free-play exploration)."""
    board = chess.Board(fen)
    move = chess.Move.from_uci(str(uci or "").strip())
    if move not in board.legal_moves:
        raise ValueError(f"Illegal move: {uci}")
    san = board.san(move)
    prev_turn = "w" if board.turn == chess.WHITE else "b"
    prev_fullmove = board.fullmove_number
    board.push(move)
    return {
        "uci": move.uci(),
        "san": san,
        "move_label": f"{prev_fullmove}. {san}" if prev_turn == "w" else f"{prev_fullmove}... {san}",
        "fen": board.fen(),
        "turn": "w" if board.turn == chess.WHITE else "b",
        "fullmove": board.fullmove_number,
        "check_sq": _king_check_square(board),
        "legal": _legal_moves_map(board),
        "is_checkmate": board.is_checkmate(),
        "is_stalemate": board.is_stalemate(),
    }


# Changing any of these settings triggers a re-sync
RESYNC_SETTINGS = ("scid_dir", "exercises_dir", "repertoire_dir", "games_dir", "marker_pattern", "auto_import_new_dbs")


class AppState:
    """Thread-safe application state shared between the HTTP API and desktop shell."""

    def __init__(
        self,
        settings_path=None,
        progress_path=None,
        sync_state_path=None,
        cache_dir=None,
        dialog_provider=None,
        rep_progress_path=None,
        rep_sync_state_path=None,
        rep_cache_dir=None,
        review_log_path=None,
        games_cache_dir=None,
        games_sync_state_path=None,
        guess_history_path=None,
        autostart=None,
    ):
        self.settings_path = settings_path or common.SETTINGS_PATH
        # The desktop shell: "start with Windows" (desktop.Autostart, or None), the Tailscale
        # listener (set by DrillsServer), whether a tray icon can keep the app running, and how a
        # second launch brings the window back
        self.autostart = autostart
        self.remote = None
        self.tray_available = False
        self.on_show_window = None
        self.on_desktop_change = None
        # Goes up after every request that changes your drills or settings, so a window open on
        # another device (or this PC) can tell it is out of date without fetching the whole state
        self.revision = 0
        self._revision_lock = threading.Lock()
        self.progress_path = progress_path or common.PROGRESS_PATH
        self.sync_state_path = sync_state_path or common.SYNC_STATE_PATH
        self.dialog_provider = dialog_provider

        base_data_dir = os.path.dirname(os.path.abspath(self.progress_path))
        self.rep_progress_path = rep_progress_path or (
            common.REPERTOIRE_PROGRESS_PATH
            if progress_path is None
            else os.path.join(base_data_dir, "repertoire_progress.json")
        )
        self.rep_sync_state_path = rep_sync_state_path or (
            common.REPERTOIRE_SYNC_STATE_PATH
            if sync_state_path is None
            else os.path.join(base_data_dir, "repertoire_sync_state.json")
        )
        rep_cache_dir = rep_cache_dir or (
            common.REPERTOIRE_CACHE_DIR if cache_dir is None else os.path.join(base_data_dir, "repertoire_cache")
        )
        self.review_log_path = review_log_path or (
            common.REVIEW_LOG_PATH if progress_path is None else os.path.join(base_data_dir, "review_log.jsonl")
        )
        games_cache_dir = games_cache_dir or (
            common.GAMES_CACHE_DIR if cache_dir is None else os.path.join(base_data_dir, "games_cache")
        )
        self.games_sync_state_path = games_sync_state_path or (
            common.GAMES_SYNC_STATE_PATH
            if sync_state_path is None
            else os.path.join(base_data_dir, "games_sync_state.json")
        )
        self.my_games_sync_state_path = os.path.join(
            os.path.dirname(os.path.abspath(self.games_sync_state_path)), "my_games_sync_state.json")
        # Every book is a PGN file in the library. The copies earlier versions of the app made of the
        # SCID databases are taken over once, and left where they are.
        self.library = library_mod.Library(os.path.join(base_data_dir, "library"))
        self.cache_dir = self.library.folder("exercise")
        self.rep_cache_dir = self.library.folder("repertoire")
        self.games_cache_dir = self.library.folder("game")
        self._old_copies = {
            "exercise": cache_dir or common.PGN_CACHE_DIR, "repertoire": rep_cache_dir, "game": games_cache_dir,
        }
        self.guess_history_path = guess_history_path or (
            common.GUESS_HISTORY_PATH if progress_path is None else os.path.join(base_data_dir, "guess_history.json")
        )
        self.rep_migration_log_path = (
            common.REPERTOIRE_MIGRATION_LOG_PATH if progress_path is None
            else os.path.join(base_data_dir, "repertoire_migrations.jsonl")
        )

        self.lock = threading.RLock()
        self.cfg = settings_mod.load(self.settings_path)
        self.cfg["training"] = training.options(self.cfg.get("training") or {})
        self.progress = srs.Progress(
            self.progress_path,
            retention=self.cfg.get("fsrs_retention", srs.DEFAULT_RETENTION),
            max_interval=self.cfg.get("fsrs_max_interval", srs.DEFAULT_MAX_INTERVAL),
            relearn_minutes=self.cfg.get("fsrs_relearn_minutes", srs.DEFAULT_RELEARN_MINUTES),
            enable_fuzz=self.cfg.get("fsrs_enable_fuzz", srs.DEFAULT_ENABLE_FUZZ),
            log_path=self.review_log_path,
            kind="exercise",
        )
        self.rep_progress = srs.Progress(
            self.rep_progress_path,
            retention=self.cfg.get("fsrs_retention", srs.DEFAULT_RETENTION),
            max_interval=self.cfg.get("fsrs_max_interval", srs.DEFAULT_MAX_INTERVAL),
            relearn_minutes=self.cfg.get("fsrs_relearn_minutes", srs.DEFAULT_RELEARN_MINUTES),
            enable_fuzz=self.cfg.get("fsrs_enable_fuzz", srs.DEFAULT_ENABLE_FUZZ),
            log_path=self.review_log_path,
            kind="opening",
        )

        self.discovered_dbs = []
        self.db_stats = {}
        self.exercises = []
        self.exercises_by_id = {}
        self.last_sync_summary = None
        self.sync_errors = []
        self.syncing = False
        self._startup_sync = False
        self._pending_new_dbs = []
        self._last_record_undo = None

        self.discovered_repertoires = []
        self.repertoire_stats = {}
        self.openings = []
        self.openings_by_id = {}
        self.last_rep_sync_summary = None
        self._last_opening_undo = None

        # Master games (guess-the-move): practice only, never part of FSRS or the review log
        self.discovered_games = []
        self.game_stats = {}
        self.discovered_mine = []   # your own games, among self.games as well
        self.mine_stats = {}
        self._games_gen = 0
        self.games = []
        self.games_by_id = {}
        self.guess_history = games_mod.GuessHistory(self.guess_history_path)
        # Moves missed in finished games, drilled as exercises in the "Game mistakes" book
        self.missed_moves = games_mod.MissedMoves(
            os.path.join(os.path.dirname(os.path.abspath(self.guess_history_path)), "missed_moves.json"),
            history=self.guess_history,
        )
        self.ledger = Ledger(self, base_data_dir)
        self.ledger.load_moves(self.rep_migration_log_path)
        self.ledger.align_reviews(self.cfg.get("training", {}).get("hour", 4))
        self._missed_new_ids = set()  # cards added since the app started ("Newly synced")
        self.grader = engine_mod.Grader()
        # The evaluation graph after guess the move: every position of a game, in the background
        self.evals = engine_mod.EvalStore(os.path.join(base_data_dir, "evaluations.sqlite3"))
        self.old_analysis_path = os.path.join(base_data_dir, "game_analysis.json")
        self.live = engine_mod.LiveEngine(evals=self.evals)
        self.analyzer = engine_mod.GameAnalyzer(self.evals)
        self._rep_index = None  # repertoire moves by position, built when first needed
        self.mistakes_stale = False  # a book was edited since the "Game mistakes" cards were made
        # Big game collections, copied into the app's own indexed files
        self.refdb = refdb_mod.Library(
            os.path.join(base_data_dir, "databases"), os.path.join(base_data_dir, "bin"))
        self.explorer = explore_mod.Explorer(self.refdb)
        self.links = links_mod.Links()   # ... and what your lines and games have to do with a position
        # Your Lichess games (fetched in the background with each sync) and how they meet your lines
        self.lichess = lichess_mod.Fetcher(
            common.LICHESS_GAMES_PATH if progress_path is None else os.path.join(base_data_dir, "lichess_games.json"),
            on_done=self._on_lichess_fetch_done,
        )
        # Blunders in your Lichess games (server-analyzed + opt-in local Stockfish scan); the ones
        # with a clear lesson become cards in the "Game mistakes" book
        blunders_path = (
            common.LICHESS_BLUNDERS_PATH
            if progress_path is None
            else os.path.join(base_data_dir, "lichess_blunders.json")
        )
        self.blunder_store = blunders_mod.BlunderStore(blunders_path)
        self.blunders = []
        self.blunder_scanner = blunders_mod.BlunderScanner(self.blunder_store, on_change=self._on_blunders_changed)
        self._openings_gen = 0  # bumped whenever self.openings is replaced
        self._lichess_cache = (None, None)

        self.refresh_discovered_dbs()

    def save_cfg(self):
        settings_mod.save(self.cfg, self.settings_path)

    def _excluded_names(self):
        return set(self.cfg.get("excluded_dbs") or ())

    def _selected_names(self):
        excluded = self._excluded_names()
        sel = self.cfg.get("selected_dbs")
        if sel is None:
            return {d["name"] for d in self.discovered_dbs if d["name"] not in excluded}
        return set(sel)

    def refresh_discovered_dbs(self):
        with self.lock:
            exercises_dir = self.cfg.get("exercises_dir")
            self.discovered_dbs = self._books("exercise", exercises_dir, self.cfg.get("extra_dbs") or ())
            discovered_names = [d["name"] for d in self.discovered_dbs]
            excluded = self._excluded_names()
            sel = self.cfg.get("selected_dbs")

            if sel is None:
                if discovered_names:
                    self.cfg["selected_dbs"] = [n for n in discovered_names if n not in excluded]
                    self.save_cfg()
            elif self.cfg.get("auto_import_new_dbs", True):
                discovered_set = set(discovered_names)
                sel_set = set(sel) & discovered_set
                added = [n for n in discovered_names if n not in sel_set and n not in excluded]
                new_sel = sorted(sel_set | set(added))
                if new_sel != sorted(sel):
                    self.cfg["selected_dbs"] = new_sel
                    self.save_cfg()
                for n in added:
                    if n not in self._pending_new_dbs:
                        self._pending_new_dbs.append(n)
            self.discovered_repertoires = self._books("repertoire", self.cfg.get("repertoire_dir"))
            self.discovered_games = self._books("game", self.cfg.get("games_dir"))
            self.discovered_mine = self._books("mine", self.cfg.get("my_games_dir") or (
                os.path.join(os.path.dirname(os.path.abspath(exercises_dir)), "games") if exercises_dir else None))
            return list(self.discovered_dbs)

    def _books(self, kind, folder, extra_dbs=()):
        """The books of a kind: the library's, and what SCID's folder has for it."""
        books = self.library.merge(kind, scid_sync.discover_databases(folder, extra_dbs=extra_dbs))
        for db in books:
            if not db["local"] and kind in self._old_copies:
                self.library.adopt(db, os.path.join(self._old_copies[kind], f"{db['name']}.pgn"))
        self._apply_name_overrides(books, kind)
        return books

    def _known_books(self, kind):
        """(the books of a kind, their cards or games, their counts)"""
        return {
            "exercise": (self.discovered_dbs, self.exercises, self.db_stats),
            "repertoire": (self.discovered_repertoires, self.openings, self.repertoire_stats),
            "game": (self.discovered_games, [g for g in self.games if not g.mine], self.game_stats),
            "mine": (self.discovered_mine, [g for g in self.games if g.mine], self.mine_stats),
        }[kind]

    def _name_overrides(self, kind):
        overrides = self.cfg.get("db_display_names")
        kind_map = overrides.get(kind) if isinstance(overrides, dict) else None
        return kind_map if isinstance(kind_map, dict) else {}

    def _apply_name_overrides(self, dbs, kind):
        """Use the names the user gave databases; keep the file-derived name as the default."""
        overrides = self._name_overrides(kind)
        for d in dbs:
            d["default_display_name"] = d["display_name"]
            label = overrides.get(d["name"])
            if isinstance(label, str) and label.strip():
                d["display_name"] = label

    def rename_database(self, kind, name, label):
        """Give a database a display name ("" restores the name derived from its file).

        Only labels change: progress, the PGN cache and sync state are keyed by the database's
        file-derived name, so no re-sync is needed.
        """
        kind = kind if kind in library_mod.KINDS else "exercise"
        label = " ".join(str(label or "").split())[:80]
        with self.lock:
            known, items, stats = self._known_books(kind)
            db = next((d for d in known if d["name"] == name), None)
            if db is None:
                raise ValueError(f"Unknown database: {name}")
            default = db.get("default_display_name") or db["display_name"]
            overrides = dict(self.cfg.get("db_display_names") or {})
            kind_map = dict(self._name_overrides(kind))
            if not label or label == default:
                kind_map.pop(name, None)
                label = default
            else:
                kind_map[name] = label
            overrides[kind] = kind_map
            self.cfg["db_display_names"] = overrides

            old = db["display_name"]
            db["display_name"] = label
            for item in items:
                if item.db_name == name:
                    item.db_label = label
            if name in stats:
                stats[name]["display_name"] = label
            # Keep active filters pointing at the renamed book/collection
            if kind == "exercise" and self.cfg.get("filter_db") == old:
                self.cfg["filter_db"] = label
            elif kind in ("game", "mine"):
                if self.cfg.get("game_filter_db") == old:
                    self.cfg["game_filter_db"] = label
                self._apply_mistake_cards()
            self.save_cfg()

    def start_startup_sync(self):
        """Sync once when the app starts, in the background. With "Sync on startup" off, load what
        earlier syncs saved instead: no SCID export, no Lichess fetch. Returns whether it syncs.

        Windows opened later (a reload, the laptop over Tailscale) just load the state; one opened
        while this runs waits for it (the state says "syncing").
        """
        with self.lock:
            sync = bool(self.cfg.get("auto_sync_on_startup", True))
            self._startup_sync = True

        def _run():
            try:
                self.run_sync(cached_only=not sync)
            except Exception as exc:  # noqa: BLE001 - the window still opens; a manual sync retries
                common.log_event(f"Startup sync failed: {exc!r}")
            finally:
                # Before "syncing" ends, so that a window waiting for it sees the check running
                self.start_blunder_checks()
                with self.lock:
                    self._startup_sync = False
                self.bump_revision()

        threading.Thread(target=_run, name="startup-sync", daemon=True).start()
        return sync

    def run_sync(self, force=False, cached_only=False, export=True):
        """Copy what changed in SCID into the library (SCID's files are only read), and load every
        book from there. cached_only: load the library as it is; what changed since waits for the
        next real sync. export=False: a book was added or changed here, so read the books again."""
        with self.lock:
            if self.syncing:
                return self.last_sync_summary
            self.syncing = True
            self.refresh_discovered_dbs()
            new_dbs = []
            if not cached_only:
                new_dbs = list(self._pending_new_dbs)
                self._pending_new_dbs.clear()
            books = list(self.discovered_dbs)
            wanted = self._selected_names()
            off = {d["name"] for d in books if d["name"] not in wanted}
            repertoires = list(self.discovered_repertoires)
            game_dbs = list(self.discovered_games)
            my_dbs = list(self.discovered_mine)
            scid_dir = self.cfg.get("scid_dir")
            marker_pattern = self.cfg.get("marker_pattern")
        if export and not cached_only:
            self.start_lichess_fetch()
        how = {"scid_dir": scid_dir, "force": force, "cached_only": cached_only, "export": export,
               "library": self.library}

        try:
            if not books:
                res = {
                    "exercises": [],
                    "db_stats": {},
                    "exported_dbs": [],
                    "initial_dbs": [],
                    "new_exercise_ids": [],
                    "errors": [],
                }
            else:
                res = scid_sync.sync_databases(
                    books,
                    cache_dir=self.cache_dir,
                    sync_state_path=self.sync_state_path,
                    marker_pattern=marker_pattern,
                    off=off,
                    **how,
                )

            if not repertoires:
                rep_res = {
                    "lines": [],
                    "db_stats": {},
                    "exported_dbs": [],
                    "new_line_ids": [],
                    "errors": [],
                }
            else:
                rep_res = scid_sync.sync_repertoires(
                    repertoires,
                    cache_dir=self.rep_cache_dir,
                    sync_state_path=self.rep_sync_state_path,
                    off=set(self.cfg.get("excluded_repertoires") or ()),
                    **how,
                )

            games_res = scid_sync.sync_games(
                game_dbs,
                cache_dir=self.games_cache_dir,
                sync_state_path=self.games_sync_state_path,
                **how,
            )
            mine_res = scid_sync.sync_games(
                my_dbs,
                cache_dir=self.library.folder("mine"),
                sync_state_path=self.my_games_sync_state_path,
                **how,
            )
            for g in mine_res["games"]:
                g.mine = True
            games_mod.mark_my_sides(mine_res["games"], str(self.cfg.get("lichess_username") or ""))

            with self.lock:
                self.games = games_res["games"] + mine_res["games"]
                self.mine_stats = mine_res["db_stats"]
                self._games_gen += 1
                self.games_by_id = {g.id: g for g in self.games}
                self.evals.adopt(self.old_analysis_path, lambda i: self.games_by_id.get(i) and games_mod.mainline_fens(
                    self.games_by_id[i].root))
                self.game_stats = games_res["db_stats"]
                self.exercises = res["exercises"]
                self.db_stats = res["db_stats"]
                self.openings = rep_res["lines"]
                self.openings_by_id = {ln.id: ln for ln in self.openings}
                self._rep_index = None
                self._openings_gen += 1
                self._apply_mistake_cards()
                self.repertoire_stats = rep_res["db_stats"]
                all_errs = list(res["errors"]) + list(rep_res["errors"]) + list(games_res["errors"])
                all_errs += mine_res["errors"]
                try:
                    migrations = self._carry_over_opening_progress(rep_res.get("line_history") or {})
                except OSError as exc:
                    migrations = []
                    all_errs.append(("repertoire progress", f"Could not carry progress over to edited lines: {exc}"))
                migrated_targets = {m["to"] for m in migrations}
                new_line_ids = [lid for lid in rep_res["new_line_ids"] if lid not in migrated_targets]
                self.sync_errors = [{"db": n, "error": err} for n, err in all_errs]
                # Mark exercises inside brand-new auto-imported DBs as newly added too
                new_db_set = set(new_dbs)
                new_db_ex_ids = []
                if new_db_set:
                    for ex in self.exercises:
                        if ex.db_name in new_db_set:
                            ex.is_new = True
                            new_db_ex_ids.append(ex.id)
                if cached_only or not export:
                    return None  # not a sync, so there is nothing to report
                all_new_ids = list(dict.fromkeys(res["new_exercise_ids"] + new_db_ex_ids))
                self.last_rep_sync_summary = {
                    "timestamp": time.time(),
                    "repertoire_count": sum(1 for st in rep_res["db_stats"].values() if not st["off"]),
                    "line_count": len(self.openings),
                    "exported_dbs": rep_res["exported_dbs"],
                    "new_count": len(new_line_ids),
                    "migrated_count": len(migrations),
                }
                parse_issues = [
                    {
                        "db": st.get("display_name") or st.get("name"),
                        "count": st.get("parse_issue_count", 0),
                        "samples": st.get("parse_issues") or [],
                    }
                    for st in (
                        list(res["db_stats"].values()) + list(rep_res["db_stats"].values())
                        + list(games_res["db_stats"].values()) + list(mine_res["db_stats"].values())
                    )
                    if st.get("parse_issue_count")
                ]
                self.last_sync_summary = {
                    "parse_issues": parse_issues,
                    "timestamp": time.time(),
                    "db_count": sum(1 for st in res["db_stats"].values() if not st["off"]),
                    "exercise_count": len(self.exercises),
                    "opening_count": len(self.openings),
                    "game_count": len(games_res["games"]),
                    "exported_dbs": res["exported_dbs"] + rep_res["exported_dbs"] + games_res["exported_dbs"]
                    + mine_res["exported_dbs"],
                    "initial_dbs": res["initial_dbs"],
                    "new_dbs": new_dbs,
                    "new_count": len(all_new_ids),
                    "new_opening_count": len(new_line_ids),
                    "migrated_opening_count": len(migrations),
                    "new_ids": all_new_ids,
                    "errors": self.sync_errors,
                }
                return self.last_sync_summary
        finally:
            with self.lock:
                self.syncing = False

    # ------------------------------------------------------------- your Lichess games
    def _lichess_settings(self):
        cfg = self.cfg
        return (
            lichess_mod.clean_username(cfg.get("lichess_username")),
            lichess_mod.clean_speeds(cfg.get("lichess_speeds")),
            bool(cfg.get("lichess_rated_only", True)),
            int(cfg.get("lichess_months") or 0),
        )

    def start_lichess_fetch(self):
        """Fetch new Lichess games in the background (nothing without a username)."""
        with self.lock:
            username, speeds, rated, months = self._lichess_settings()
        if not username:
            return False
        return self.lichess.start(username, speeds, rated, months)

    def _on_lichess_fetch_done(self):
        self._on_blunders_changed()
        self.start_blunder_checks()

    def _on_blunders_changed(self):
        with self.lock:
            self._apply_mistake_cards()
        self.bump_revision()

    def _get_rep_index(self):
        if self._rep_index is None:
            self._rep_index = games_mod.build_repertoire_index(self.openings)
        return self._rep_index

    def blunder_status(self):
        with self.lock:
            username, speeds, rated, months = self._lichess_settings()
            enabled = bool(username) and bool(self.cfg.get("lichess_blunders_enabled", True))
            bl_speeds = lichess_mod.clean_blunder_speeds(self.cfg.get("lichess_blunder_speeds"))
            games = self.lichess.games(username, speeds, rated) if enabled else []
            un_count = (
                len(blunders_mod.unanalyzed_games(games, self.blunder_store, bl_speeds, months))
                if enabled else 0
            )
            cards = sum(1 for b in self.blunders if b.card is not None)
            unchecked = len(blunders_mod.unchecked(self.blunders, self.blunder_store))
            eng_ok = bool(engine_mod.resolve_engine(self.cfg.get("engine_path")))
        st = self.blunder_scanner.status()
        st.update({
            "enabled": enabled,
            "cards": cards,
            "unchecked": unchecked,
            "unanalyzed": un_count,
            "engine_available": eng_ok,
            "speeds": bl_speeds,
        })
        return st

    def start_blunder_scan(self):
        with self.lock:
            username, speeds, rated, months = self._lichess_settings()
            if not username or not self.cfg.get("lichess_blunders_enabled", True):
                return False
            bl_speeds = lichess_mod.clean_blunder_speeds(self.cfg.get("lichess_blunder_speeds"))
            games = self.lichess.games(username, speeds, rated)
            todo = blunders_mod.unanalyzed_games(games, self.blunder_store, bl_speeds, months)
            eng_path = engine_mod.resolve_engine(self.cfg.get("engine_path"))
            opts = engine_mod.Options.from_settings(self.cfg)
            rep_idx = self._get_rep_index()
        return self.blunder_scanner.start(
            todo, eng_path, options=opts, rep_index=rep_idx, pending=self._unchecked_blunders,
        )

    def _unchecked_blunders(self):
        with self.lock:
            return blunders_mod.unchecked(self.blunders, self.blunder_store)

    def start_blunder_checks(self):
        """Have Stockfish look at the blunders it hasn't seen yet, in the background: that decides
        which become cards. Nothing without Stockfish; Stats then says how many are waiting."""
        with self.lock:
            eng_path = engine_mod.resolve_engine(self.cfg.get("engine_path"))
            opts = engine_mod.Options.from_settings(self.cfg)
        if not eng_path:
            return False
        return self.blunder_scanner.start([], eng_path, options=opts, pending=self._unchecked_blunders)

    def stop_blunder_scan(self):
        self.blunder_scanner.stop(timeout=2)
        return self.blunder_status()

    def lichess_status(self):
        with self.lock:
            username = self._lichess_settings()[0]
        st = self.lichess.status()
        st["enabled"] = bool(username)
        st["version"] = self.lichess.version
        if st.get("username", "").lower() != username.lower():
            st["cached"] = 0
        st["blunders"] = self.blunder_status()
        return st

    def _lichess_analysis(self):
        """How your Lichess games meet your repertoire, recomputed only when the games, the lines,
        the settings or the day change. Call with the lock held."""
        username, speeds, rated, months = self._lichess_settings()
        if not username:
            return None
        key = (
            self._openings_gen, self.lichess.version, username.lower(), tuple(speeds), rated, months,
            time.strftime("%Y-%m-%d"),
        )
        if self._lichess_cache[0] != key:
            games = self.lichess.games(username, speeds, rated)
            studied = {
                lid: d["first"] for lid, d in self.rep_progress.data.items() if d.get("attempts") and "first" in d
            }
            self._lichess_cache = (key, lichess_mod.analyze(games, self.openings, months=months, studied=studied))
        return self._lichess_cache[1]

    def _links_version(self):
        """Changes when the Explorer's links to your lines or your games do. Call with the lock held."""
        username, speeds, rated, months = self._lichess_settings()
        return (f"{self._openings_gen}:{self._games_gen}:{self.lichess.version}:{username.lower()}:"
                f"{','.join(speeds)}:{rated}:{months}")

    def _explorer_indexes(self):
        """(your repertoire by position, your own games by position or None, Lichess games counted since)"""
        with self.lock:
            gen, lines = self._openings_gen, self.openings
            games_gen, mine = self._games_gen, [g for g in self.games if g.mine]
            username, speeds, rated, months = self._lichess_settings()
        repertoire = self.links.repertoire(gen, lines)
        if not username and not mine:
            return repertoire, None, 0

        def load():
            fetched = self.lichess.games(username, speeds, rated) if username else []
            games_mod.mark_my_sides(mine, username)
            return fetched + games_mod.played_records(mine, known=fetched)

        games = self.links.games((games_gen, self.lichess.version, username.lower(), tuple(speeds), rated), load)
        return repertoire, games, links_mod.since(months, int(time.time() * 1000))

    def explorer_position(self, db, moves, search=False, start=""):
        """A position on the Explorer page, with what your training has on it."""
        out = self.explorer.position(db, moves, search=search, start=start)
        repertoire, games, since = self._explorer_indexes()
        out["yours"] = links_mod.position(chess.Board(out["fen"]), repertoire, games, since)
        return out

    def explorer_tree(self, db, moves, band, era, start=""):
        out = self.explorer.tree(db, moves, band, era, start)
        board = explore_mod.start_board(start)
        for uci in moves:
            board.push_uci(uci)
        links_mod.mark_tree(out["lines"], board, self._explorer_indexes()[0])
        return out

    @atomic
    def _carry_over_opening_progress(self, line_history):
        """Move FSRS progress to opening lines whose IDs changed after a repertoire edit in SCID.

        Called with the lock held, after self.openings / openings_by_id hold the fresh lines.
        Returns the list of applied moves (also appended to repertoire_migrations.jsonl).
        """
        prog = self.rep_progress
        moves = []
        for db_name, hist in line_history.items():
            old_paths = hist.get("old") or {}
            new_paths = hist.get("new") or {}
            if not old_paths:
                continue  # first sync with path history: nothing to compare against yet
            plan = rep_mod.plan_line_migrations(
                old_paths,
                new_paths,
                has_progress=prog.has_progress,
                priority={lid: prog.attempts(lid) for lid in old_paths},
                new_order={
                    lid: self.openings_by_id[lid].order_index
                    for lid in new_paths if lid in self.openings_by_id
                },
            )
            for old_id, new_id, kind in plan:
                moves.append({
                    "db": db_name,
                    "from": old_id,
                    "to": new_id,
                    "kind": kind,
                    "from_path": old_paths.get(old_id),
                    "to_path": new_paths.get(new_id),
                })
        if not moves:
            return []

        prog.migrate({m["from"]: m["to"] for m in moves})
        touched = {m["from"] for m in moves} | {m["to"] for m in moves}
        for m in moves:
            ln = self.openings_by_id.get(m["to"])
            if ln is not None:
                ln.is_new = False  # it's an edited line you've already studied, not a new one
        if self._last_opening_undo and self._last_opening_undo.get("line_id") in touched:
            self._last_opening_undo = None

        ts = round(time.time(), 3)
        self.ledger.moves.append((ts, {m["from"]: m["to"] for m in moves}))
        try:
            common.ensure_parent_dir(self.rep_migration_log_path)
            with open(self.rep_migration_log_path, "a", encoding="utf-8") as f:
                for m in moves:
                    f.write(json.dumps({"ts": ts, **m}, separators=(",", ":")) + "\n")
        except OSError:
            pass
        return moves

    def _apply_mistake_cards(self):
        """Rebuild the "Game mistakes" cards, after the synced exercises: a chapter per phase from
        your Lichess blunders, then the moves missed in master games. A mistake gets a card only if
        no line or book exercise already has you study the position."""
        self.mistakes_stale = False
        base = [e for e in self.exercises if e.db_name != ex_mod.MISTAKES_DB]
        rep_index = self._get_rep_index()
        missed = self.missed_moves.build_cards(self.games_by_id, new_ids=self._missed_new_ids, rep_index=rep_index)
        self.blunders, cards = [], []
        username, speeds, rated, months = self._lichess_settings()
        if username and self.cfg.get("lichess_blunders_enabled", True):
            self.blunders = blunders_mod.find_blunders(
                self.lichess.games(username, speeds, rated), self.blunder_store,
                lichess_mod.clean_blunder_speeds(self.cfg.get("lichess_blunder_speeds")), months,
                rep_index=rep_index, threshold=self.cfg["training"]["drop"],
            )
            cards = blunders_mod.build_blunder_cards(
                self.blunders, self.blunder_store, username,
                scheduled={e.fen4 for e in base + missed}, attempts=self.progress.attempts,
            )
        for i, card in enumerate(cards + missed):
            card.order_index = i
        self.exercises = base + cards + missed
        self.exercises_by_id = {e.id: e for e in self.exercises}

    def _serialize_exercise_row(self, ex, now, recent_map=None):
        st = self.progress.state(ex.id, now)
        due_ts = self.progress.due(ex.id)
        stab = self.progress.stability(ex.id)
        diff = self.progress.difficulty(ex.id)
        retr = self.progress.current_retrievability(ex.id, now)
        attempts = self.progress.attempts(ex.id)
        recent = (
            []
            if attempts == 0
            else (
                recent_map.get(ex.id, [])
                if recent_map is not None
                else self.ledger.recent_ratings(ex.id, 5)
            )
        )
        return {
            "id": ex.id,
            "kind": "exercise",
            "db_name": ex.db_name,
            "db_label": ex.db_label,
            "game_index": ex.game_index,
            "order_index": ex.order_index,
            "event": ex.event,
            "site": ex.site,
            "ref": ex.ref,
            "title": ex.title,
            "players": ex.players,
            "date": ex.date,
            "side": ex.side,
            "fen": ex.fen,
            "last_move": ex.last_move,
            "prompt": ex.prompt,
            "marker_label": ex.marker_label,
            "solver_moves": ex.solver_moves,
            "decisive_ply": ex.decisive_ply,
            "decisive_moves": (ex.decisive_ply + 1) // 2 if ex.decisive_ply else 0,
            "mainline_plies": ex.mainline_plies,
            "is_new": ex.is_new,
            "personal": ex.db_name.startswith("__"),
            "game_id": ex.game_id,
            "single_move": ex.single_move,
            "blunder_kind": ex.blunder_kind,
            "blunder_uci": ex.blunder_uci,
            "blunder_san": ex.blunder_san,
            "blunder_eval": ex.blunder_eval,
            "blunder_phase": ex.blunder_phase,
            "blunder_subphase": ex.blunder_subphase,
            "blunder_situation": ex.blunder_situation,
            "lichess_url": ex.lichess_url,
            "state": st,
            "status": self.progress.status(ex.id),
            "stability": stab,
            "stability_text": srs.format_stability(stab),
            "difficulty": diff,
            "retrievability": round(retr, 3) if retr is not None else None,
            "lapses": self.progress.lapses(ex.id),
            "leech": self.progress.is_leech(ex.id),
            "mastered": self.progress.is_mastered(ex.id),
            "due": due_ts,
            "due_text": "retired" if st == "retired" else srs.format_due(due_ts, now),
            "attempt_id": self.progress.data.get(ex.id, {}).get("attempt_id"),
            "version": self.progress.data.get(ex.id, {}).get("version", ""),
            "attempts": attempts,
            "solved_count": self.progress.solved_count(ex.id),
            "recent_ratings": recent,
            "trouble": srs.recent_trouble(recent),
            "form": srs.recent_form(recent) if attempts else None,
        }

    def _serialize_opening_row(self, ln, now, recent_map=None):
        st = self.rep_progress.state(ln.id, now)
        due_ts = self.rep_progress.due(ln.id)
        stab = self.rep_progress.stability(ln.id)
        diff = self.rep_progress.difficulty(ln.id)
        retr = self.rep_progress.current_retrievability(ln.id, now)
        attempts = self.rep_progress.attempts(ln.id)
        recent = (
            []
            if attempts == 0
            else (
                recent_map.get(ln.id, [])
                if recent_map is not None
                else self.ledger.recent_ratings(ln.id, 5)
            )
        )
        start_ply, known_moves = training.known_starts(self).get(ln.id, (ln.branch_ply, 0))
        return {
            "id": ln.id,
            "kind": "opening",
            "db_name": ln.db_name,
            "db_label": ln.db_label,
            "game_index": ln.game_index,
            "order_index": ln.order_index,
            "chapter": ln.chapter,
            "event": ln.chapter,
            "ref": ln.ref,
            "side": ln.side,
            "fen": ln.fen,
            "intro_comment": ln.intro_comment,
            "leaf_comment": ln.leaf_comment,
            "branch_ply": ln.branch_ply,
            "player_moves_full": ln.player_moves_full,
            "player_moves_branch": ln.player_moves_branch,
            # Where a review starts: the branch point, or for a main line the first move you don't know yet
            "start_ply": start_ply,
            "known_moves": known_moves,
            "mainline_plies": ln.mainline_plies,
            "is_new": ln.is_new,
            "state": st,
            "status": self.rep_progress.status(ln.id),
            "stability": stab,
            "stability_text": srs.format_stability(stab),
            "difficulty": diff,
            "retrievability": round(retr, 3) if retr is not None else None,
            "lapses": self.rep_progress.lapses(ln.id),
            "leech": self.rep_progress.is_leech(ln.id),
            "mastered": self.rep_progress.is_mastered(ln.id),
            "due": due_ts,
            "due_text": "retired" if st == "retired" else srs.format_due(due_ts, now),
            "attempt_id": self.rep_progress.data.get(ln.id, {}).get("attempt_id"),
            "version": self.rep_progress.data.get(ln.id, {}).get("version", ""),
            "attempts": attempts,
            "solved_count": self.rep_progress.solved_count(ln.id),
            "recent_ratings": recent,
            "trouble": srs.recent_trouble(recent),
            "form": srs.recent_form(recent) if attempts else None,
        }

    def _serialize_game_row(self, g):
        hist = self.guess_history.summary(g.id)
        return {
            "id": g.id,
            "kind": "game",
            "mine": g.mine,
            "db_name": g.db_name,
            "db_label": g.db_label,
            "game_index": g.game_index,
            "order_index": g.game_index,
            "white": g.white,
            "black": g.black,
            "players": g.players,
            "event": g.event,
            "site": g.site,
            "round": g.tags.get("Round", "").strip("?- "),
            "date": g.date,
            "year": g.year,
            "result": g.result,
            "eco": g.eco or (g.opening[0] if g.opening else ""),
            "opening": g.tags.get("Opening") or (g.opening[1] if g.opening else ""),
            "side": g.my_side,
            "tags": {k: v for k, v in g.tags.items() if k not in GAME_ROW_TAGS and v.strip("?.- ")},
            "annotator": g.annotator,
            "intro_comment": g.intro_comment,
            "mainline_plies": g.mainline_plies,
            "moves": (g.mainline_plies + 1) // 2,
            "comment_count": g.comment_count,
            "sideline_count": g.sideline_count,
            "fen": g.root.fen,
            **hist,
        }

    def _book_out(self, kind, name):
        """What the Library page says about a book besides its counts."""
        book = self.library.get(kind, name) or {}
        db = next((d for d in self._known_books(kind)[0] if d["name"] == name), {})
        return {
            "kind": kind,
            "default_display_name": db.get("default_display_name") or db.get("display_name") or name,
            "edited": book.get("edited"),
            "origin": book.get("origin") or "",
            "follow": bool(book.get("follow") and book.get("origin")),
        }

    def _game_collections_out(self, kind="game"):
        out = []
        _, games, stats = self._known_books(kind)
        for st in stats.values():
            row = {**st, **self._book_out(kind, st["name"])}
            rows = [g for g in games if g.db_name == st.get("name")]
            played = [self.guess_history.summary(g.id) for g in rows]
            played = [p for p in played if p["attempts"]]
            row["played"] = len(played)
            row["annotated"] = sum(1 for g in rows if g.comment_count)
            row["avg_best_pct"] = (
                round(sum(p["best_pct"] or 0 for p in played) / len(played), 1) if played else None
            )
            out.append(row)
        return out

    def bump_revision(self):
        with self._revision_lock:
            self.revision += 1

    def get_state_payload(self):
        # Read before building: a change that lands meanwhile shows up as a newer revision
        revision = self.revision
        with self.lock:
            if self.mistakes_stale:
                self._apply_mistake_cards()
            now = time.time()
            new_cap = int(self.cfg.get("new_per_day", srs.NEW_PER_DAY))
            wanted = self._selected_names()
            sync_state = scid_sync.SyncState(self.sync_state_path)

            by_db = {}
            for ex in self.exercises:
                by_db.setdefault(ex.db_name, []).append(ex)

            dbs_out = []
            for db in self.discovered_dbs:
                name = db["name"]
                checked = name in wanted
                exs = by_db.get(name, [])
                st_live = self.db_stats.get(name) or {}
                st_disk = sync_state.get(name) or {}
                summ = self.progress.summary(exs, now=now, new_per_day=new_cap) if exs else None
                dbs_out.append({
                    "name": name,
                    "display_name": db["display_name"],
                    **self._book_out("exercise", name),
                    "si5_path": db["si5_path"],
                    "selected": checked,
                    "exercise_count": len(exs) if checked else st_disk.get("exercise_count", 0),
                    "game_count": st_live.get("game_count", st_disk.get("game_count", 0)),
                    "due": summ["due"] if summ else 0,
                    "new": summ["new"] if summ else 0,
                    "solved": summ["solved"] if summ else 0,
                    "tried": summ["tried"] if summ else 0,
                    "mastered": summ["mastered"] if summ else 0,
                    "last_synced": st_live.get("last_synced", st_disk.get("last_synced")),
                    "added_count": st_live.get("added_count", 0),
                    "parse_issue_count": st_live.get("parse_issue_count", 0),
                    "parse_issues": st_live.get("parse_issues") or [],
                    "exported": bool(st_live.get("exported", False)),
                })

            summary = self.progress.summary(self.exercises, now=now, new_per_day=new_cap)
            summary["next_due_text"] = srs.format_due(summary["next_due"], now) if summary["next_due"] else ""
            summary["new_today"] = self.progress.new_today(now)

            op_new_cap = int(self.cfg.get("opening_new_per_day", srs.NEW_PER_DAY))
            op_summary = self.rep_progress.summary(self.openings, now=now, new_per_day=op_new_cap)
            op_summary["next_due_text"] = srs.format_due(op_summary["next_due"], now) if op_summary["next_due"] else ""
            op_summary["new_today"] = self.rep_progress.new_today(now)

            recent_map = self.ledger.recent_ratings_map(5)
            opening_rows = [self._serialize_opening_row(ln, now, recent_map) for ln in self.openings]
            lich = self._lichess_analysis()
            if lich is not None:
                for row in opening_rows:
                    hit = lich["lines"].get(row["id"])
                    row["played"] = hit["n"] if hit else 0
                    row["played_last"] = hit["last"] if hit else None

            return {
                "revision": revision,
                "study_day": self.progress.day(now),
                "training": training.dashboard(self),
                "settings": dict(self.cfg),
                "desktop": self.desktop_status(),
                "scid_exe_found": bool(common.find_scid_exe(self.cfg.get("scid_dir"))),
                "engine": {
                    "path": engine_mod.resolve_engine(self.cfg.get("engine_path")),
                    "detected": engine_mod.DETECTED_ENGINE,
                    "thread_choices": engine_mod.THREAD_CHOICES,
                },
                "databases": dbs_out,
                "exercises": [self._serialize_exercise_row(e, now, recent_map) for e in self.exercises],
                "summary": summary,
                "openings": opening_rows,
                "opening_summary": op_summary,
                "lichess": self._lichess_state_out(lich),
                "links_version": self._links_version(),
                "repertoires": self._repertoires_out(),
                "games": [self._serialize_game_row(g) for g in self.games],
                "game_collections": self._game_collections_out(),
                "my_games": self._game_collections_out("mine"),
                "deleted_books": self.library.deleted_books(),
                "sync": self.last_sync_summary,
                "syncing": self.syncing or self._startup_sync,
                "path_defaults": {
                    "scid_dir": settings_mod.DEFAULTS["scid_dir"],
                    "exercises_dir": settings_mod.DEFAULTS["exercises_dir"],
                    "repertoire_dir": settings_mod.DEFAULTS["repertoire_dir"],
                    "games_dir": settings_mod.DEFAULTS["games_dir"],
                },
                "warnings": [
                    w for w in (self.progress.load_warning, self.rep_progress.load_warning, self.ledger.warning) if w
                ],
                "fsrs_defaults": {
                    "fsrs_retention": srs.DEFAULT_RETENTION,
                    "fsrs_max_interval": srs.DEFAULT_MAX_INTERVAL,
                    "fsrs_relearn_minutes": srs.DEFAULT_RELEARN_MINUTES,
                    "fsrs_enable_fuzz": srs.DEFAULT_ENABLE_FUZZ,
                    "mastered_days": srs.MASTERED_STABILITY_DAYS,
                },
                "constants": {
                    "win_pct_k": common.WIN_PCT_K,
                    "result_points": dict(games_mod.RESULT_POINTS),
                },
            }

    def _lichess_state_out(self, lich):
        st = self.lichess_status()
        if lich is not None:
            st["games"] = lich["games"]
            st["covered"] = lich["covered"]
            st["in_book"] = lich.get("in_book", lich["covered"])
            st["chapters"] = [
                {"db_name": c["db_name"], "chapter": c["chapter"], "side": c["side"], "games": c["games"],
                 "last": c["last"]}
                for c in lich["chapters"]
            ]
        return st

    def get_exercise_detail(self, ex_id):
        with self.lock:
            ex = self.exercises_by_id.get(ex_id)
            if ex is None:
                return None
            now = time.time()
            row = self._serialize_exercise_row(ex, now)
            row["tree"] = serialize_tree(ex.root)
            row["pgn"] = ex.to_pgn()
            row["mainline_san"] = ex.mainline_san()
            return row

    @atomic
    def record_result(self, ex_id, solved, hinted=False):
        with self.lock:
            if ex_id not in self.exercises_by_id:
                return None
            now = time.time()
            prior_snap = self.progress.snapshot(ex_id)
            rating = srs.AGAIN if not solved else (srs.HARD if hinted else srs.GOOD)
            stab, diff, due = self.progress.record(ex_id, solved=bool(solved), hinted=bool(hinted), now=now)
            self._last_record_undo = {"exercise_id": ex_id, "snapshot": prior_snap, "ts": now, "rating": rating,
                                      "auto_rating": rating}
            ex = self.exercises_by_id[ex_id]
            new_cap = int(self.cfg.get("new_per_day", srs.NEW_PER_DAY))
            summary = self.progress.summary(self.exercises, now=now, new_per_day=new_cap)
            summary["next_due_text"] = srs.format_due(summary["next_due"], now) if summary["next_due"] else ""
            summary["new_today"] = self.progress.new_today(now)
            return {
                "exercise": self._serialize_exercise_row(ex, now),
                "stability": round(stab, 2),
                "difficulty": round(diff, 2),
                "due": due,
                "due_text": srs.format_due(due, now),
                "summary": summary,
            }

    @atomic
    def undo_last_record(self, ex_id):
        """Restore the previous FSRS state for ex_id (one-click mouse-slip undo)."""
        with self.lock:
            if ex_id not in self.exercises_by_id:
                return None
            if not self._last_record_undo or self._last_record_undo.get("exercise_id") != ex_id:
                return None
            snap = self._last_record_undo["snapshot"]
            self._last_record_undo = None
            self.progress.restore(ex_id, snap)
            self.progress.undo_last_log(ex_id)
            now = time.time()
            ex = self.exercises_by_id[ex_id]
            new_cap = int(self.cfg.get("new_per_day", srs.NEW_PER_DAY))
            summary = self.progress.summary(self.exercises, now=now, new_per_day=new_cap)
            summary["next_due_text"] = srs.format_due(summary["next_due"], now) if summary["next_due"] else ""
            summary["new_today"] = self.progress.new_today(now)
            return {
                "exercise": self._serialize_exercise_row(ex, now),
                "summary": summary,
                "restored": True,
            }

    @atomic
    def regrade_last_record_easy(self, ex_id, easy=True):
        """Toggle the just-recorded clean solve on ex_id between FSRS Good and Easy without double-counting."""
        with self.lock:
            if ex_id not in self.exercises_by_id:
                return None
            last = self._last_record_undo
            target = int(self.ledger.meta.get("rating") or (srs.EASY if easy else srs.GOOD))
            expected_prev = (last.get("rating") if last and self.ledger.meta.get("rating")
                             else (srs.GOOD if easy else srs.EASY))
            if target not in (1, 2, 3, 4):
                raise ValueError("Invalid rating")
            if not last or last.get("exercise_id") != ex_id or last.get("rating") != expected_prev:
                return None
            auto = last.get("auto_rating", last.get("rating"))
            if target > _regrade_ceiling(auto):
                raise ValueError("A missed or assisted review can be marked Again or Hard only.")
            snap = last["snapshot"]
            orig_ts = last.get("ts") or time.time()
            self.progress.restore(ex_id, snap)
            self.progress.undo_last_log(ex_id)
            stab, diff, due = self.progress.record(
                ex_id, solved=True, hinted=False, rating=target, now=orig_ts,
            )
            self._last_record_undo = {
                "exercise_id": ex_id,
                "snapshot": snap,
                "ts": orig_ts,
                "rating": target,
                "auto_rating": auto,
            }
            now = time.time()
            ex = self.exercises_by_id[ex_id]
            new_cap = int(self.cfg.get("new_per_day", srs.NEW_PER_DAY))
            summary = self.progress.summary(self.exercises, now=now, new_per_day=new_cap)
            summary["next_due_text"] = srs.format_due(summary["next_due"], now) if summary["next_due"] else ""
            summary["new_today"] = self.progress.new_today(now)
            return {
                "exercise": self._serialize_exercise_row(ex, now),
                "stability": round(stab, 2),
                "difficulty": round(diff, 2),
                "due": due,
                "due_text": srs.format_due(due, now),
                "easy": bool(easy),
                "rating": target,
                "summary": summary,
            }

    def get_opening_detail(self, line_id):
        with self.lock:
            ln = self.openings_by_id.get(line_id)
            if ln is None:
                return None
            now = time.time()
            row = self._serialize_opening_row(ln, now)
            index = self._get_rep_index().get(ln.side, {})
            row["alternatives"] = {n.parent.fen: sorted(index.get(lichess_mod.position_key(n.parent.fen), ()))
                                   for n in ln.mainline_nodes()}
            row["tree"] = serialize_tree(ln.root)
            row["pgn"] = ln.to_pgn()
            row["mainline_san"] = ln.mainline_san()
            return row

    def get_game_detail(self, game_id):
        with self.lock:
            g = self.games_by_id.get(game_id)
            if g is None:
                return None
            row = self._serialize_game_row(g)
            row["tree"] = serialize_tree(g.root)
            row["pgn"] = g.pgn
            # For "Review last attempt": its moves' results, to show again with the evaluation graph
            last = self.guess_history.last(game_id)
            line = last and last.get("line")
            same = line == games_mod.line_key(g.root) if line else not g.line_changed
            row["last_attempt"] = last if same else None
            if self._rep_index is None:
                self._rep_index = games_mod.build_repertoire_index(self.openings)
            row["repertoire_exit"] = {
                side: games_mod.repertoire_exit(g.root, self._rep_index[side], side) for side in ("White", "Black")
            }
            return row

    @atomic
    def record_game_attempt(self, game_id, side, start_ply, results):
        """Save one finished guess-the-move attempt; returns it and the game's updated row."""
        with self.lock:
            g = self.games_by_id.get(game_id)
            if g is None:
                return None
            attempt = self.guess_history.record(game_id, side, start_ply, results)
            attempt["line"] = games_mod.line_key(g.root)
            out = {
                "attempt": attempt,
                "game": self._serialize_game_row(g),
                "game_collections": self._game_collections_out(),
                "missed_cards": [],
            }
            added = self.missed_moves.add_attempt(game_id, attempt["results"], now=attempt["ts"])
            if added:
                self._missed_new_ids.update(added)
                self._apply_mistake_cards()
                now = time.time()
                out["missed_cards"] = [
                    self._serialize_exercise_row(self.exercises_by_id[i], now)
                    for i in added if i in self.exercises_by_id
                ]
                new_cap = int(self.cfg.get("new_per_day", srs.NEW_PER_DAY))
                summary = self.progress.summary(self.exercises, now=now, new_per_day=new_cap)
                summary["next_due_text"] = srs.format_due(summary["next_due"], now) if summary["next_due"] else ""
                summary["new_today"] = self.progress.new_today(now)
                out["summary"] = summary
            return out

    def engine_path(self):
        with self.lock:
            return engine_mod.resolve_engine(self.cfg.get("engine_path"))

    def grade_guess(self, fen, move_uci, game_uci):
        """Engine verdict on a guess that isn't the game move (outside the app lock: it takes a
        second or more, and the engine process is started and closed inside the grader)."""
        with self.lock:
            options = engine_mod.Options.from_settings(self.cfg)
        return self.grader.grade(self.engine_path(), fen, move_uci, game_uci, options)

    def game_analysis(self, game_id, **how):
        """Progress of the engine's look at every position of a game (started if need be), for the
        graph after guess the move; None for an unknown game."""
        with self.lock:
            g = self.games_by_id.get(game_id)
            if g is None:
                return None
            fens = games_mod.mainline_fens(g.root)
            options = engine_mod.Options.from_settings(self.cfg)
        return self.analyzer.request(game_id, fens, self.engine_path(), options, **how)

    def live_engine(self, client, fen, start=False):
        """The Explorer's engine: start thinking about `fen`, or see how far it got."""
        with self.lock:
            options = engine_mod.Options.from_settings(self.cfg)
        return self.live.request(client, fen, self.engine_path(), options, start=start)

    def stop_game_analysis(self, game_id=None):
        return self.analyzer.stop(game_id or None)

    # ------------------------------------------------------------- the Games page
    def _game_view(self, g, raw):
        game = gameedit.read(raw)
        tree = gameedit.tree(game)
        fens, stack = [], [tree]
        while stack:
            node = stack.pop()
            fens.append(node["fen"])
            stack.extend(node["children"])
        h = game.headers
        return {
            "game": self._serialize_game_row(g), "tree": tree, "text": raw, "base": gameedit.stamp(raw),
            "ratings": [h.get("WhiteElo") or "", h.get("BlackElo") or ""], "side": g.my_side,
            "tags": [[k, v] for k, v in h.items() if k != games_mod.ID_TAG],
            "evals": self.evals.get(fens),
        }

    def game_view(self, game_id):
        """A game with all its moves and notes and what the engine found about them, as its file has it now."""
        with self.lock:
            g = self.games_by_id.get(game_id)
            if g is None:
                return None
            text = self.library.read(self._game_kind(g), g.db_name)
            places = gameedit.spans(text)
            if g.game_index > len(places):
                return None
            start, end = places[g.game_index - 1]
            return self._game_view(g, text[start:end])

    @staticmethod
    def _game_kind(g):
        return "mine" if g.mine else "game"

    @atomic
    def _mark_missed_moves(self, g):
        self.missed_moves.mark(g)
        return {}

    def edit_game(self, game_id, base, op):
        """Change a game on the Games page and save its book. {"moved"}: it isn't the version the page has."""
        with self.lock:
            if self.syncing:
                return {"busy": True}
            g = self.games_by_id.get(game_id)
            if g is None:
                return {"moved": True}
            kind = self._game_kind(g)
            text = self.library.read(kind, g.db_name)
            try:
                new, raw, path = gameedit.edit_text(text, g.game_index, base, g.id, op)
            except LookupError:
                return {"moved": True}
            if self.missed_moves.unmarked(g.id):
                self._mark_missed_moves(g)
            left_scid = self.library.change(kind, g.db_name, new)

            changed = games_mod.parse_master_game(gameedit.read(raw), g.db_name, g.game_index)
            changed.db_label, changed.mine = g.db_label, g.mine
            self.games[self.games.index(g)] = self.games_by_id[g.id] = changed
            if g.mine:
                games_mod.mark_my_sides([x for x in self.games if x.mine], str(self.cfg.get("lichess_username") or ""))
                self._games_gen += 1
            stats = (self.mine_stats if g.mine else self.game_stats).get(g.db_name)
            if stats:
                stats["comment_count"] += changed.comment_count - g.comment_count
            cards = any(e.get("game_id") == g.id for e in self.missed_moves.data.values())
            if cards:
                self._apply_mistake_cards()
            return {**self._game_view(changed, raw), "path": path, "left_scid": left_scid, "cards": cards}

    @atomic
    def record_opening_result(self, line_id, solved, hinted=False):
        with self.lock:
            if line_id not in self.openings_by_id:
                return None
            now = time.time()
            prior_snap = self.rep_progress.snapshot(line_id)
            rating = srs.AGAIN if not solved else (srs.HARD if hinted else srs.GOOD)
            stab, diff, due = self.rep_progress.record(line_id, solved=bool(solved), hinted=bool(hinted), now=now)
            self._last_opening_undo = {"line_id": line_id, "snapshot": prior_snap, "ts": now, "rating": rating,
                                       "auto_rating": rating}
            ln = self.openings_by_id[line_id]
            new_cap = int(self.cfg.get("opening_new_per_day", srs.NEW_PER_DAY))
            summary = self.rep_progress.summary(self.openings, now=now, new_per_day=new_cap)
            summary["next_due_text"] = srs.format_due(summary["next_due"], now) if summary["next_due"] else ""
            summary["new_today"] = self.rep_progress.new_today(now)
            return {
                "opening": self._serialize_opening_row(ln, now),
                "stability": round(stab, 2),
                "difficulty": round(diff, 2),
                "due": due,
                "due_text": srs.format_due(due, now),
                "summary": summary,
            }

    @atomic
    def undo_last_opening_record(self, line_id):
        with self.lock:
            if line_id not in self.openings_by_id:
                return None
            if not self._last_opening_undo or self._last_opening_undo.get("line_id") != line_id:
                return None
            snap = self._last_opening_undo["snapshot"]
            self._last_opening_undo = None
            self.rep_progress.restore(line_id, snap)
            self.rep_progress.undo_last_log(line_id)
            now = time.time()
            ln = self.openings_by_id[line_id]
            new_cap = int(self.cfg.get("opening_new_per_day", srs.NEW_PER_DAY))
            summary = self.rep_progress.summary(self.openings, now=now, new_per_day=new_cap)
            summary["next_due_text"] = srs.format_due(summary["next_due"], now) if summary["next_due"] else ""
            summary["new_today"] = self.rep_progress.new_today(now)
            return {
                "opening": self._serialize_opening_row(ln, now),
                "summary": summary,
                "restored": True,
            }

    @atomic
    def regrade_last_opening_record_easy(self, line_id, easy=True):
        """Toggle the just-recorded clean solve on line_id between FSRS Good and Easy without double-counting."""
        with self.lock:
            if line_id not in self.openings_by_id:
                return None
            last = self._last_opening_undo
            target = int(self.ledger.meta.get("rating") or (srs.EASY if easy else srs.GOOD))
            expected_prev = (last.get("rating") if last and self.ledger.meta.get("rating")
                             else (srs.GOOD if easy else srs.EASY))
            if target not in (1, 2, 3, 4):
                raise ValueError("Invalid rating")
            if not last or last.get("line_id") != line_id or last.get("rating") != expected_prev:
                return None
            auto = last.get("auto_rating", last.get("rating"))
            if target > _regrade_ceiling(auto):
                raise ValueError("A missed or assisted review can be marked Again or Hard only.")
            snap = last["snapshot"]
            orig_ts = last.get("ts") or time.time()
            self.rep_progress.restore(line_id, snap)
            self.rep_progress.undo_last_log(line_id)
            stab, diff, due = self.rep_progress.record(
                line_id, solved=True, hinted=False, rating=target, now=orig_ts,
            )
            self._last_opening_undo = {
                "line_id": line_id,
                "snapshot": snap,
                "ts": orig_ts,
                "rating": target,
                "auto_rating": auto,
            }
            now = time.time()
            ln = self.openings_by_id[line_id]
            new_cap = int(self.cfg.get("opening_new_per_day", srs.NEW_PER_DAY))
            summary = self.rep_progress.summary(self.openings, now=now, new_per_day=new_cap)
            summary["next_due_text"] = srs.format_due(summary["next_due"], now) if summary["next_due"] else ""
            summary["new_today"] = self.rep_progress.new_today(now)
            return {
                "opening": self._serialize_opening_row(ln, now),
                "stability": round(stab, 2),
                "difficulty": round(diff, 2),
                "due": due,
                "due_text": srs.format_due(due, now),
                "easy": bool(easy),
                "rating": target,
                "summary": summary,
            }

    @atomic
    def opening_action(self, line_id, action):
        with self.lock:
            if line_id not in self.openings_by_id:
                return None
            if action == "retire":
                self.rep_progress.retire(line_id)
            elif action == "unretire":
                self.rep_progress.unretire(line_id)
            elif action == "reset":
                self.rep_progress.reset(line_id)
            else:
                raise ValueError(f"Unknown action: {action}")
            return self.get_state_payload()

    def get_stats_payload(self, scope="all"):
        return stats_mod.build_stats_payload(self, scope=scope)

    def open_external_url(self, url, here=True):
        """Open a Lichess page in this PC's browser; for another device (here=False) only check it:
        that device's browser opens it."""
        target = str(url or "").strip()
        if not target.startswith("https://lichess.org/"):
            raise ValueError("Only https://lichess.org/ URLs are allowed")
        if here:
            webbrowser.open(target)
        return {"ok": True, "url": target, "open_here": not here}

    @atomic
    def exercise_action(self, ex_id, action):
        with self.lock:
            ex = self.exercises_by_id.get(ex_id)
            if ex is None:
                return None
            if action == "retire":
                self.progress.retire(ex_id)
            elif action == "unretire":
                self.progress.unretire(ex_id)
            elif action == "reset":
                self.progress.reset(ex_id)
            elif action == "remove":
                if ex.game_id:
                    self.missed_moves.remove(ex_id)
                    self._missed_new_ids.discard(ex_id)
                elif ex.blunder_kind:
                    self.blunder_store.dismiss(blunders_mod.card_blunder_id(ex_id))
                else:
                    raise ValueError("Only Game mistakes cards can be removed")
                self.progress.reset(ex_id)
                self._apply_mistake_cards()
            else:
                raise ValueError(f"Unknown action: {action}")
            return self.get_state_payload()

    @atomic
    def game_action(self, game_id, action):
        with self.lock:
            if game_id not in self.games_by_id:
                return None
            if action == "clear_history":
                self.guess_history.clear_game(game_id)
            else:
                raise ValueError(f"Unknown action: {action}")
            return self.get_state_payload()

    def _repertoires_out(self):
        return [{**st, **self._book_out("repertoire", st["name"])} for st in self.repertoire_stats.values()]

    def library_action(self, payload):
        """A change to the library made on its page. ValueError says what the user can't do."""
        action, kind = payload.get("action"), payload.get("kind")
        name, text = str(payload.get("name") or ""), str(payload.get("text") or "")
        if kind not in library_mod.KINDS:
            raise ValueError("There is no such kind of book")
        text = text.lstrip("\ufeff").replace("\r\n", "\n")
        if action in ("add", "append"):
            text = ex_mod.without_ids(text)
            if text.strip() or action != "add":
                library_mod.check(kind, text, self.cfg.get("marker_pattern"))
        with self.lock:
            if self.syncing:
                raise ValueError("Your books are being read right now. Try again in a moment.")
            if action == "add":
                self._add_book(kind, " ".join(str(payload.get("title") or "").split())[:80], text, payload.get("side"))
            elif action == "append":
                self.library.append(kind, name, text)
            elif action == "restore":
                self.library.restore(kind, name, str(payload.get("version") or ""))
            elif action == "delete":
                db = next((d for d in self._known_books(kind)[0] if d["name"] == name), {})
                self.library.delete(kind, name, db.get("display_name") or library_mod.title_of(name))
            elif action == "undelete":
                self.library.undelete(kind, name)
            elif action == "follow":
                self.library.follow(kind, name, bool(payload.get("on")))
            else:
                raise ValueError(f"Unknown action: {action}")
        self.run_sync(export=action == "follow" and bool(payload.get("on")))
        return self.get_state_payload()

    def _add_book(self, kind, title, text, side):
        books = self._known_books(kind)[0]
        if not title:
            raise ValueError("Give it a name first")
        if any(d["display_name"].casefold() == title.casefold() for d in books):
            raise ValueError(f"You already have one called {title}")
        if kind == "repertoire" and side not in ("White", "Black"):
            raise ValueError("Choose the side you play")
        name = self.library.add(kind, title, text, side=side, taken=[d["name"] for d in books])
        if title != library_mod.title_of(name):
            overrides = dict(self.cfg.get("db_display_names") or {})
            overrides[kind] = {**self._name_overrides(kind), name: title}
            self.cfg["db_display_names"] = overrides
        if kind == "exercise":
            self.cfg["excluded_dbs"] = sorted(self._excluded_names() - {name})
            if self.cfg.get("selected_dbs") is not None:
                self.cfg["selected_dbs"] = sorted({*self.cfg["selected_dbs"], name})
        self.save_cfg()

    def update_databases(self, payload):
        action = payload.get("action")
        if action == "rename":
            self.rename_database(payload.get("kind"), payload.get("name"), payload.get("display_name"))
            return self.get_state_payload()
        if action == "toggle" and payload.get("kind") == "repertoire":
            with self.lock:
                off = set(self.cfg.get("excluded_repertoires") or ())
                self.cfg["excluded_repertoires"] = sorted(off ^ {str(payload.get("name"))})
                self.save_cfg()
            self.run_sync(export=False)
            return self.get_state_payload()
        with self.lock:
            wanted = self._selected_names()
            excluded = self._excluded_names()
            if action == "toggle":
                name = payload.get("name")
                if name in wanted:
                    wanted.remove(name)
                    excluded.add(name)
                elif name:
                    wanted.add(name)
                    excluded.discard(name)
                self.cfg["selected_dbs"] = sorted(wanted)
                self.cfg["excluded_dbs"] = sorted(excluded)
            elif action == "select_all":
                self.cfg["selected_dbs"] = [d["name"] for d in self.discovered_dbs]
                self.cfg["excluded_dbs"] = []
            elif action == "select_none":
                self.cfg["selected_dbs"] = []
                self.cfg["excluded_dbs"] = sorted(excluded | {d["name"] for d in self.discovered_dbs})
            elif action == "add_external":
                path = payload.get("path")
                if path and os.path.isfile(path):
                    abs_path = os.path.abspath(path)
                    extras = list(self.cfg.get("extra_dbs") or [])
                    if abs_path not in extras:
                        extras.append(abs_path)
                        self.cfg["extra_dbs"] = extras
                    # Re-discover so the new file gets its (possibly de-duplicated) unique name
                    self.refresh_discovered_dbs()
                    norm = os.path.normcase(abs_path)
                    added = next(
                        (d["name"] for d in self.discovered_dbs
                         if os.path.normcase(d["si5_path"]) == norm),
                        None,
                    )
                    if added:
                        wanted = self._selected_names()
                        excluded = self._excluded_names()
                        wanted.add(added)
                        excluded.discard(added)
                        self.cfg["selected_dbs"] = sorted(wanted)
                        self.cfg["excluded_dbs"] = sorted(excluded)
            self.save_cfg()
            self.refresh_discovered_dbs()
        self.run_sync(export=action != "toggle")
        return self.get_state_payload()

    def update_settings(self, payload, remote=False):
        resync = False
        refetch = False
        rebuild_blunders = False
        if remote:
            # Whether this PC stays reachable is decided on this PC, not from another device
            payload = {k: v for k, v in payload.items() if k not in LOCAL_ONLY_SETTINGS}
        with self.lock:
            previous_training = self.cfg["training"]
            if "training" in payload:
                self.cfg["training"] = training.options({**previous_training, **payload["training"]})
                rebuild_blunders = True
            desktop_before = {k: self.cfg.get(k) for k in LOCAL_ONLY_SETTINGS}
            for key in (
                "scid_dir", "exercises_dir", "repertoire_dir", "games_dir", "engine_path",
                "engine_depth", "engine_check_depth", "engine_live_depth", "engine_threads", "engine_strictness",
                "theme", "board_theme", "board_coords", "ui_scale",
                "new_per_day", "opening_new_per_day",
                "fsrs_retention", "fsrs_max_interval", "fsrs_relearn_minutes", "fsrs_enable_fuzz",
                "opponent_delay_ms", "auto_play_reply", "game_auto_reply", "game_start_repertoire",
                "opening_start_mode",
                "opening_learn_new", "auto_sync_on_startup", "auto_import_new_dbs",
                "sound_enabled", "sound_volume", "marker_pattern",
                "filter_db", "filter_chapter", "filter_status", "filter_order", "filter_hide_retired",
                "opening_filter_side", "opening_filter_chapter", "opening_filter_status",
                "opening_filter_order", "opening_filter_hide_retired",
                "queue_view", "opening_queue_view", "sidebar_collapsed", "stats_collapsed",
                "stats_ch_side", "stats_ch_started_only", "variation_collapsed",
                "game_filter_db", "game_filter_era", "game_filter_status", "game_filter_order",
                "explorer", "games_page",
                "lichess_username", "lichess_months", "lichess_speeds", "lichess_rated_only",
                "lichess_blunders_enabled", "lichess_blunder_speeds",
                *LOCAL_ONLY_SETTINGS,
            ):
                if key not in payload:
                    continue
                old = self.cfg.get(key)
                val = payload[key]
                if key in ("new_per_day", "opening_new_per_day", "opponent_delay_ms"):
                    try:
                        val = max(0, int(val))
                    except (TypeError, ValueError):
                        continue
                    if key != "opponent_delay_ms":
                        val = min(val, NEW_PER_DAY_MAX)
                elif key == "fsrs_retention":
                    try:
                        f = float(val)
                        if f > 1.0:
                            f = f / 100.0
                        val = round(max(0.70, min(0.98, f)), 3)
                    except (TypeError, ValueError):
                        continue
                elif key == "fsrs_max_interval":
                    try:
                        val = max(30, min(3650, int(val)))
                    except (TypeError, ValueError):
                        continue
                elif key == "fsrs_relearn_minutes":
                    try:
                        val = max(1, min(120, int(val)))
                    except (TypeError, ValueError):
                        continue
                elif key == "ui_scale":
                    try:
                        val = round(max(0.75, min(1.50, float(val))), 2)
                    except (TypeError, ValueError):
                        continue
                elif key == "sound_volume":
                    try:
                        val = max(0, min(100, int(round(float(val)))))
                    except (TypeError, ValueError):
                        continue
                elif key in (
                    "fsrs_enable_fuzz", "auto_play_reply", "game_auto_reply", "game_start_repertoire",
                    "opening_learn_new",
                    "auto_sync_on_startup",
                    "auto_import_new_dbs", "sound_enabled", "filter_hide_retired",
                    "opening_filter_hide_retired", "sidebar_collapsed", "stats_ch_started_only", "variation_collapsed",
                    "lichess_rated_only",
                    "lichess_blunders_enabled",
                    "remote_access", "run_in_background", "start_with_windows",
                ):
                    val = bool(val)
                elif key == "remote_port":
                    try:
                        val = int(val)
                    except (TypeError, ValueError):
                        continue
                    if not 1024 <= val <= 65535:
                        continue
                elif key == "lichess_username":
                    val = str(val or "").strip()
                    if val and not lichess_mod.clean_username(val):
                        continue  # the form checks it first
                elif key == "lichess_months":
                    try:
                        val = int(val)
                    except (TypeError, ValueError):
                        continue
                    if val not in lichess_mod.MONTH_CHOICES:
                        continue
                elif key == "stats_ch_side" and val not in ("all", "White", "Black"):
                    continue
                elif key == "stats_collapsed":
                    if not isinstance(val, list):
                        continue
                    valid = {
                        "insights", "activity", "forecast", "memory",
                        "gm_timeline", "gm_phases",
                        "progress", "upnext", "trouble",
                        "games_played", "games_recent", "lc_blunders", "lc_openings", "lc_recent",
                    }
                    val = list(dict.fromkeys(str(x) for x in val if str(x) in valid))
                elif key == "lichess_speeds":
                    if not isinstance(val, list):
                        continue
                    val = lichess_mod.clean_speeds(val)
                elif key == "lichess_blunder_speeds":
                    if not isinstance(val, list):
                        continue
                    val = lichess_mod.clean_blunder_speeds(val)
                elif key == "theme" and val != "slate":
                    continue
                elif key == "board_theme" and val not in ("encroissant", "winter", "science", "classic"):
                    continue
                elif key == "board_coords" and val not in ("inside", "outside", "hidden"):
                    continue
                elif key == "opening_start_mode" and val not in ("branch", "start"):
                    continue
                elif key in ("queue_view", "opening_queue_view") and val not in ("list", "grid"):
                    continue
                elif key in (
                    "filter_db", "filter_chapter", "filter_status", "filter_order",
                    "opening_filter_side", "opening_filter_chapter", "opening_filter_status", "opening_filter_order",
                    "game_filter_db",
                ):
                    val = str(val).strip() or "__all__"
                elif key == "game_filter_era":
                    val = str(val).strip()
                    decade = len(val) == 4 and val.isdigit() and val.endswith("0")
                    if val not in ("__all__", "unknown") and not decade:
                        continue
                elif key == "explorer":
                    val = explorer_options(val)
                elif key == "games_page":
                    val = games_page_options(val)
                elif key == "game_filter_status" and val not in games_mod.GAME_FILTER_STATUSES:
                    continue
                elif key == "game_filter_order" and val not in games_mod.GAME_FILTER_ORDERS:
                    continue
                elif key == "engine_path":
                    val = str(val or "").strip()  # empty: use the detected engine
                elif key in ("engine_depth", "engine_check_depth", "engine_live_depth"):
                    val = engine_mod.clean_depth(val)
                    if val is None:
                        continue
                elif key == "engine_strictness" and val not in engine_mod.STRICTNESS:
                    continue
                elif key == "engine_threads":
                    try:
                        val = max(1, min(engine_mod.MAX_THREADS, int(val)))
                    except (TypeError, ValueError):
                        continue
                elif key in ("scid_dir", "exercises_dir", "repertoire_dir", "games_dir", "marker_pattern"):
                    val = str(val).strip()
                    if not val:
                        # An emptied field means "use the default" (shown as the field placeholder)
                        val = settings_mod.DEFAULTS[key]
                if val != old and key in RESYNC_SETTINGS:
                    resync = True
                if val != old and key in ("lichess_username", "lichess_months", "lichess_speeds", "lichess_rated_only"):
                    refetch = True
                    rebuild_blunders = True
                elif val != old and key in ("lichess_blunders_enabled", "lichess_blunder_speeds"):
                    rebuild_blunders = True
                self.cfg[key] = val
            if not self.cfg.get("run_in_background"):
                self.cfg["start_with_windows"] = False  # it starts the app in the tray

            for prog in (self.progress, self.rep_progress):
                prog.configure(
                    retention=self.cfg.get("fsrs_retention", srs.DEFAULT_RETENTION),
                    max_interval=self.cfg.get("fsrs_max_interval", srs.DEFAULT_MAX_INTERVAL),
                    relearn_minutes=self.cfg.get("fsrs_relearn_minutes", srs.DEFAULT_RELEARN_MINUTES),
                    enable_fuzz=self.cfg.get("fsrs_enable_fuzz", srs.DEFAULT_ENABLE_FUZZ),
                )
            # Save settings first. If interrupted, startup reconciles the ledger's recorded hour.
            try:
                self.save_cfg()
                if "training" in payload:
                    self.ledger.align_reviews(self.cfg["training"]["hour"])
            except Exception:
                self.cfg["training"] = previous_training
                self.save_cfg()
                raise
            if rebuild_blunders:
                self._apply_mistake_cards()
            if resync:
                self.refresh_discovered_dbs()
            desktop_changed = any(self.cfg.get(k) != v for k, v in desktop_before.items())
        if desktop_changed:
            self.apply_desktop_settings()
        if resync or payload.get("resync"):
            self.run_sync(force=False)
        elif refetch:
            self.start_lichess_fetch()
        if rebuild_blunders or "engine_path" in payload:
            self.start_blunder_checks()
        return self.get_state_payload()

    def apply_desktop_settings(self):
        """Start or stop the Tailscale listener and the "start with Windows" entry to match the settings."""
        cfg = self.cfg
        if self.remote is not None:
            self.remote.configure(cfg.get("remote_access"), cfg.get("remote_port"))
        if self.autostart is not None and self.autostart.available():
            want = bool(cfg.get("start_with_windows"))
            if want != (self.autostart.current() == self.autostart.command):
                self.autostart.set(want)
        if self.on_desktop_change is not None:
            self.on_desktop_change()

    def desktop_status(self):
        off = {"state": "off", "url": "", "ip_url": "", "error": "", "enabled": False,
               "port": self.cfg.get("remote_port")}
        return {
            "remote": self.remote.status() if self.remote is not None else off,
            "tray_available": self.tray_available,
            "autostart_available": bool(self.autostart is not None and self.autostart.available()),
        }

    def pick_folder(self, initial=None):
        if self.dialog_provider and hasattr(self.dialog_provider, "pick_folder"):
            return self.dialog_provider.pick_folder(initial)
        return _tk_pick_folder(initial)

    def pick_games_file(self, initial=None):
        """A database of games to import: PGN or SCID."""
        if self.dialog_provider and hasattr(self.dialog_provider, "pick_games_file"):
            return self.dialog_provider.pick_games_file(initial)
        return _tk_pick_games_file(initial)

    def pick_si5_file(self, initial=None):
        if self.dialog_provider and hasattr(self.dialog_provider, "pick_si5_file"):
            return self.dialog_provider.pick_si5_file(initial)
        return _tk_pick_si5_file(initial)

    def refdb_payload(self):
        return {"databases": self.refdb.databases(), "import": self.refdb.status()}

    def book_payload(self, path, kind, name):
        """A book's earlier versions, or its PGN."""
        try:
            if path.endswith("versions"):
                return {"versions": self.library.versions(kind, name)}
            if not self.library.get(kind, name):
                raise ValueError("That book isn't in the library any more")
            with open(self.library.path(kind, name), encoding="utf-8", errors="replace") as f:
                return {"name": f"{name}.pgn", "pgn": f.read()}
        except (ValueError, OSError) as exc:
            return {"error": str(exc)}

    def open_library(self, kind=None, name=None):
        """Show the library's folder, or a book's file in it."""
        folder, path = self.library.root, None
        if kind in library_mod.KINDS and self.library.get(kind, name):
            path = self.library.path(kind, name)
            folder = os.path.dirname(path)
        os.makedirs(folder, exist_ok=True)
        if sys.platform != "win32":
            subprocess.Popen(["xdg-open", folder])
        elif path:
            subprocess.Popen(f'explorer /select,"{path}"')
        else:
            os.startfile(folder)
        return {"ok": True, "path": path or folder}


def _tk_pick_folder(initial=None):
    import tkinter as tk
    from tkinter import filedialog
    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
    except tk.TclError:
        pass
    chosen = filedialog.askdirectory(initialdir=initial if initial and os.path.isdir(initial) else None)
    root.destroy()
    return os.path.normpath(chosen) if chosen else None


def _tk_pick_si5_file(initial=None):
    return _tk_pick_file(initial, "Select SCID 5 Database (.si5)", [("SCID 5 Database", "*.si5"), ("All files", "*.*")])


def _tk_pick_games_file(initial=None):
    return _tk_pick_file(initial, "Select a PGN file or SCID 5 database",
                         [("PGN files and SCID 5 databases", "*.pgn *.si5"), ("All files", "*.*")])


def _tk_pick_file(initial, title, types):
    import tkinter as tk
    from tkinter import filedialog
    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
    except tk.TclError:
        pass
    chosen = filedialog.askopenfilename(
        title=title,
        initialdir=initial if initial and os.path.isdir(initial) else None,
        filetypes=types,
    )
    root.destroy()
    return os.path.normpath(chosen) if chosen else None


# Settings only this PC changes, and routes that act on this PC's desktop
LOCAL_ONLY_SETTINGS = ("remote_access", "remote_port", "run_in_background", "start_with_windows")
def explorer_options(raw):
    """What the Explorer page remembers, with anything it doesn't know left out."""
    allowed = {
        "band": explore_mod.BANDS, "era": (0, 1, 2), "side": ("white", "black"), "view": ("moves", "tree"),
        "chart": ("year", "rating"),
    }
    raw = raw if isinstance(raw, dict) else {}
    out = {k: raw[k] for k, choices in allowed.items() if k in raw and raw[k] in choices}
    if isinstance(raw.get("db"), str):
        out["db"] = raw["db"][:100]
    return out


def games_page_options(raw):
    """How the Games page was left, with anything it doesn't know left out."""
    raw, out = raw if isinstance(raw, dict) else {}, {}
    panes, lst = raw.get("panes"), raw.get("list")
    if isinstance(panes, dict):
        out["panes"] = {k: round(float(v), 2) for k, v in panes.items() if k in ("left", "list", "moves", "note")
                        and type(v) in (int, float) and 0 <= v <= 100}
    if isinstance(lst, dict) and isinstance(lst.get("columns"), list):
        out["list"] = {**{k: str(lst.get(k) or "")[:200] for k in ("book", "sort")}, "down": lst.get("down") is True,
                       "columns": [c[:100] for c in lst["columns"] if isinstance(c, str)][:100]}
    if isinstance(raw.get("game"), str):
        out["game"] = raw["game"][:200]
    return out


# Tags a game's row in the list has under other names, or that are only for reading its file
GAME_ROW_TAGS = {"Event", "Site", "Date", "Round", "White", "Black", "Result", "ECO", "Opening", "Annotator",
                 "SetUp", "FEN", "PlyCount", games_mod.ID_TAG}

LOCAL_ONLY_ROUTES = {
    "/api/dialog/folder", "/api/dialog/file", "/api/open-cache", "/api/app/show",
    "/api/refdb/import", "/api/refdb/remove", "/api/refdb/rename",
}

# Requests that change what other open windows show: each one bumps AppState.revision
CHANGING_ROUTES = {
    "/api/sync", "/api/record", "/api/record/undo", "/api/record/easy", "/api/exercise/action",
    "/api/opening/record", "/api/opening/record/undo", "/api/opening/record/easy", "/api/opening/action",
    "/api/game/record", "/api/game/action", "/api/databases", "/api/settings",
    "/api/library", "/api/games/edit", "/api/book/edit",
}


def make_handler(app_state, api_token, allowed_hosts=None, remote=False, client_ok=None):
    """Build the request handler.

    remote: the handler serves your other devices (over Tailscale): links open in their browser,
    and what acts on this PC's desktop (file pickers, opening folders, bringing the window up)
    or decides whether this PC stays reachable is refused. client_ok(ip) says whether a visitor
    may use it at all (one of your own devices).

    allowed_hosts: optional set of accepted `Host` header values (e.g. {"127.0.0.1:5123"}).
    Rejecting every other Host blocks DNS-rebinding pages from reading the index page (and its
    embedded API token) through an attacker-controlled hostname that resolves to 127.0.0.1.
    The set may be filled in after the server binds its ephemeral port.
    """
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            # Quiet local desktop server
            pass

        def _host_ok(self):
            if client_ok is not None and not client_ok(self.client_address[0]):
                self._send_json({"error": "This device isn't signed in to Tailscale as the owner of this PC"},
                                HTTPStatus.FORBIDDEN)
                return False
            if allowed_hosts is None:
                return True
            host = (self.headers.get("Host") or "").strip().lower()
            if host in allowed_hosts:
                return True
            self._send_json({"error": "Forbidden host"}, HTTPStatus.FORBIDDEN)
            return False

        def _send_bytes(self, body, content_type, status=HTTPStatus.OK):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _send_json(self, obj, status=HTTPStatus.OK):
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self._send_bytes(raw, "application/json; charset=utf-8", status=status)

        def _send_explorer(self, path, q):
            """The Explorer page's questions; "search" looks through every game for a rare position."""
            explorer, db = app_state.explorer, q.get("db")
            try:
                moves = explore_mod.move_list(q.get("moves"))
                start = str(q.get("start") or "")
                if path.endswith("tree"):
                    out = app_state.explorer_tree(db, moves, int(q.get("band", 0)), int(q.get("era", 0)), start)
                elif path.endswith("game"):
                    out = explorer.game(db, int(q.get("id", -1)), moves, start)
                else:
                    out = app_state.explorer_position(db, moves, search=path.endswith("search"), start=start)
            except explore_mod.Superseded:
                out = {"superseded": True}
            except (ValueError, IndexError) as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                return
            self._send_json(out)

        def _read_body(self):
            """Read the request body up front so a rejection never resets a half-sent request."""
            try:
                length = int(self.headers.get("Content-Length", "0") or 0)
            except ValueError:
                length = 0
            if length <= 0:
                return b""
            return self.rfile.read(min(length, MAX_BODY_BYTES))

        @staticmethod
        def _parse_json(raw):
            if not raw:
                return {}
            return json.loads(raw.decode("utf-8"))

        def _check_token(self):
            return secrets.compare_digest(self.headers.get("X-SCID-Token") or "", api_token)

        def do_GET(self):
            if not self._host_ok():
                return
            try:
                parsed = urlparse(self.path)
                path = parsed.path

                if path in ("/", "/index.html"):
                    index_path = os.path.join(WEB_DIR, "index.html")
                    with open(index_path, encoding="utf-8") as f:
                        html = (f.read().replace("__SCID_API_TOKEN__", api_token)
                                .replace("__SCID_REMOTE__", "1" if remote else "0"))
                    self._send_bytes(html.encode("utf-8"), "text/html; charset=utf-8")
                    return

                if path.startswith("/static/"):
                    rel = path[len("/static/"):]
                    safe = os.path.normpath(os.path.join(WEB_DIR, rel))
                    if not safe.startswith(os.path.normpath(WEB_DIR) + os.sep) or not os.path.isfile(safe):
                        self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
                        return
                    ctype, _ = mimetypes.guess_type(safe)
                    with open(safe, "rb") as f:
                        self._send_bytes(f.read(), ctype or "application/octet-stream")
                    return

                if path == "/api/pieces.json":
                    self._send_json(get_pieces_svg_map())
                    return

                if path == "/api/state":
                    self._send_json(app_state.get_state_payload())
                    return

                if path == "/api/revision":
                    self._send_json({
                        "revision": app_state.revision,
                        "study_day": app_state.progress.day(time.time()),
                        "syncing": app_state.syncing or app_state._startup_sync,
                    })
                    return

                if path == "/api/desktop/status":
                    self._send_json(app_state.desktop_status())
                    return

                if path == "/api/lichess/status":
                    self._send_json(app_state.lichess_status())
                    return
                if path in ("/api/library/versions", "/api/library/file"):
                    query = {k: v[0] for k, v in parse_qs(parsed.query).items()}
                    self._send_json(app_state.book_payload(path, query.get("kind"), query.get("name")))
                    return
                if path == "/api/book":
                    query = {k: v[0] for k, v in parse_qs(parsed.query).items()}
                    try:
                        res = bookedit.view(app_state, query.get("kind"), query.get("name"),
                                            int(query.get("index") or 1))
                    except (ValueError, OSError) as exc:
                        res = {"error": str(exc)}
                    self._send_json(res)
                    return
                if path == "/api/refdb":
                    self._send_json(app_state.refdb_payload())
                    return

                if path in ("/api/explore", "/api/explore/tree", "/api/explore/game"):
                    self._send_explorer(path, {k: v[0] for k, v in parse_qs(parsed.query).items()})
                    return

                if path == "/api/stats":
                    qs = parse_qs(parsed.query)
                    scope = (qs.get("scope") or ["all"])[0]
                    self._send_json(app_state.get_stats_payload(scope=scope))
                    return

                if path.startswith("/api/exercise/"):
                    ex_id = unquote(path[len("/api/exercise/"):])
                    detail = app_state.get_exercise_detail(ex_id)
                    if detail is None:
                        self._send_json({"error": "Exercise not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(detail)
                    return

                if path.startswith("/api/games/view/"):
                    res = app_state.game_view(unquote(path[len("/api/games/view/"):]))
                    if res is None:
                        self._send_json({"error": "That game isn't in the library any more"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path.startswith("/api/game/"):
                    game_id = unquote(path[len("/api/game/"):])
                    detail = app_state.get_game_detail(game_id)
                    if detail is None:
                        self._send_json({"error": "Game not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(detail)
                    return

                if path.startswith("/api/opening/"):
                    line_id = unquote(path[len("/api/opening/"):])
                    detail = app_state.get_opening_detail(line_id)
                    if detail is None:
                        self._send_json({"error": "Opening line not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(detail)
                    return

                self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)

        def do_POST(self):
            raw_body = self._read_body()
            if not self._host_ok():
                return
            if not self._check_token():
                self._send_json({"error": "Forbidden"}, HTTPStatus.FORBIDDEN)
                return

            parsed = urlparse(self.path)
            path = parsed.path
            try:
                body = self._parse_json(raw_body)
            except ValueError:
                self._send_json({"error": "Invalid JSON"}, HTTPStatus.BAD_REQUEST)
                return

            if remote and path in LOCAL_ONLY_ROUTES:
                self._send_json({"error": "Only on the PC running SCID Drills"}, HTTPStatus.FORBIDDEN)
                return

            # How a window has its Games page laid out changes nothing in the others
            changing = path in CHANGING_ROUTES and not (isinstance(body, dict) and body.keys() == {"games_page"})
            try:
                if path == "/api/sync":
                    app_state.run_sync(force=bool(body.get("force", False)))
                    self._send_json(app_state.get_state_payload())
                    return

                if path == "/api/record":
                    res = app_state.record_result(
                        body.get("exercise_id"),
                        request=body,
                        solved=bool(body.get("solved", False)),
                        hinted=bool(body.get("hinted", False)),
                    )
                    if res is None:
                        self._send_json({"error": "Exercise not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/record/undo":
                    res = app_state.undo_last_record(body.get("exercise_id"), request=body)
                    if res is None:
                        self._send_json({"error": "Nothing to undo for this exercise"}, HTTPStatus.CONFLICT)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/record/easy":
                    res = app_state.regrade_last_record_easy(
                        body.get("exercise_id"),
                        easy=bool(body.get("easy", True)), request=body,
                    )
                    if res is None:
                        self._send_json({"error": "Cannot update Easy rating for this exercise"}, HTTPStatus.CONFLICT)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/board/step":
                    try:
                        res = step_board_move(body.get("fen"), body.get("uci"))
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    self._send_json(res)
                    return

                if path == "/api/open-url":
                    try:
                        res = app_state.open_external_url(body.get("url", ""), here=not remote)
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    self._send_json(res)
                    return

                if path == "/api/exercise/action":
                    res = app_state.exercise_action(body.get("exercise_id"), body.get("action"))
                    if res is None:
                        self._send_json({"error": "Exercise not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/opening/record":
                    res = app_state.record_opening_result(
                        body.get("line_id"),
                        request=body,
                        solved=bool(body.get("solved", False)),
                        hinted=bool(body.get("hinted", False)),
                    )
                    if res is None:
                        self._send_json({"error": "Opening line not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/opening/record/undo":
                    res = app_state.undo_last_opening_record(body.get("line_id"), request=body)
                    if res is None:
                        self._send_json({"error": "Nothing to undo for this opening line"}, HTTPStatus.CONFLICT)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/opening/record/easy":
                    res = app_state.regrade_last_opening_record_easy(
                        body.get("line_id"),
                        easy=bool(body.get("easy", True)), request=body,
                    )
                    if res is None:
                        self._send_json(
                            {"error": "Cannot update Easy rating for this opening line"},
                            HTTPStatus.CONFLICT,
                        )
                    else:
                        self._send_json(res)
                    return

                if path == "/api/opening/action":
                    res = app_state.opening_action(body.get("line_id"), body.get("action"))
                    if res is None:
                        self._send_json({"error": "Opening line not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/game/record":
                    res = app_state.record_game_attempt(
                        body.get("game_id"),
                        request=body,
                        side=body.get("side"),
                        start_ply=body.get("start_ply", 0),
                        results=body.get("results") or [],
                    )
                    if res is None:
                        self._send_json({"error": "Game not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/games/edit":
                    try:
                        res = app_state.edit_game(body.get("id"), body.get("base"), body.get("op") or {})
                    except (ValueError, OSError) as exc:
                        res = {"error": str(exc)}
                    self._send_json(res)
                    return

                if path == "/api/book/edit":
                    try:
                        res = bookedit.edit(app_state, body.get("kind"), body.get("name"), int(body.get("index") or 0),
                                            body.get("base"), body.get("op") or {})
                    except (ValueError, OSError) as exc:
                        res = {"error": str(exc)}
                    self._send_json(res)
                    return

                if path == "/api/game/analysis":
                    res = app_state.game_analysis(
                        body.get("game_id"), depth=engine_mod.clean_depth(body.get("depth")),
                        **{k: body.get(k) is True for k in ("lines", "start")})
                    if res is None:
                        self._send_json({"error": "Game not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path in ("/api/engine/live", "/api/engine/live/stop"):
                    client = str(body.get("client") or "")[:40]
                    if path.endswith("stop"):
                        self._send_json({"stopped": app_state.live.stop(client)})
                        return
                    try:
                        res = app_state.live_engine(client, body.get("fen"), start=body.get("start") is True)
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    self._send_json(res)
                    return

                if path == "/api/game/analysis/stop":
                    self._send_json({"stopped": app_state.stop_game_analysis(body.get("game_id"))})
                    return

                if path == "/api/game/grade":
                    try:
                        res = app_state.grade_guess(body.get("fen"), body.get("move"), body.get("game_move"))
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    self._send_json(res)
                    return

                if path == "/api/game/action":
                    try:
                        res = app_state.game_action(body.get("game_id"), body.get("action"))
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    if res is None:
                        self._send_json({"error": "Game not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/lichess/fetch":
                    started = app_state.start_lichess_fetch()
                    self._send_json({"started": started, "lichess": app_state.lichess_status()})
                    return

                if path == "/api/lichess/blunders/scan":
                    started = app_state.start_blunder_scan()
                    self._send_json({"started": started, "lichess": app_state.lichess_status()})
                    return

                if path == "/api/lichess/blunders/stop":
                    app_state.stop_blunder_scan()
                    self._send_json({"lichess": app_state.lichess_status()})
                    return

                if path == "/api/explore/line":
                    try:
                        line, at, start = explore_mod.read_moves(
                            body.get("text"), explore_mod.move_list(body.get("moves")), int(body.get("at") or 0),
                            str(body.get("start") or ""))
                    except (ValueError, TypeError) as exc:
                        self._send_json({"error": str(exc)})   # a typo isn't a failed request
                        return
                    self._send_json({"line": [{"uci": u, "san": s}
                                              for u, s in zip(line, explore_mod.sans(line, start), strict=True)],
                                     "at": at, "start": start})
                    return

                if path == "/api/explore/search":
                    self._send_explorer(path, body)
                    return

                if path in ("/api/refdb/import", "/api/refdb/cancel", "/api/refdb/remove", "/api/refdb/rename"):
                    try:
                        if path.endswith("import"):
                            app_state.refdb.start(body.get("source"), body.get("replace"))
                        elif path.endswith("cancel"):
                            app_state.refdb.cancel()
                        elif path.endswith("rename"):
                            app_state.refdb.rename(body.get("id"), body.get("name"))
                        else:
                            app_state.refdb.remove(body.get("id"))
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    self._send_json(app_state.refdb_payload())
                    return

                if path == "/api/databases":
                    res = app_state.update_databases(body)
                    self._send_json(res)
                    return

                if path == "/api/library":
                    try:
                        self._send_json(app_state.library_action(body))
                    except ValueError as exc:
                        self._send_json({"error": str(exc)})
                    return

                if path == "/api/settings":
                    res = app_state.update_settings(body, remote=remote)
                    self._send_json(res)
                    return

                if path == "/api/dialog/folder":
                    chosen = app_state.pick_folder(body.get("initial"))
                    self._send_json({"path": chosen})
                    return

                if path == "/api/dialog/file":
                    pick = app_state.pick_games_file if body.get("kind") == "games" else app_state.pick_si5_file
                    chosen = pick(body.get("initial"))
                    self._send_json({"path": chosen})
                    return

                if path == "/api/open-cache":
                    self._send_json(app_state.open_library(body.get("kind"), body.get("name")))
                    return

                if path == "/api/app/show":
                    # A second launch of the app: bring this window up instead
                    shown = bool(app_state.on_show_window) and app_state.on_show_window() is not False
                    self._send_json({"ok": shown})
                    return

                self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)
            finally:
                if changing:
                    app_state.bump_revision()

    return Handler


class _LocalHTTPServer(ThreadingHTTPServer):
    # The page requests its scripts, fonts and API data all at once. The default listen backlog of 5
    # can refuse some of those connections when the machine is busy, leaving the page half-loaded.
    request_queue_size = 64
    daemon_threads = True


class _RemoteHTTPServer(_LocalHTTPServer):
    # A fixed port: never share it with another program (SO_REUSEADDR would allow that on Windows)
    allow_reuse_address = False


class DrillsServer:
    """Starts the local HTTP server on a background thread (127.0.0.1:ephemeral)."""

    def __init__(self, app_state=None, host="127.0.0.1", port=0, remote_options=None):
        self.app_state = app_state or AppState()
        self.api_token = secrets.token_hex(16)
        self.allowed_hosts = set()
        handler = make_handler(self.app_state, self.api_token, allowed_hosts=self.allowed_hosts)
        self.httpd = _LocalHTTPServer((host, port), handler)
        self.host, self.port = self.httpd.server_address[:2]
        self.allowed_hosts.update({
            f"{self.host}:{self.port}",
            f"localhost:{self.port}",
            f"127.0.0.1:{self.port}",
        })
        self.url = f"http://{self.host}:{self.port}/"
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        # Your other devices (over Tailscale) get their own listener and key
        self.remote_token = secrets.token_hex(16)
        self.remote = remote_mod.RemoteAccess(self._make_remote_server, **(remote_options or {}))
        self.app_state.remote = self.remote

    def _make_remote_server(self, ip, port, allowed_hosts):
        handler = make_handler(self.app_state, self.remote_token, allowed_hosts=allowed_hosts, remote=True,
                               client_ok=self.remote.allows)
        return _RemoteHTTPServer((ip, port), handler)

    def start(self):
        self._thread.start()
        cfg = self.app_state.cfg
        self.remote.configure(cfg.get("remote_access"), cfg.get("remote_port"))
        return self.url

    def stop(self):
        self.remote.stop()
        self.httpd.shutdown()
        self.httpd.server_close()
        # No engine or background fetch left running behind the app
        self.app_state.grader.close()
        self.app_state.live.stop(wait=5.0)
        self.app_state.analyzer.stop(wait=5.0)
        self.app_state.blunder_scanner.stop(timeout=2)
        self.app_state.lichess.stop(timeout=2)
        self.app_state.explorer.close()
        self.app_state.refdb.close()
