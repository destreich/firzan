"""Integration tests for server.py HTTP/JSON API, token auth, variation trees, and SRS grading."""
import http.client
import json
import os
import sys
import tempfile
import time
import unittest
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import common
import engine as engine_mod
import exercises as exercises_mod
import repertoire as repertoire_mod
import scid_sync
import server


class TestServerAPI(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        # Keep sync away from the real SCID_Data folders
        with open(os.path.join(self.tmp.name, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({"games_dir": os.path.join(self.tmp.name, "no_games")}, f)
        self.state = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings.json"),
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
            cache_dir=os.path.join(self.tmp.name, "pgn_cache"),
        )
        self.srv = server.DrillsServer(app_state=self.state, port=0)
        self.url = self.srv.start()

    def tearDown(self):
        self.srv.stop()
        self.tmp.cleanup()

    def _get_json(self, path):
        with urlopen(self.url.rstrip("/") + path) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _post_json(self, path, payload, token=None):
        data = json.dumps(payload).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if token is not None:
            headers["X-SCID-Token"] = token
        req = Request(self.url.rstrip("/") + path, data=data, headers=headers, method="POST")
        with urlopen(req) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def test_pieces_index_and_token_protection(self):
        with urlopen(self.url) as resp:
            html = resp.read().decode("utf-8")
        self.assertIn(self.srv.api_token, html)
        self.assertIn("SCID Drills", html)

        pieces = self._get_json("/api/pieces.json")
        self.assertEqual(len(pieces), 12)
        self.assertIn("<svg", pieces["N"])

        # POST without valid token must return 403
        with self.assertRaises(HTTPError) as ctx:
            self._post_json("/api/settings", {"theme": "light"}, token="wrong")
        self.assertEqual(ctx.exception.code, 403)
        ctx.exception.close()

        # POST with valid token succeeds (including ui_scale, board_theme, auto_play_reply)
        st = self._post_json(
            "/api/settings",
            {
                "board_theme": "classic",
                "auto_play_reply": False,
                "opponent_delay_ms": 950,
                "new_per_day": 20,
                "ui_scale": 1.25,
                "filter_db": "yusupov boost",
                "filter_chapter": "The windmill",
                "filter_status": "due_new",
                "filter_order": "book",
                "filter_hide_retired": False,
            },
            token=self.srv.api_token,
        )
        self.assertEqual(st["settings"]["board_theme"], "classic")
        self.assertFalse(st["settings"]["auto_play_reply"])
        self.assertEqual(st["settings"]["opponent_delay_ms"], 950)
        self.assertEqual(st["settings"]["new_per_day"], 20)
        self.assertAlmostEqual(st["settings"]["ui_scale"], 1.25)
        self.assertEqual(st["settings"]["filter_db"], "yusupov boost")
        self.assertEqual(st["settings"]["filter_chapter"], "The windmill")
        self.assertEqual(st["settings"]["filter_status"], "due_new")
        self.assertEqual(st["settings"]["filter_order"], "book")
        self.assertFalse(st["settings"]["filter_hide_retired"])

        # Verify new board themes, coordinate modes, and FSRS settings are accepted & clamped
        for bt in ("winter", "science", "encroissant"):
            st_bt = self._post_json("/api/settings", {"board_theme": bt}, token=self.srv.api_token)
            self.assertEqual(st_bt["settings"]["board_theme"], bt)
        for bc in ("outside", "hidden", "inside"):
            st_bc = self._post_json("/api/settings", {"board_coords": bc}, token=self.srv.api_token)
            self.assertEqual(st_bc["settings"]["board_coords"], bc)
        st_vol = self._post_json("/api/settings", {"sound_volume": 72}, token=self.srv.api_token)
        self.assertEqual(st_vol["settings"]["sound_volume"], 72)
        st_vol_hi = self._post_json("/api/settings", {"sound_volume": 150}, token=self.srv.api_token)
        self.assertEqual(st_vol_hi["settings"]["sound_volume"], 100)
        st_vol_lo = self._post_json("/api/settings", {"sound_volume": -10}, token=self.srv.api_token)
        self.assertEqual(st_vol_lo["settings"]["sound_volume"], 0)
        st_col = self._post_json("/api/settings", {"stats_collapsed": ["lc_blunders", "bogus"]}, token=self.srv.api_token)
        self.assertEqual(st_col["settings"]["stats_collapsed"], ["lc_blunders"])
        st_fsrs = self._post_json(
            "/api/settings",
            {
                "fsrs_retention": 0.92,
                "fsrs_max_interval": 180,
                "fsrs_relearn_minutes": 15,
                "fsrs_enable_fuzz": False,
            },
            token=self.srv.api_token,
        )
        self.assertAlmostEqual(st_fsrs["settings"]["fsrs_retention"], 0.92)
        self.assertEqual(st_fsrs["settings"]["fsrs_max_interval"], 180)
        self.assertEqual(st_fsrs["settings"]["fsrs_relearn_minutes"], 15)
        self.assertFalse(st_fsrs["settings"]["fsrs_enable_fuzz"])
        self.assertIn("fsrs_defaults", st_fsrs)

    def test_revision_counts_changes_so_other_windows_can_catch_up(self):
        start = self._get_json("/api/revision")["revision"]
        self.assertEqual(self._get_json("/api/state")["revision"], start)

        # Reading, and a refused change, leave it alone
        self._post_json("/api/board/step", {"fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "uci": "e2e4"}, token=self.srv.api_token)
        with self.assertRaises(HTTPError) as ctx:
            self._post_json("/api/settings", {"theme": "light"}, token="wrong")
        ctx.exception.close()
        self.assertEqual(self._get_json("/api/revision")["revision"], start)

        # A change bumps it, and the state sent afterwards says so
        self._post_json("/api/settings", {"theme": "light"}, token=self.srv.api_token)
        self.assertEqual(self._get_json("/api/revision")["revision"], start + 1)
        self.assertEqual(self._get_json("/api/state")["revision"], start + 1)

    def test_free_play_step_stats_and_url_whitelist(self):
        # Step a legal free-play move from starting position
        step = self._post_json(
            "/api/board/step",
            {"fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "uci": "e2e4"},
            token=self.srv.api_token,
        )
        self.assertEqual(step["san"], "e4")
        self.assertEqual(step["turn"], "b")
        self.assertIn("e7e5", step["legal"])

        # Illegal move returns 400
        with self.assertRaises(HTTPError) as ctx:
            self._post_json(
                "/api/board/step",
                {"fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "uci": "e2e5"},
                token=self.srv.api_token,
            )
        self.assertEqual(ctx.exception.code, 400)
        ctx.exception.close()

        # Non-Lichess URL must be rejected by /api/open-url
        with self.assertRaises(HTTPError) as ctx2:
            self._post_json("/api/open-url", {"url": "https://example.com"}, token=self.srv.api_token)
        self.assertEqual(ctx2.exception.code, 400)
        ctx2.exception.close()

        # /api/stats returns valid structure even when empty
        stats = self._get_json("/api/stats")
        self.assertEqual(len(stats["forecast"]), 21)
        self.assertIn("activity", stats)
        # A year of weeks, in 13 calendar months (the page shows as many as fit)
        self.assertEqual(len(stats["activity"]["weeks"]), 52)
        self.assertEqual(len(stats["activity"]["months"]), 13)
        self.assertGreaterEqual(len(stats["activity"]["months"]), 6)
        self.assertIn("avg_retrievability", stats)
        self.assertIn("median_stability_text", stats)
        self.assertIn("next_7d_due", stats)
        self.assertIn("coverage_pct", stats)
        self.assertIn("maturity", stats)
        self.assertEqual(set(stats["recent_form"]), {"struggling", "settling", "steady"})
        self.assertEqual(stats["maturity"]["total"], stats["summary"]["total"] - stats["summary"].get("retired", 0))
        self.assertIn("books", stats)
        self.assertIn("hardest", stats)
        self.assertEqual(stats["upcoming"], [])

    def test_stats_upcoming_lists_cards_not_yet_due_soonest_first(self):
        fixtures = os.path.join(os.path.dirname(__file__), "e2e", "fixtures")
        exs = exercises_mod.load_pgn_file(os.path.join(fixtures, "Endgames.pgn"))[0]
        lines = repertoire_mod.load_repertoire_pgn_file(os.path.join(fixtures, "White_Repertoire.pgn"))[0]
        self.assertGreaterEqual(len(exs), 4)
        self.state.exercises, self.state.openings = exs, lines
        now = time.time()

        def seen(progress, item_id, due, **extra):
            progress.data[item_id] = {"last": "solved", "seen": now - 3600, "due": due,
                                      "stability": 1.0, "difficulty": 5.0, **extra}

        seen(self.state.progress, exs[0].id, now - 60)                  # due now: not upcoming
        seen(self.state.progress, exs[1].id, now + 7200)
        seen(self.state.progress, exs[2].id, now + 600)
        seen(self.state.progress, exs[3].id, now + 300, retired=True)   # retired: left out
        seen(self.state.rep_progress, lines[0].id, now + 1800)

        ex_up = self.state.get_stats_payload("exercises")["upcoming"]
        self.assertEqual([u["id"] for u in ex_up], [exs[2].id, exs[1].id])
        self.assertEqual(ex_up[0]["kind"], "exercise")
        self.assertEqual(ex_up[0]["event"], exs[2].event)

        all_up = self.state.get_stats_payload("all")["upcoming"]
        self.assertEqual([u["id"] for u in all_up], [exs[2].id, lines[0].id, exs[1].id])
        op = all_up[1]
        self.assertEqual((op["kind"], op["event"], op["side"]), ("opening", lines[0].chapter, "White"))
        self.assertEqual([u["id"] for u in self.state.get_stats_payload("openings")["upcoming"]], [lines[0].id])

    def test_auto_import_new_db_respects_excluded(self):
        if not common.find_scid_exe(common.DEFAULT_SCID_DIR) or not os.path.isdir(common.DEFAULT_EXERCISES_DIR):
            self.skipTest("SCID 5.2 or exercises directory not present on this machine")

        import shutil
        # Create an isolated exercises folder with 2 real SCID DBs copied read-only
        ex_dir = os.path.join(self.tmp.name, "ex_folder")
        os.makedirs(ex_dir, exist_ok=True)
        real_dbs = scid_sync.discover_databases(common.DEFAULT_EXERCISES_DIR)
        if len(real_dbs) < 3:
            self.skipTest("Need at least 3 SCID DBs for auto-import test")

        for db in real_dbs[:2]:
            for f in db["files"]:
                shutil.copy2(f, os.path.join(ex_dir, os.path.basename(f)))

        # Point server to isolated folder & sync
        st1 = self._post_json("/api/settings", {"exercises_dir": ex_dir, "resync": True}, token=self.srv.api_token)
        names_1 = {d["name"] for d in st1["databases"] if d["selected"]}
        self.assertEqual(names_1, {real_dbs[0]["name"], real_dbs[1]["name"]})

        # Explicitly disable the second database
        disabled_name = real_dbs[1]["name"]
        st2 = self._post_json("/api/databases", {"action": "toggle", "name": disabled_name}, token=self.srv.api_token)
        self.assertIn(disabled_name, st2["settings"]["excluded_dbs"])
        self.assertEqual({d["name"] for d in st2["databases"] if d["selected"]}, {real_dbs[0]["name"]})

        # Now drop a brand-new 3rd .si5 database into the exercises folder and sync!
        new_db = real_dbs[2]
        for f in new_db["files"]:
            shutil.copy2(f, os.path.join(ex_dir, os.path.basename(f)))

        st3 = self._post_json("/api/sync", {"force": False}, token=self.srv.api_token)
        selected_3 = {d["name"] for d in st3["databases"] if d["selected"]}
        # New DB auto-imported, previously disabled DB stays disabled!
        self.assertEqual(selected_3, {real_dbs[0]["name"], new_db["name"]})
        self.assertEqual(st3["sync"]["new_dbs"], [new_db["name"]])
        self.assertGreater(st3["sync"]["new_count"], 0)

    def test_end_to_end_sync_exercise_detail_and_srs_record(self):
        if not common.find_scid_exe(common.DEFAULT_SCID_DIR) or not os.path.isdir(common.DEFAULT_EXERCISES_DIR):
            self.skipTest("SCID 5.2 or exercises directory not present on this machine")

        st = self._post_json("/api/sync", {"force": False}, token=self.srv.api_token)
        self.assertGreater(len(st["exercises"]), 100)
        self.assertEqual(st["sync"]["errors"], [])

        ex_row = st["exercises"][0]
        detail = self._get_json(f"/api/exercise/{ex_row['id']}")
        self.assertEqual(detail["id"], ex_row["id"])
        self.assertIn("tree", detail)
        self.assertIn("legal", detail["tree"])
        first_move = detail["tree"]["children"][0]
        self.assertIn(first_move["uci"], detail["tree"]["legal"])

        # Grade move 1 as solved (FSRS Good)
        rec = self._post_json(
            "/api/record",
            {"exercise_id": ex_row["id"], "solved": True, "hinted": False},
            token=self.srv.api_token,
        )
        self.assertGreater(rec["stability"], 1.0)
        self.assertGreaterEqual(rec["difficulty"], 1.0)
        self.assertEqual(rec["exercise"]["status"], "solved")
        self.assertEqual(rec["summary"]["solved"], 1)

        # Mouse-slip undo restores prior state cleanly
        undone = self._post_json(
            "/api/record/undo",
            {"exercise_id": ex_row["id"]},
            token=self.srv.api_token,
        )
        self.assertTrue(undone["restored"])
        self.assertIsNone(undone["exercise"]["status"])
        self.assertEqual(undone["summary"]["solved"], 0)

        # Re-record and verify stats endpoint reflects the recorded attempt
        self._post_json(
            "/api/record",
            {"exercise_id": ex_row["id"], "solved": True, "hinted": False},
            token=self.srv.api_token,
        )
        stats = self._get_json("/api/stats")
        self.assertEqual(stats["total_attempts"], 1)
        self.assertEqual(stats["total_passed"], 1)
        self.assertEqual(stats["activity"]["current_streak"], 1)
        self.assertEqual(stats["activity"]["today_count"], 1)
        self.assertGreaterEqual(stats["backup_count"], 1)

        # Retire and reset via exercise action
        st2 = self._post_json(
            "/api/exercise/action",
            {"exercise_id": ex_row["id"], "action": "retire"},
            token=self.srv.api_token,
        )
        ex_after = next(e for e in st2["exercises"] if e["id"] == ex_row["id"])
        self.assertEqual(ex_after["state"], "retired")

        st3 = self._post_json(
            "/api/exercise/action",
            {"exercise_id": ex_row["id"], "action": "reset"},
            token=self.srv.api_token,
        )
        ex_reset = next(e for e in st3["exercises"] if e["id"] == ex_row["id"])
        self.assertEqual(ex_reset["state"], "new")

    def test_openings_api_and_scoped_stats(self):
        if not common.find_scid_exe(common.DEFAULT_SCID_DIR) or not os.path.isdir(common.DEFAULT_REPERTOIRE_DIR):
            self.skipTest("SCID 5.2 or repertoire directory not present on this machine")

        st = self._post_json("/api/sync", {"force": False}, token=self.srv.api_token)
        self.assertGreater(len(st["openings"]), 50)
        self.assertIn("opening_summary", st)
        self.assertIn("repertoires", st)

        # Settings: opening_start_mode and opening_new_per_day persist independently of new_per_day
        st_mode = self._post_json(
            "/api/settings",
            {"opening_start_mode": "start", "new_per_day": 10, "opening_new_per_day": 6},
            token=self.srv.api_token,
        )
        self.assertEqual(st_mode["settings"]["opening_start_mode"], "start")
        self.assertEqual(st_mode["settings"]["new_per_day"], 10)
        self.assertEqual(st_mode["settings"]["opening_new_per_day"], 6)
        self.assertEqual(st_mode["opening_summary"]["new_left"], 6)
        st_mode2 = self._post_json("/api/settings", {"opening_start_mode": "branch"}, token=self.srv.api_token)
        self.assertEqual(st_mode2["settings"]["opening_start_mode"], "branch")

        op_row = st["openings"][0]
        detail = self._get_json(f"/api/opening/{op_row['id']}")
        self.assertEqual(detail["id"], op_row["id"])
        self.assertIn("tree", detail)
        self.assertIn("branch_ply", detail)

        # Record opening solve + undo + re-record
        rec = self._post_json(
            "/api/opening/record",
            {"line_id": op_row["id"], "solved": True, "hinted": False},
            token=self.srv.api_token,
        )
        self.assertEqual(rec["opening"]["status"], "solved")
        self.assertEqual(rec["summary"]["solved"], 1)

        undone = self._post_json(
            "/api/opening/record/undo",
            {"line_id": op_row["id"]},
            token=self.srv.api_token,
        )
        self.assertTrue(undone["restored"])
        self.assertIsNone(undone["opening"]["status"])

        self._post_json(
            "/api/opening/record",
            {"line_id": op_row["id"], "solved": True, "hinted": False},
            token=self.srv.api_token,
        )

        # Scoped stats: all vs exercises vs openings
        stats_all = self._get_json("/api/stats?scope=all")
        stats_ex = self._get_json("/api/stats?scope=exercises")
        stats_op = self._get_json("/api/stats?scope=openings")

        self.assertEqual(stats_all["scope"], "all")
        self.assertEqual(stats_all["total_attempts"], 1)
        self.assertEqual(stats_ex["total_attempts"], 0)
        self.assertEqual(stats_op["total_attempts"], 1)
        self.assertGreater(len(stats_op["breakdown"]), 0)
        self.assertEqual(stats_op["breakdown"][0]["kind"], "opening_chapter")
        self.assertEqual(len(stats_all["forecast"]), 21)
        self.assertIn("ex_count", stats_all["forecast"][0])
        self.assertIn("op_count", stats_all["forecast"][0])

        # Retire & reset opening line
        st_ret = self._post_json(
            "/api/opening/action",
            {"line_id": op_row["id"], "action": "retire"},
            token=self.srv.api_token,
        )
        op_after = next(o for o in st_ret["openings"] if o["id"] == op_row["id"])
        self.assertEqual(op_after["state"], "retired")

        st_rst = self._post_json(
            "/api/opening/action",
            {"line_id": op_row["id"], "action": "reset"},
            token=self.srv.api_token,
        )
        op_rst = next(o for o in st_rst["openings"] if o["id"] == op_row["id"])
        self.assertEqual(op_rst["state"], "new")


class _TempServerBase(unittest.TestCase):
    """Temp data dir with exercises/book.si5 + other/book.si5, no scid.exe, live server."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ex_dir = os.path.join(self.tmp.name, "exercises")
        self.other_dir = os.path.join(self.tmp.name, "other")
        os.makedirs(self.ex_dir)
        os.makedirs(self.other_dir)
        open(os.path.join(self.ex_dir, "book.si5"), "wb").close()
        open(os.path.join(self.other_dir, "book.si5"), "wb").close()
        settings_path = os.path.join(self.tmp.name, "settings.json")
        with open(settings_path, "w", encoding="utf-8") as f:
            json.dump({
                "exercises_dir": self.ex_dir,
                "repertoire_dir": os.path.join(self.tmp.name, "no_repertoire"),
                "games_dir": os.path.join(self.tmp.name, "no_games"),
                "scid_dir": os.path.join(self.tmp.name, "no_scid"),
            }, f)
        self.state = server.AppState(
            settings_path=settings_path,
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
            cache_dir=os.path.join(self.tmp.name, "pgn_cache"),
        )
        self.srv = server.DrillsServer(app_state=self.state, port=0)
        self.url = self.srv.start()

    def tearDown(self):
        self.srv.stop()
        self.tmp.cleanup()

class TestServerHardening(_TempServerBase):
    def _raw_request(self, method, path, host, body=None, token=None):
        conn = http.client.HTTPConnection(self.srv.host, self.srv.port, timeout=10)
        try:
            headers = {"Host": host}
            data = None
            if body is not None:
                data = json.dumps(body).encode("utf-8")
                headers["Content-Type"] = "application/json"
            if token is not None:
                headers["X-SCID-Token"] = token
            conn.request(method, path, body=data, headers=headers)
            resp = conn.getresponse()
            return resp.status, resp.read().decode("utf-8")
        finally:
            conn.close()

    def test_a_get_that_raises_answers_with_the_error(self):
        def boom(scope="all"):
            raise RuntimeError("stats broke")
        self.state.get_stats_payload = boom
        status, body = self._raw_request("GET", "/api/stats", f"127.0.0.1:{self.srv.port}")
        self.assertEqual(status, 500)
        self.assertIn("stats broke", body)

    def test_foreign_host_header_is_rejected(self):
        # DNS-rebinding page: right IP and port, attacker hostname -> no index/token leak
        status, body = self._raw_request("GET", "/", f"evil.example:{self.srv.port}")
        self.assertEqual(status, 403)
        self.assertNotIn(self.srv.api_token, body)
        status, _ = self._raw_request(
            "POST", "/api/settings", f"evil.example:{self.srv.port}",
            body={"theme": "light"}, token=self.srv.api_token,
        )
        self.assertEqual(status, 403)

    def test_local_host_headers_are_accepted(self):
        for host in (f"127.0.0.1:{self.srv.port}", f"localhost:{self.srv.port}"):
            status, body = self._raw_request("GET", "/", host)
            self.assertEqual(status, 200, host)
            self.assertIn(self.srv.api_token, body)

    def test_add_external_db_with_duplicate_filename_selects_unique_name(self):
        extra = os.path.join(self.other_dir, "book.si5")
        st = self.state.update_databases({"action": "add_external", "path": extra})
        names = [d["name"] for d in st["databases"]]
        self.assertEqual(len(names), 2)
        self.assertEqual(len(set(names)), 2)
        dup = next(d for d in st["databases"]
                   if os.path.normcase(d["si5_path"]) == os.path.normcase(extra))
        self.assertNotEqual(dup["name"], "book")
        self.assertTrue(dup["selected"])
        self.assertIn(dup["name"], self.state.cfg["selected_dbs"])

    def test_rename_database_sets_and_restores_display_name(self):
        default = next(d for d in self.state.get_state_payload()["databases"] if d["name"] == "book")["display_name"]
        self.state.cfg["filter_db"] = default
        st = self.state.update_databases(
            {"action": "rename", "kind": "exercise", "name": "book", "display_name": "  My   Endgames "}
        )
        db = next(d for d in st["databases"] if d["name"] == "book")
        self.assertEqual(db["display_name"], "My Endgames")
        self.assertEqual(db["default_display_name"], default)
        # The saved Book filter follows the rename
        self.assertEqual(st["settings"]["filter_db"], "My Endgames")

        # The name survives a restart (re-discovery reads it from settings)
        reloaded = server.AppState(
            settings_path=self.state.settings_path,
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
            cache_dir=os.path.join(self.tmp.name, "pgn_cache"),
        )
        names = {d["name"]: d["display_name"] for d in reloaded.get_state_payload()["databases"]}
        self.assertEqual(names["book"], "My Endgames")

        # An empty name restores the default and drops the override
        st = self.state.update_databases({"action": "rename", "kind": "exercise", "name": "book", "display_name": ""})
        db = next(d for d in st["databases"] if d["name"] == "book")
        self.assertEqual(db["display_name"], default)
        self.assertNotIn("book", self.state.cfg["db_display_names"]["exercise"])

    def test_rename_unknown_database_is_rejected(self):
        with self.assertRaises(ValueError):
            self.state.rename_database("exercise", "no-such-db", "X")

    def test_progress_load_warning_is_reported_in_state(self):
        bad = os.path.join(self.tmp.name, "progress.json")
        self.srv.stop()
        with open(bad, "w", encoding="utf-8") as f:
            f.write("{broken")
        self.state = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings.json"),
            progress_path=bad,
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
            cache_dir=os.path.join(self.tmp.name, "pgn_cache"),
        )
        self.srv = server.DrillsServer(app_state=self.state, port=0)
        self.srv.start()
        warnings = self.state.get_state_payload()["warnings"]
        self.assertEqual(len(warnings), 1)
        self.assertIn("progress.json", warnings[0])


OPENING_PGN_V1 = """
[Event "W1 Ruy Lopez"]
[Site "Rep_White"]
[White "Devon"]
[Black "Opponent"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 (3... Nf6 4. d3 Bc5 5. c3) 4. Ba4 Nf6 5. O-O *
"""

# Same repertoire after editing in SCID: the Berlin sideline gained two more moves
OPENING_PGN_V2 = OPENING_PGN_V1.replace("5. c3)", "5. c3 O-O 6. O-O)")


class TestOpeningProgressCarryOver(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        rep_dir = os.path.join(self.tmp.name, "repertoire")
        os.makedirs(rep_dir)
        open(os.path.join(rep_dir, "white_rep.si5"), "wb").close()
        settings_path = os.path.join(self.tmp.name, "settings.json")
        with open(settings_path, "w", encoding="utf-8") as f:
            json.dump({
                "exercises_dir": os.path.join(self.tmp.name, "no_exercises"),
                "repertoire_dir": rep_dir,
                "games_dir": os.path.join(self.tmp.name, "no_games"),
                "scid_dir": os.path.join(self.tmp.name, "no_scid"),  # export fails -> cached PGN used
            }, f)
        self.state = server.AppState(
            settings_path=settings_path,
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
            cache_dir=os.path.join(self.tmp.name, "pgn_cache"),
        )
        self.rep_cache = self.state.rep_cache_dir  # as if edited in the library
        os.makedirs(self.rep_cache, exist_ok=True)

    def tearDown(self):
        self.tmp.cleanup()

    def _write_cache(self, text):
        with open(os.path.join(self.rep_cache, "white_rep.pgn"), "w", encoding="utf-8") as f:
            f.write(text)

    def _berlin(self):
        return next(ln for ln in self.state.openings if "Nf6" in ln.ref)

    def test_studied_line_keeps_progress_after_being_extended(self):
        self._write_cache(OPENING_PGN_V1)
        self.state.run_sync()
        old_id = self._berlin().id
        main_id = next(ln.id for ln in self.state.openings if ln.id != old_id)
        self.state.record_opening_result(old_id, solved=True)
        self.state.record_opening_result(main_id, solved=False)
        old_entry = self.state.rep_progress.snapshot(old_id)
        main_entry = self.state.rep_progress.snapshot(main_id)

        self._write_cache(OPENING_PGN_V2)
        summary = self.state.run_sync()
        new_line = self._berlin()
        self.assertNotEqual(new_line.id, old_id)
        self.assertEqual(summary["migrated_opening_count"], 1)
        self.assertEqual(summary["new_opening_count"], 0)
        self.assertFalse(new_line.is_new)

        prog = self.state.rep_progress
        self.assertIsNone(prog.snapshot(old_id))
        moved = prog.snapshot(new_line.id)
        self.assertEqual(moved["migrated_from"], old_id)
        for k in ("attempts", "stability", "difficulty", "due", "seen"):
            self.assertEqual(moved[k], old_entry[k])
        self.assertEqual(prog.snapshot(main_id), main_entry)  # untouched line unchanged

        with open(self.state.rep_migration_log_path, encoding="utf-8") as f:
            logged = [json.loads(line) for line in f if line.strip()]
        self.assertEqual([(m["from"], m["to"], m["kind"]) for m in logged], [(old_id, new_line.id, "extended")])

        # Its review history follows it, also after a restart; a later review is added to it
        self.assertEqual(self.state.ledger.recent_ratings(new_line.id), [3])
        self.state.record_opening_result(new_line.id, solved=False)
        self.assertEqual(self.state.ledger.recent_ratings_map()[new_line.id], [3, 1])
        self.assertEqual(self.state.ledger.recent_ratings(old_id), [])
        self.state.ledger.moves = []
        self.state.ledger.load_moves(self.state.rep_migration_log_path)
        self.assertEqual(self.state.ledger.recent_ratings(new_line.id), [3, 1])

        # Delayed recall counts a review from before the edit in the line's chapter
        early = self.state.ledger.events[0]
        self.assertEqual(early["id"], old_id)
        early.update(elapsed_days=3, study={"moves": 2, "errors": [], "start": "full"})
        recall = self.state.get_stats_payload("openings")["insights"][30]
        self.assertEqual(recall["groups"]["Openings"]["current"]["total"], 1)
        self.assertEqual([(s["chapter"], s["current"]["total"]) for s in recall["sources"]], [(new_line.chapter, 1)])

        # A further sync with no edits moves nothing
        self.assertEqual(self.state.run_sync()["migrated_opening_count"], 0)

    def test_first_sync_with_path_history_does_not_guess(self):
        # Progress recorded under an ID before path history existed stays put
        self._write_cache(OPENING_PGN_V1)
        self.state.run_sync()
        old_id = self._berlin().id
        self.state.record_opening_result(old_id, solved=True)
        state_path = self.state.rep_sync_state_path
        with open(state_path, encoding="utf-8") as f:
            data = json.load(f)
        for db in data["dbs"].values():
            db.pop("line_paths", None)
        with open(state_path, "w", encoding="utf-8") as f:
            json.dump(data, f)

        self._write_cache(OPENING_PGN_V2)
        summary = self.state.run_sync()
        self.assertEqual(summary["migrated_opening_count"], 0)
        self.assertIsNotNone(self.state.rep_progress.snapshot(old_id))


PARSE_ISSUE_PGN = """[Event "Broken"]
[Site "7"]
[FEN "8/8/8/8/8/4k3/4P3/4K3 w - - 0 1"]
[Result "*"]

1. Kd1 Kd3 2. Qh5 *

[Event "Fine"]
[Site "8"]
[FEN "8/8/8/8/8/3k4/3P4/3K4 w - - 0 1"]
[Result "*"]

1. Ke1 *
"""


class TestSettingsPathsAndParseIssues(_TempServerBase):

    def test_emptied_path_field_falls_back_to_default(self):
        st = self.state.update_settings({"repertoire_dir": "   "})
        self.assertEqual(st["settings"]["repertoire_dir"], common.DEFAULT_REPERTOIRE_DIR)
        self.assertEqual(st["path_defaults"]["exercises_dir"], common.DEFAULT_EXERCISES_DIR)
        st = self.state.update_settings({"repertoire_dir": "D:/Chess/rep"})
        self.assertEqual(st["settings"]["repertoire_dir"], "D:/Chess/rep")

    def test_opening_learn_step_setting_defaults_on_and_saves_as_bool(self):
        self.assertIs(self.state.cfg["opening_learn_new"], True)
        st = self.state.update_settings({"opening_learn_new": 0})
        self.assertIs(st["settings"]["opening_learn_new"], False)
        st = self.state.update_settings({"opening_learn_new": "yes"})
        self.assertIs(st["settings"]["opening_learn_new"], True)

    def test_queue_view_is_saved_per_page_and_checked(self):
        cfg = self.state.cfg
        self.assertEqual((cfg["queue_view"], cfg["opening_queue_view"]), ("list", "list"))
        st = self.state.update_settings({"queue_view": "grid"})
        self.assertEqual((st["settings"]["queue_view"], st["settings"]["opening_queue_view"]), ("grid", "list"))
        st = self.state.update_settings({"queue_view": "tiles", "opening_queue_view": "grid"})
        self.assertEqual((st["settings"]["queue_view"], st["settings"]["opening_queue_view"]), ("grid", "grid"))

    def test_variation_collapsed_is_saved_as_a_bool(self):
        self.assertIs(self.state.cfg["variation_collapsed"], False)
        st = self.state.update_settings({"variation_collapsed": 1})
        self.assertIs(st["settings"]["variation_collapsed"], True)
        st = self.state.update_settings({"variation_collapsed": False})
        self.assertIs(st["settings"]["variation_collapsed"], False)

    def test_game_filters_are_saved_and_checked(self):
        cfg = self.state.cfg
        self.assertEqual(
            (cfg["game_filter_db"], cfg["game_filter_era"], cfg["game_filter_status"], cfg["game_filter_order"]),
            ("__all__", "__all__", "all", "collection"),
        )
        st = self.state.update_settings({
            "game_filter_db": "Classics", "game_filter_era": "1920",
            "game_filter_status": "improve", "game_filter_order": "stale",
        })
        s = st["settings"]
        self.assertEqual(
            (s["game_filter_db"], s["game_filter_era"], s["game_filter_status"], s["game_filter_order"]),
            ("Classics", "1920", "improve", "stale"),
        )
        self.assertEqual(self.state.update_settings({"game_filter_era": "unknown"})["settings"]["game_filter_era"], "unknown")
        # Unknown values are ignored; an empty collection means all of them
        for bad in ({"game_filter_era": "1925"}, {"game_filter_era": "20s"}, {"game_filter_status": "won"},
                    {"game_filter_order": "elo"}):
            s = self.state.update_settings(bad)["settings"]
            self.assertEqual((s["game_filter_era"], s["game_filter_status"], s["game_filter_order"]),
                             ("unknown", "improve", "stale"))
        self.assertEqual(self.state.update_settings({"game_filter_db": " "})["settings"]["game_filter_db"], "__all__")

    def test_daily_limits_have_a_ceiling(self):
        st = self.state.update_settings({"new_per_day": 99999, "opening_new_per_day": 250, "opponent_delay_ms": 3000})
        self.assertEqual(st["settings"]["new_per_day"], server.NEW_PER_DAY_MAX)
        self.assertEqual(st["settings"]["opening_new_per_day"], server.NEW_PER_DAY_MAX)
        self.assertEqual(st["settings"]["opponent_delay_ms"], 3000)

    def test_engine_presets_become_depths(self):
        path = os.path.join(self.tmp.name, "old-settings.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"engine_think": "thorough", "engine_check_think": "normal"}, f)
        cfg = server.settings_mod.load(path)
        self.assertEqual((cfg["engine_depth"], cfg["engine_check_depth"]), (20, engine_mod.CHECK_DEPTH))
        cfg["engine_depth"] = 24
        server.settings_mod.save(cfg, path)
        self.assertEqual(server.settings_mod.load(path)["engine_depth"], 24)

    def test_engine_settings_are_checked(self):
        self.assertEqual(
            (self.state.cfg["engine_depth"], self.state.cfg["engine_threads"], self.state.cfg["engine_strictness"]),
            (engine_mod.GAME_DEPTH, 1, "normal"),
        )
        st = self.state.update_settings({"engine_depth": "22", "engine_check_depth": 14, "engine_live_depth": 30, "engine_threads": 10_000, "engine_strictness": "lenient"})
        self.assertEqual([st["settings"][k] for k in ("engine_depth", "engine_check_depth", "engine_live_depth")], [22, 14, 30])
        self.assertEqual(st["settings"]["engine_threads"], engine_mod.MAX_THREADS)
        self.assertEqual(st["settings"]["engine_strictness"], "lenient")
        self.assertEqual(st["engine"]["thread_choices"], engine_mod.THREAD_CHOICES)
        # Unknown values are ignored
        st = self.state.update_settings({"engine_depth": 1000, "engine_live_depth": "deep", "engine_threads": "x", "engine_strictness": "?"})
        self.assertEqual(
            (st["settings"]["engine_depth"], st["settings"]["engine_threads"], st["settings"]["engine_strictness"]),
            (22, engine_mod.MAX_THREADS, "lenient"),
        )

    def test_sync_reports_games_with_unreadable_moves(self):
        os.makedirs(self.state.cache_dir, exist_ok=True)
        with open(os.path.join(self.state.cache_dir, "book.pgn"), "w", encoding="utf-8") as f:
            f.write(PARSE_ISSUE_PGN)
        summary = self.state.run_sync()  # export fails (no scid.exe) -> cached PGN is parsed
        self.assertEqual(len(summary["parse_issues"]), 1)
        self.assertEqual(summary["parse_issues"][0]["count"], 1)
        self.assertEqual(summary["parse_issues"][0]["samples"][0]["label"], "Broken / 7")
        row = next(d for d in self.state.get_state_payload()["databases"] if d["name"] == "book")
        self.assertEqual(row["parse_issue_count"], 1)

    def test_rename_game_collection_remove_missed_card_and_clear_game_history(self):
        os.makedirs(self.state.cache_dir, exist_ok=True)
        with open(os.path.join(self.state.cache_dir, "book.pgn"), "w", encoding="utf-8") as f:
            f.write(
                '[Event "Endgames"]\n[SetUp "1"]\n[FEN "8/8/8/8/8/4k3/4P3/4K3 w - - 0 1"]\n\n1. Kf1 *\n'
            )
        games_dir = os.path.join(self.tmp.name, "collections")
        os.makedirs(games_dir, exist_ok=True)
        with open(os.path.join(games_dir, "Classics.si5"), "wb") as f:
            f.write(b"")
        os.makedirs(self.state.games_cache_dir, exist_ok=True)
        with open(os.path.join(self.state.games_cache_dir, "Classics.pgn"), "w", encoding="utf-8") as f:
            f.write(
                '[Event "Match"]\n[White "Morphy, Paul"]\n[Black "Anderssen, Adolf"]\n'
                '[Date "1858.12.20"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 1-0\n'
            )
        self.state.update_settings({"games_dir": games_dir})
        self.assertEqual(len(self.state.games), 1)
        g = self.state.games[0]

        # Rename master game collection
        self.state.rename_database("game", "Classics", "Master Classics")
        st = self.state.get_state_payload()
        self.assertEqual(st["game_collections"][0]["display_name"], "Master Classics")
        self.assertEqual(st["games"][0]["db_label"], "Master Classics")

        # Record a game attempt with a miss -> missed-move card created
        rec = self.state.record_game_attempt(g.id, "White", 0, [{"ply": 1, "result": "missed"}])
        self.assertEqual(len(rec["missed_cards"]), 1)
        card_id = rec["missed_cards"][0]["id"]
        self.assertIn(card_id, self.state.exercises_by_id)

        # Remove missed-move card permanently
        st = self.state.exercise_action(card_id, "remove")
        self.assertNotIn(card_id, self.state.exercises_by_id)
        self.assertFalse(any(e["id"] == card_id for e in st["exercises"]))

        # Non-missed exercises cannot be removed
        normal_id = next(e.id for e in self.state.exercises if e.db_name != "Classics")
        with self.assertRaises(ValueError):
            self.state.exercise_action(normal_id, "remove")

        # Clear game attempt history
        st = self.state.game_action(g.id, "clear_history")
        self.assertEqual(st["games"][0]["attempts"], 0)
        self.assertIsNone(st["games"][0]["best_pct"])

    def test_regrade_last_record_easy_updates_fsrs_without_double_counting(self):
        os.makedirs(self.state.cache_dir, exist_ok=True)
        with open(os.path.join(self.state.cache_dir, "book.pgn"), "w", encoding="utf-8") as f:
            f.write(
                '[Event "Endgames"]\n[Round "1"]\n[SetUp "1"]\n[FEN "8/8/8/8/8/4k3/4P3/4K3 w - - 0 1"]\n\n1. Kf1 *\n\n'
                '[Event "Endgames"]\n[Round "2"]\n[SetUp "1"]\n[FEN "8/8/8/8/8/4k3/4P3/3K4 w - - 0 1"]\n\n1. Ke1 *\n'
            )
        self.state.run_sync()
        ex_id = self.state.exercises[0].id
        good = self.state.record_result(ex_id, solved=True, hinted=False)
        self.assertAlmostEqual(good["difficulty"], 5.28, places=1)
        self.assertEqual(good["exercise"]["attempts"], 1)

        easy = self.state.regrade_last_record_easy(ex_id)
        self.assertIsNotNone(easy)
        self.assertAlmostEqual(easy["difficulty"], 3.22, places=1)
        self.assertGreater(easy["stability"], good["stability"])
        self.assertEqual(easy["exercise"]["attempts"], 1)
        self.assertEqual(easy["exercise"]["solved_count"], 1)
        # Review log holds a single rating=4 entry (no duplicate)
        log = self.state.progress.read_review_log()
        ex_events = [ev for ev in log if ev.get("id") == ex_id]
        self.assertEqual(len(ex_events), 1)
        self.assertEqual(ex_events[0]["rating"], 4)
        # Cannot re-apply easy=True twice in a row
        self.assertIsNone(self.state.regrade_last_record_easy(ex_id, easy=True))
        # Toggling back to Good restores original D/S and keeps a single rating=3 log entry
        reverted = self.state.regrade_last_record_easy(ex_id, easy=False)
        self.assertIsNotNone(reverted)
        self.assertAlmostEqual(reverted["difficulty"], good["difficulty"], places=2)
        self.assertAlmostEqual(reverted["stability"], good["stability"], places=2)
        self.assertEqual(reverted["exercise"]["attempts"], 1)
        log2 = [ev for ev in self.state.progress.read_review_log() if ev.get("id") == ex_id]
        self.assertEqual(len(log2), 1)
        self.assertEqual(log2[0]["rating"], 3)
        # Can still toggle back to Easy again on the same card
        easy2 = self.state.regrade_last_record_easy(ex_id, easy=True)
        self.assertIsNotNone(easy2)
        self.assertAlmostEqual(easy2["difficulty"], 3.22, places=1)
        # Cannot apply after a miss or hint
        ex2 = self.state.exercises[1].id
        self.state.record_result(ex2, solved=True, hinted=True)
        self.assertIsNone(self.state.regrade_last_record_easy(ex2))
        self.state.record_result(ex2, solved=False, hinted=False)
        self.assertIsNone(self.state.regrade_last_record_easy(ex2))

    def _regrade_to(self, ex_id, rating):
        return self.state.regrade_last_record_easy(ex_id, request={"rating": rating})

    def test_a_missed_review_can_be_regraded_only_to_again_or_hard(self):
        os.makedirs(self.state.cache_dir, exist_ok=True)
        with open(os.path.join(self.state.cache_dir, "book.pgn"), "w", encoding="utf-8") as f:
            f.write('[Event "Endgames"]\n[Round "1"]\n[SetUp "1"]\n[FEN "8/8/8/8/8/4k3/4P3/4K3 w - - 0 1"]\n\n1. Kf1 *\n')
        self.state.run_sync()
        ex_id = self.state.exercises[0].id
        self.state.record_result(ex_id, solved=False, hinted=False)
        with self.assertRaisesRegex(ValueError, "Again or Hard"):
            self._regrade_to(ex_id, 3)
        hard = self._regrade_to(ex_id, 2)
        self.assertEqual(hard["rating"], 2)
        # Still capped after the first correction
        with self.assertRaises(ValueError):
            self._regrade_to(ex_id, 4)
        # An assisted solve is capped the same way; a clean one isn't
        self.state.record_result(ex_id, solved=True, hinted=True)
        with self.assertRaises(ValueError):
            self._regrade_to(ex_id, 3)
        self.state.record_result(ex_id, solved=True, hinted=False)
        self.assertEqual(self._regrade_to(ex_id, 4)["rating"], 4)
        self.assertEqual(self._regrade_to(ex_id, 1)["rating"], 1)
        self.assertEqual(self._regrade_to(ex_id, 3)["rating"], 3)

    def test_startup_sync_runs_once_in_the_background(self):
        self.state.cfg["auto_sync_on_startup"] = True
        self.assertTrue(self.state.start_startup_sync())
        for _ in range(200):
            if not self.state.get_state_payload()["syncing"]:
                break
            time.sleep(0.05)
        self.assertFalse(self.state.get_state_payload()["syncing"])
        self.assertIsNotNone(self.state.last_sync_summary)


EXERCISE_PGN = """[Event "Endgames"]
[Site "1"]
[FEN "8/8/8/8/8/4k3/4P3/4K3 w - - 0 1"]
[Result "*"]

1. Kf1 *
"""
EXERCISE_PGN_ADDED = EXERCISE_PGN + """
[Event "Endgames"]
[Site "2"]
[FEN "8/8/8/8/8/3k4/3P4/3K4 w - - 0 1"]
[Result "*"]

1. Ke1 *
"""
GAMES_PGN = """[Event "Match"]
[White "Morphy, Paul"]
[Black "Anderssen, Adolf"]
[Date "1858.12.20"]
[Result "1-0"]

1. e4 e5 2. Nf3 Nc6 1-0
"""


class TestStartupWithSyncOff(unittest.TestCase):
    """With "Sync on startup" off, the app opens with what the last sync saved."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.pgn = {"book": EXERCISE_PGN, "white_rep": OPENING_PGN_V1, "classics": GAMES_PGN}
        self.si5 = {}
        cfg = {"scid_dir": self._path("no_scid"), "auto_sync_on_startup": False}
        for key, name in (("exercises_dir", "book"), ("repertoire_dir", "white_rep"), ("games_dir", "classics")):
            cfg[key] = self._path(key)
            os.makedirs(cfg[key])
            self.si5[name] = os.path.join(cfg[key], f"{name}.si5")
            open(self.si5[name], "wb").close()
        with open(self._path("settings.json"), "w", encoding="utf-8") as f:
            json.dump(cfg, f)
        patcher = mock.patch.object(scid_sync, "export_scid_to_pgn", side_effect=self._export)
        self.export = patcher.start()
        self.addCleanup(patcher.stop)

    def _path(self, name):
        return os.path.join(self.tmp.name, name)

    def _export(self, si5_path, out_pgn_path, **_kwargs):
        with open(out_pgn_path, "w", encoding="utf-8") as f:
            f.write(self.pgn[os.path.splitext(os.path.basename(si5_path))[0]])

    def _app(self):
        state = server.AppState(
            settings_path=self._path("settings.json"),
            progress_path=self._path("progress.json"),
            sync_state_path=self._path("sync_state.json"),
            cache_dir=self._path("pgn_cache"),
        )
        state.lichess.start = mock.Mock(return_value=False)
        return state

    def _start(self):
        """Open the app as src/app.py does, and wait until it has loaded."""
        state = self._app()
        state.cfg["lichess_username"] = "someone"
        self.export.reset_mock()
        self.assertFalse(state.start_startup_sync())
        deadline = time.time() + 10
        while state.get_state_payload()["syncing"]:
            self.assertLess(time.time(), deadline, "the startup load never finished")
            time.sleep(0.02)
        self.export.assert_not_called()
        state.lichess.start.assert_not_called()
        return state

    def _sync_files(self, state):
        out = {}
        for path in (state.sync_state_path, state.rep_sync_state_path, state.games_sync_state_path):
            with open(path, encoding="utf-8") as f:
                out[path] = f.read()
        return out

    def test_books_load_from_the_last_sync_without_syncing(self):
        first = self._app()
        first.run_sync()
        before = self._sync_files(first)
        synced = first.db_stats["book"]["last_synced"]

        state = self._start()
        self.assertEqual((len(state.exercises), len(state.openings), len(state.games)), (1, 2, 1))
        self.assertEqual(state.sync_errors, [])
        self.assertIsNone(state.last_sync_summary)  # it loaded; it didn't sync
        self.assertEqual(state.db_stats["book"]["last_synced"], synced)
        self.assertEqual(self._sync_files(state), before)

    def test_changes_wait_for_the_next_real_sync(self):
        first = self._app()
        first.run_sync()
        berlin = next(ln.id for ln in first.openings if "Nf6" in ln.ref)
        first.record_opening_result(berlin, solved=True)

        # Both databases are edited in SCID while the app is closed
        self.pgn.update(book=EXERCISE_PGN_ADDED, white_rep=OPENING_PGN_V2)
        for name in ("book", "white_rep"):
            with open(self.si5[name], "wb") as f:
                f.write(b"edited")

        state = self._start()
        self.assertEqual(len(state.exercises), 1)
        self.assertTrue(state.db_stats["book"]["stale"])
        self.assertIsNotNone(state.rep_progress.snapshot(berlin))

        summary = state.run_sync()
        self.assertEqual(sorted(summary["exported_dbs"]), ["book", "white_rep"])
        self.assertEqual((len(state.exercises), summary["new_count"]), (2, 1))
        self.assertEqual(summary["migrated_opening_count"], 1)
        state.lichess.start.assert_called_once()

    def test_a_first_start_with_nothing_saved_is_empty_without_errors(self):
        state = self._start()
        self.assertEqual((state.exercises, state.openings, state.games, state.sync_errors), ([], [], [], []))
        state.run_sync()
        self.assertEqual((len(state.exercises), len(state.openings), len(state.games)), (1, 2, 1))


NEW_LINES_PGN = """[Event "A1 Ruy Lopez"]
[Site "Rep_White"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 (3... Nf6 4. d3 Bc5 5. c3) 4. Ba4 Nf6 5. O-O *

[Event "B1 Petroff"]
[Site "Rep_White"]
[Result "*"]

1. e4 e5 2. Nf3 Nf6 3. Nxe5 d6 4. Nf3 *

[Event "C1 Sicilian"]
[Site "Rep_White"]
[Result "*"]

1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 *
"""


def patch_events(app, events):
    return mock.patch.object(app.ledger, "events", events)


class TestNewLineOrder(unittest.TestCase):
    """New opening lines come in the order your Lichess games need them."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        path = lambda *parts: os.path.join(self.tmp.name, *parts)  # noqa: E731
        os.makedirs(path("rep"))
        os.makedirs(path("repertoire_cache"))
        open(path("rep", "white_rep.si5"), "wb").close()
        with open(path("repertoire_cache", "white_rep.pgn"), "w", encoding="utf-8") as f:
            f.write(NEW_LINES_PGN)
        with open(path("settings.json"), "w", encoding="utf-8") as f:
            json.dump({"exercises_dir": path("none"), "repertoire_dir": path("rep"), "games_dir": path("none"),
                       "scid_dir": path("none"), "lichess_username": "tester"}, f)
        self.app = server.AppState(settings_path=path("settings.json"), progress_path=path("progress.json"),
                                   sync_state_path=path("sync_state.json"), cache_dir=path("pgn_cache"))
        self.games = []
        self.app.lichess.games = lambda *_: self.games
        self.app.run_sync(cached_only=True)

    def _play(self, *games):
        self.games = [{"id": str(i), "t": int((time.time() - 86400) * 1000), "c": "w", "s": "rapid", "m": m}
                      for i, m in enumerate(games)]
        self.app.priority_key = None

    def _order(self):
        by_id = self.app.openings_by_id
        ids = self.app.get_state_payload()["training"]["new_order"]
        return [(by_id[i].chapter[:2], by_id[i].ref) for i in ids]

    def test_lines_your_games_reach_come_first_with_the_main_line_before_its_sidelines(self):
        self.assertEqual(self._order(), [])  # no games: book order
        berlin = "e2e4 e7e5 g1f3 b8c6 f1b5 g8f6 d2d3 f8c5 b1c3"
        sicilian = "e2e4 c7c5 g1f3 d7d6 f1c4"
        self._play(berlin, sicilian, sicilian, sicilian)
        order = self._order()
        self.assertEqual([c for c, _ in order], ["C1", "A1", "A1"])  # nothing reached the Petroff
        self.assertEqual(order[1][1], "main")  # though only the Berlin came up

    def test_a_started_line_leaves_the_order_and_counts_as_taught(self):
        self._play("e2e4 c7c5 g1f3 d7d6 f1c4", "e2e4 e7e5 g1f3 g8f6 b1c3")
        self.assertEqual({c for c, _ in self._order()}, {"C1", "B1"})
        line = next(ln for ln in self.app.openings if ln.chapter.startswith("C1"))
        self.app.record_opening_result(line.id, solved=True)
        self.assertEqual([c for c, _ in self._order()], ["B1"])

    def test_without_a_lichess_account_book_order_stays(self):
        self._play("e2e4 c7c5 g1f3 d7d6 f1c4")
        self.assertTrue(self._order())
        self.app.cfg["lichess_username"] = ""
        self.assertEqual(self._order(), [])

    def test_reviewed_today_leaves_out_lines_started_today(self):
        old, new = self.app.openings[:2]
        now = time.time()
        self.app.rep_progress.record(old.id, now=now - 3 * 86400)
        limits = lambda: self.app.get_state_payload()["training"]["limits"]["opening"]  # noqa: E731
        self.assertEqual((limits()["reviewed"], limits()["started"]), (0, 0))
        self.app.record_opening_result(old.id, solved=True)
        self.app.record_opening_result(new.id, solved=True)
        self.assertEqual((limits()["reviewed"], limits()["started"]), (1, 1))

    def _start(self, days, line="main", chapter="A1"):
        """(start ply, moves skipped) of a line after reviews: (days ago, chapter, ref, start, missed plies, rating)."""
        find = lambda c, r: next(ln for ln in self.app.openings if ln.chapter.startswith(c) and ln.ref == r)  # noqa: E731
        events = [{"kind": "opening", "id": find(c, r).id, "ts": time.time() - ago * 86400, "rating": rating,
                   "study": {"start": start, "errors": [{"ply": p} for p in missed]}}
                  for ago, c, r, start, missed, rating in days]
        ln = find(chapter, line)
        with patch_events(self.app, events):
            row = self.app.get_opening_detail(ln.id)
        return row["start_ply"], row["known_moves"]

    def test_main_lines_start_after_the_first_moves_you_know(self):
        for ln in self.app.openings:
            self.app.rep_progress.record(ln.id, now=time.time() - 9 * 86400)
        clean = [(d, "A1", "main", "full", [], 3) for d in (3, 2, 1)]
        self.assertEqual(self._start([]), (0, 0))
        self.assertEqual(self._start(clean[:2]), (0, 0))  # two days aren't enough
        self.assertEqual(self._start([clean[0], clean[1], clean[1]]), (0, 0))  # nor is one day counted twice
        self.assertEqual(self._start(clean), (6, 3))  # three moves at most
        # 1.e4 and 2.Nf3 (after 1...e5) are shared with the Petroff; after 1...c5 only 1.e4 is
        self.assertEqual(self._start(clean, chapter="B1"), (4, 2))
        self.assertEqual(self._start(clean, chapter="C1"), (2, 1))
        # A sideline still starts at its own branch
        berlin = next(ln for ln in self.app.openings if ln.ref == "3...Nf6")
        self.assertEqual(self._start(clean, line="3...Nf6"), (berlin.branch_ply, 0))

    def test_a_miss_brings_the_first_moves_back(self):
        for ln in self.app.openings:
            self.app.rep_progress.record(ln.id, now=time.time() - 9 * 86400)
        clean = [(d, "A1", "main", "full", [], 3) for d in (5, 4, 3)]
        self.assertEqual(self._start([*clean, (1, "A1", "main", "full", [2], 2)]), (2, 1))  # 2.Nf3 missed
        # Reviews that started later say nothing about the skipped moves, and a failed one
        # nothing about the moves after the miss
        self.assertEqual(self._start([*clean, (1, "A1", "3...Nf6", "branch", [6], 1)]), (6, 3))
        self.assertEqual(self._start([(d, "A1", "main", "full", [2], 1) for d in (3, 2, 1)]), (2, 1))
        # Not started yet: the whole line
        self.app.rep_progress.data.clear()
        self.assertEqual(self._start(clean), (0, 0))

    def _suggested(self, *ratings):
        """Today's suggested new lines (of 8) after these delayed reviews of long lines yesterday."""
        self.app.cfg["opening_new_per_day"] = 8
        self.app.ledger.extra.pop("limits", None)  # the suggestion is otherwise fixed for the day
        events = [{"kind": "opening", "id": str(i), "ts": time.time() - 86400 - i, "rating": r, "elapsed_days": 3,
                   "study": {"moves": 9, "errors": [{"expected": "Nf3", "ply": 9}] if r < 3 else []}}
                  for i, r in enumerate(ratings)]
        with patch_events(self.app, events):
            return self.app.get_state_payload()["training"]["limits"]["opening"]["recommended"]

    def test_the_suggested_limit_counts_hard_as_a_pass(self):
        again, hard, good = 1, 2, 3
        self.assertEqual(self._suggested(*[hard] * 10, *[good] * 10), 8)
        self.assertEqual(self._suggested(*[again] * 3, *[hard] * 17), 8)  # 85% passed
        self.assertEqual(self._suggested(*[again] * 4, *[good] * 16), 6)  # 80%
        self.assertEqual(self._suggested(*[again] * 7, *[good] * 13), 4)  # 65%
        self.assertEqual(self._suggested(*[again] * 10, *[good] * 10), 2)
        self.assertEqual(self._suggested(*[again] * 19), 8)  # too few to judge


if __name__ == "__main__":
    unittest.main()
