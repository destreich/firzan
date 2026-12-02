"""Integration tests for server.py HTTP/JSON API, token auth, variation trees, and SRS grading."""
import json
import os
import sys
import tempfile
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import common
import scid_sync
import server


class TestServerAPI(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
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

        # POST with valid token succeeds
        st = self._post_json("/api/settings", {"theme": "solarized", "new_per_day": 20}, token=self.srv.api_token)
        self.assertEqual(st["settings"]["theme"], "solarized")
        self.assertEqual(st["settings"]["new_per_day"], 20)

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

        # Grade move 1 as solved
        rec = self._post_json(
            "/api/record",
            {"exercise_id": ex_row["id"], "solved": True, "hinted": False},
            token=self.srv.api_token,
        )
        self.assertEqual(rec["level"], 1)
        self.assertEqual(rec["exercise"]["status"], "solved")
        self.assertEqual(rec["summary"]["solved"], 1)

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


if __name__ == "__main__":
    unittest.main()
