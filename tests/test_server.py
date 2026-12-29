"""Integration tests for server.py HTTP/JSON API, token auth, variation trees, and SRS grading."""
import http.client
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import engine as engine_mod
import exercises as exercises_mod
import repertoire as repertoire_mod
import sample_books
import server


class TestServerAPI(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings.json"),
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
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
        self.assertIn("Firzan", html)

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

    def test_end_to_end_exercise_detail_and_srs_record(self):
        sample_books.put(self.tmp.name, "exercise", "Endgames")
        self.state.load_books()
        st = self._get_json("/api/state")
        self.assertGreaterEqual(len(st["exercises"]), 4)
        self.assertEqual(st["book_problems"], {"errors": [], "unreadable": []})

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
        sample_books.put(self.tmp.name, "repertoire", "White_Repertoire")
        self.state.load_books()
        st = self._get_json("/api/state")
        self.assertGreater(len(st["openings"]), 1)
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
        self.assertEqual(st_mode["opening_summary"]["new_left"], min(6, len(st["openings"])))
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
    """A live server whose library has one exercise book, "book"."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        sample_books.put(self.tmp.name, "exercise", "book", EXERCISE_PGN)
        self.state = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings.json"),
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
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

        # The name survives a restart
        reloaded = server.AppState(
            settings_path=self.state.settings_path,
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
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

# Same repertoire after an edit: the Berlin sideline gained two more moves
OPENING_PGN_V2 = OPENING_PGN_V1.replace("5. c3)", "5. c3 O-O 6. O-O)")


class TestOpeningProgressCarryOver(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self._write(OPENING_PGN_V1)
        self.state = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings.json"),
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
        )

    def tearDown(self):
        self.tmp.cleanup()

    def _write(self, text):
        sample_books.put(self.tmp.name, "repertoire", "white_rep", text)

    def _migrated(self):
        try:
            with open(self.state.rep_migration_log_path, encoding="utf-8") as f:
                return [json.loads(line) for line in f if line.strip()]
        except FileNotFoundError:
            return []

    def _berlin(self):
        return next(ln for ln in self.state.openings if "Nf6" in ln.ref)

    def test_studied_line_keeps_progress_after_being_extended(self):
        self.state.load_books()
        old_id = self._berlin().id
        main_id = next(ln.id for ln in self.state.openings if ln.id != old_id)
        self.state.record_opening_result(old_id, solved=True)
        self.state.record_opening_result(main_id, solved=False)
        old_entry = self.state.rep_progress.snapshot(old_id)
        main_entry = self.state.rep_progress.snapshot(main_id)

        self._write(OPENING_PGN_V2)
        self.state.load_books()
        new_line = self._berlin()
        self.assertNotEqual(new_line.id, old_id)
        self.assertFalse(any(ln.is_new for ln in self.state.openings))

        prog = self.state.rep_progress
        self.assertIsNone(prog.snapshot(old_id))
        moved = prog.snapshot(new_line.id)
        self.assertEqual(moved["migrated_from"], old_id)
        for k in ("attempts", "stability", "difficulty", "due", "seen"):
            self.assertEqual(moved[k], old_entry[k])
        self.assertEqual(prog.snapshot(main_id), main_entry)  # untouched line unchanged

        self.assertEqual([(m["from"], m["to"], m["kind"]) for m in self._migrated()], [(old_id, new_line.id, "extended")])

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

        # Reading the books again with no edits moves nothing
        self.state.load_books()
        self.assertEqual(len(self._migrated()), 1)

    def test_first_time_with_path_history_does_not_guess(self):
        # Progress recorded under an ID before path history existed stays put
        self.state.load_books()
        old_id = self._berlin().id
        self.state.record_opening_result(old_id, solved=True)
        state_path = self.state.rep_sync_state_path
        with open(state_path, encoding="utf-8") as f:
            data = json.load(f)
        for db in data["dbs"].values():
            db.pop("line_paths", None)
        with open(state_path, "w", encoding="utf-8") as f:
            json.dump(data, f)

        self._write(OPENING_PGN_V2)
        self.state.load_books()
        self.assertEqual(self._migrated(), [])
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


class TestSettingsAndParseIssues(_TempServerBase):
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

    def _put_book(self, text):
        sample_books.put(self.tmp.name, "exercise", "book", text)
        self.state.load_books()

    def test_games_with_unreadable_moves_are_reported(self):
        with self.assertLogs("chess.pgn", level="ERROR"):
            self._put_book(PARSE_ISSUE_PGN)
        self.assertEqual(self.state.book_problems["unreadable"], [{"book": "book", "count": 1}])
        self.assertEqual(self.state.db_stats["book"]["parse_issues"][0]["label"], "Broken / 7")
        row = next(d for d in self.state.get_state_payload()["databases"] if d["name"] == "book")
        self.assertEqual(row["parse_issue_count"], 1)

    def test_rename_game_collection_remove_missed_card_and_clear_game_history(self):
        sample_books.put(self.tmp.name, "game", "Classics", GAMES_PGN)
        self.state.load_books()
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
        self._put_book(
            '[Event "Endgames"]\n[Round "1"]\n[SetUp "1"]\n[FEN "8/8/8/8/8/4k3/4P3/4K3 w - - 0 1"]\n\n1. Kf1 *\n\n'
            '[Event "Endgames"]\n[Round "2"]\n[SetUp "1"]\n[FEN "8/8/8/8/8/4k3/4P3/3K4 w - - 0 1"]\n\n1. Ke1 *\n')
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
        self._put_book(EXERCISE_PGN)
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


class TestStart(unittest.TestCase):
    """The app reads its books when it starts, in the background."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.put("exercise", "book", EXERCISE_PGN)
        self.put("repertoire", "white_rep", OPENING_PGN_V1)
        self.put("game", "classics", GAMES_PGN)

    def put(self, *book):
        return sample_books.put(self.tmp.name, *book)

    def start(self):
        """Open the app as src/app.py does, and wait until it has loaded."""
        path = lambda name: os.path.join(self.tmp.name, name)  # noqa: E731
        state = server.AppState(settings_path=path("settings.json"), progress_path=path("progress.json"),
                                sync_state_path=path("sync_state.json"))
        state.cfg["lichess_username"] = "someone"
        state.lichess.start = mock.Mock(return_value=False)
        state.start_loading()
        deadline = time.time() + 10
        while state.get_state_payload()["loading"]:
            self.assertLess(time.time(), deadline, "the books were never read")
            time.sleep(0.02)
        return state

    def test_books_are_read_and_lichess_is_asked_for_new_games(self):
        state = self.start()
        self.assertEqual((len(state.exercises), len(state.openings), len(state.games)), (1, 2, 1))
        self.assertFalse(any(c.is_new for c in (*state.exercises, *state.openings)))
        state.lichess.start.assert_called_once()

    def test_changes_made_to_the_files_are_noticed(self):
        first = self.start()
        berlin = next(ln.id for ln in first.openings if "Nf6" in ln.ref)
        first.record_opening_result(berlin, solved=True)
        self.put("exercise", "book", EXERCISE_PGN_ADDED)
        self.put("repertoire", "white_rep", OPENING_PGN_V2)
        self.put("exercise", "extra", EXERCISE_PGN)
        state = self.start()
        self.assertEqual([(e.db_name, e.is_new) for e in state.exercises], [("book", False), ("book", True), ("extra", False)])
        line = next(ln for ln in state.openings if "Nf6" in ln.ref)
        self.assertEqual((line.is_new, state.rep_progress.attempts(line.id)), (False, 1))

    def test_a_missing_or_unreadable_book_leaves_the_others(self):
        self.start()
        os.remove(self.put("exercise", "book", ""))
        real = exercises_mod.load_pgn_file
        with mock.patch.object(exercises_mod, "load_pgn_file", side_effect=lambda *a, **k: real(*a, **k)), \
                mock.patch.object(repertoire_mod, "load_repertoire_pgn_file", side_effect=ValueError("odd")):
            state = self.start()
        self.assertEqual((len(state.exercises), len(state.openings), len(state.games)), (0, 0, 1))
        problems = {p["book"]: p["error"] for p in state.book_problems["errors"]}
        self.assertEqual(sorted(problems), ["book", "white rep"])
        self.assertIn("gone", problems["book"])

    def test_an_empty_app_starts_without_errors(self):
        self.tmp.cleanup()
        state = self.start()
        self.assertEqual((state.exercises, state.openings, state.games), ([], [], []))
        self.assertEqual(state.book_problems, {"errors": [], "unreadable": []})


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
        sample_books.put(self.tmp.name, "repertoire", "white_rep", NEW_LINES_PGN)
        with open(path("settings.json"), "w", encoding="utf-8") as f:
            json.dump({"lichess_username": "tester"}, f)
        self.app = server.AppState(settings_path=path("settings.json"), progress_path=path("progress.json"),
                                   sync_state_path=path("sync_state.json"))
        self.games = []
        self.app.lichess.games = lambda *_: self.games
        self.app.load_books()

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

    def test_the_suggested_limit_is_halved_when_due_lines_take_over_half_an_hour_at_your_pace(self):
        for ln in self.app.openings:
            self.app.rep_progress.record(ln.id, now=time.time() - 60 * 86400)
        due = len(self.app.openings)
        for minutes, suggested in ((29, 8), (31, 4)):
            with unittest.mock.patch("training.paces", return_value={"opening": (minutes * 60 / due, 5)}):
                self.assertEqual(self._suggested(), suggested)

    def test_engine_batch_workers_setting_validation(self):
        import engine as engine_mod
        self.addCleanup(self.app.evals.close)
        payload = self.app.get_state_payload()
        self.assertEqual(payload["engine"]["default_batch_workers"], engine_mod.DEFAULT_BATCH_WORKERS)
        self.assertEqual(self.app.cfg["engine_batch_workers"], 0)
        # Valid positive value clamped to MAX_THREADS
        self.app.update_settings({"engine_batch_workers": 999})
        self.assertEqual(self.app.cfg["engine_batch_workers"], engine_mod.MAX_THREADS)
        # Zero and negative normalize to 0 (Auto)
        self.app.update_settings({"engine_batch_workers": -2})
        self.assertEqual(self.app.cfg["engine_batch_workers"], 0)
        # Bool and invalid strings are ignored
        self.app.update_settings({"engine_batch_workers": 1})
        self.app.update_settings({"engine_batch_workers": True})
        self.app.update_settings({"engine_batch_workers": "invalid"})
        self.assertEqual(self.app.cfg["engine_batch_workers"], 1)


class TestAdditionalRoutesAndSettings(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        sample_books.put(self.tmp.name, "repertoire", "White_Repertoire")
        self.state = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings.json"),
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync.json"),
        )
        self.state.cfg["engine_path"] = os.path.join(self.tmp.name, "no_engine")
        self.state.load_books()
        self.srv = server.DrillsServer(app_state=self.state, port=0)
        self.url = self.srv.start()
        self.addCleanup(self.srv.stop)

    def _post(self, path, payload):
        req = Request(
            self.url.rstrip("/") + path,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-SCID-Token": self.srv.api_token},
            method="POST",
        )
        with urlopen(req) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def test_live_engine_blunder_scan_and_error_http_routes(self):
        # /api/engine/live without Stockfish returns available=False; bad FEN returns 400; stop returns stopped
        res = self._post("/api/engine/live", {"client": "c1", "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "start": True})
        self.assertFalse(res["available"])
        with self.assertRaises(HTTPError) as bad_fen:
            self._post("/api/engine/live", {"client": "c1", "fen": "not-a-fen", "start": True})
        self.assertEqual(bad_fen.exception.code, 400)
        bad_fen.exception.close()
        self.assertIn("stopped", self._post("/api/engine/live/stop", {"client": "c1"}))

        # /api/lichess/blunders/scan and /stop respond cleanly
        scan = self._post("/api/lichess/blunders/scan", {})
        self.assertFalse(scan["started"])
        stop = self._post("/api/lichess/blunders/stop", {})
        self.assertEqual(stop["lichess"]["blunders"]["state"], "idle")

        # Static path traversal and unknown routes return 404; invalid JSON returns 400
        for path in ("/static/../server.py", "/api/does_not_exist"):
            with self.assertRaises(HTTPError) as ctx:
                urlopen(self.url.rstrip("/") + path)
            self.assertEqual(ctx.exception.code, 404)
            ctx.exception.close()

        raw_req = Request(
            self.url.rstrip("/") + "/api/settings",
            data=b"{bad json",
            headers={"Content-Type": "application/json", "X-SCID-Token": self.srv.api_token},
            method="POST",
        )
        with self.assertRaises(HTTPError) as bad_json:
            urlopen(raw_req)
        self.assertEqual(bad_json.exception.code, 400)
        bad_json.exception.close()

    def test_opening_record_easy_and_games_page_revision(self):
        ln = self.state.openings[0]
        rec = self._post("/api/opening/record", {"line_id": ln.id, "solved": True, "hinted": False})
        self.assertEqual(rec["opening"]["recent_ratings"], [3])
        # Regrading to Easy succeeds on a clean solve
        easy = self._post("/api/opening/record/easy", {"line_id": ln.id, "easy": True})
        self.assertEqual(easy["opening"]["recent_ratings"], [4])
        # Regrading an unrecorded/unknown opening fails with 409 Conflict and must not bump revision
        rev_before_err = self.state.revision
        with self.assertRaises(HTTPError) as ctx:
            self._post("/api/opening/record/easy", {"line_id": "missing", "easy": True})
        self.assertEqual(ctx.exception.code, 409)
        ctx.exception.close()
        self.assertEqual(self.state.revision, rev_before_err)

        # Updating only games_page must not bump revision
        rev_before = self.state.revision
        self._post("/api/settings", {"games_page": {"panes": {"left": 38.0}}})
        self.assertEqual(self.state.revision, rev_before)
        # Nor does moving the lines between the panes of the other pages
        self._post("/api/settings", {"pane_sizes": {"board": 38.0, "unknown": 5}})
        self.assertEqual(self.state.cfg["pane_sizes"], {"board": 38.0})
        self.assertEqual(self.state.revision, rev_before)

    def test_update_settings_clamps_ranges_and_rejects_invalid_choices(self):
        st = self._post("/api/settings", {
            "fsrs_retention": 95,          # percent > 1.0 converted to 0.95
            "fsrs_max_interval": 99999,    # clamped to 3650
            "fsrs_relearn_minutes": 0,     # clamped to 1
            "ui_scale": 5.0,               # clamped to 1.50
            "theme": "invalid_theme",      # rejected
            "board_theme": "nope",         # rejected
            "board_coords": "nowhere",     # rejected
            "opening_start_mode": "bad",   # rejected
            "stats_ch_side": "purple",     # rejected
            "engine_threads": True,        # bool rejected
            "lichess_blunder_speeds": ["bullet", "bogus"],
        })["settings"]
        self.assertAlmostEqual(st["fsrs_retention"], 0.95)
        self.assertEqual(st["fsrs_max_interval"], 3650)
        self.assertEqual(st["fsrs_relearn_minutes"], 1)
        self.assertAlmostEqual(st["ui_scale"], 1.50)
        self.assertEqual(st["theme"], "slate")
        self.assertEqual(st["board_theme"], "encroissant")
        self.assertEqual(st["board_coords"], "inside")
        self.assertEqual(st["opening_start_mode"], "branch")
        self.assertEqual(st["stats_ch_side"], "all")
        self.assertEqual(st["engine_threads"], 1)
        self.assertEqual(st["lichess_blunder_speeds"], ["bullet"])

    def test_changing_post_returns_post_bump_revision_and_online_book_survives_delete(self):
        # State-returning POST must include the incremented revision so the client doesn't refetch immediately
        before_rev = self.state.revision
        res = self._post("/api/settings", {"new_per_day": 11})
        self.assertEqual(res["revision"], before_rev + 1)
        self.assertEqual(self.state.revision, res["revision"])

        # Deleting the Online book must not break adding a future Lichess game
        pgn = '[Event "Rapid"]\n[Site "https://lichess.org/abc12345"]\n[White "Me"]\n[Black "Opp"]\n[Result "1-0"]\n\n1. e4 e5 1-0\n'
        pgn2 = '[Event "Rapid"]\n[Site "https://lichess.org/def67890"]\n[White "Me"]\n[Black "Opp"]\n[Result "1-0"]\n\n1. d4 d5 1-0\n'
        with mock.patch("lichess.fetch_pgn", side_effect=[pgn, pgn2]):
            first = self.state.add_lichess_game("abc12345")
            self.state.library.delete("mine", first["book"], "Online")
            self.state.load_books()
            second = self.state.add_lichess_game("def67890")
            self.assertNotEqual(second["book"], first["book"])
            # Adding a third game reuses the recreated Online book by display name
            pgn3 = '[Event "Rapid"]\n[Site "https://lichess.org/ghi11111"]\n[White "Me"]\n[Black "Opp"]\n[Result "1-0"]\n\n1. c4 e5 1-0\n'
            with mock.patch("lichess.fetch_pgn", return_value=pgn3):
                third = self.state.add_lichess_game("ghi11111")
            self.assertEqual(third["book"], second["book"])

    def test_split_css_and_fonts_serve_with_expected_content_types(self):
        for rel, expected_ct in [
            ("/static/css/base.css", "text/css"),
            ("/static/css/drills.css", "text/css"),
            ("/static/css/stats.css", "text/css"),
            ("/static/css/explorer.css", "text/css"),
            ("/static/css/library.css", "text/css"),
            ("/static/css/viewer.css", "text/css"),
            ("/static/fonts/inter-var.woff2", "font/woff2"),
        ]:
            conn = http.client.HTTPConnection("127.0.0.1", self.srv.port, timeout=5)
            try:
                conn.request("GET", rel)
                resp = conn.getresponse()
                body = resp.read()
                self.assertEqual(resp.status, 200, rel)
                self.assertIn(expected_ct, resp.getheader("Content-Type", ""))
                self.assertGreater(len(body), 0, rel)
            finally:
                conn.close()

    def test_make_handler_accepts_integer_max_body_bytes_and_dialogs_destroy_root_on_error(self):
        import dialogs
        import http_api

        handler_cls = http_api.make_handler(
            self.state, "tok",
            get_pieces_svg_map=lambda: {},
            step_board_move=lambda fen, uci: {"fen": fen},
            max_body_bytes=4,
        )
        srv = http_api._LocalHTTPServer(("127.0.0.1", 0), handler_cls)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
            try:
                conn.request(
                    "POST", "/api/settings",
                    body=b'{"new_per_day": 5}',
                    headers={"Content-Type": "application/json", "X-SCID-Token": "tok"},
                )
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 400)
            finally:
                conn.close()
        finally:
            srv.shutdown()
            srv.server_close()

        # dialogs._with_tk_root must destroy the hidden Tk window even if filedialog raises
        destroyed = []
        fake_root = mock.Mock()
        fake_root.destroy.side_effect = lambda: destroyed.append(True)
        fake_tk = mock.Mock(Tk=mock.Mock(return_value=fake_root), TclError=RuntimeError)
        fake_fd = mock.Mock(askdirectory=mock.Mock(side_effect=RuntimeError("boom")))
        fake_tk.filedialog = fake_fd
        with mock.patch.dict(sys.modules, {"tkinter": fake_tk, "tkinter.filedialog": fake_fd}):
            with self.assertRaises(RuntimeError):
                dialogs.pick_folder()
        self.assertEqual(destroyed, [True])


if __name__ == "__main__":
    unittest.main()
