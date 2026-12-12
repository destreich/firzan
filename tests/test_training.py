import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import lichess
import scid_sync


class RecoveryTests(unittest.TestCase):
    def test_retry_after_failed_export(self):
        with tempfile.TemporaryDirectory() as folder:
            db = dict(name="sample", display_name="Sample", fingerprint="1", si5_path="sample")
            def sync():
                return scid_sync.sync_databases([db], cache_dir=folder, sync_state_path=os.path.join(folder, "state.json"))
            def export(_, target, **kwargs):
                shutil.copyfile(Path(__file__).parent / "e2e/fixtures/Endgames.pgn", target)
            with patch.object(scid_sync, "export_scid_to_pgn", side_effect=export):
                sync()
                db["fingerprint"] = "2"
                with patch.object(scid_sync, "export_scid_to_pgn", side_effect=OSError()):
                    self.assertTrue(sync()["db_stats"]["sample"]["stale"])
                self.assertEqual(sync()["exported_dbs"], ["sample"])

    def test_interrupt_and_analysis_update(self):
        with tempfile.TemporaryDirectory() as folder:
            f = lichess.Fetcher(os.path.join(folder, "games.json"))
            def broken():
                yield {"createdAt": 123, "status": "mate"}
                raise OSError()
            with patch.object(lichess, "game_from_api", return_value={"id": "g", "t": 123}):
                with self.assertRaises(OSError):
                    f._consume(broken(), "me", True)
            self.assertIsNone(f.cache.data["fetched_until"])
            f.cache.add([{"id": "g", "t": 123}])
            f.cache.add([{"id": "g", "t": 123, "analyzed": True}])
            self.assertEqual(len(f.cache.data["games"]), 1)
            self.assertTrue(f.cache.data["games"][0]["analyzed"])
