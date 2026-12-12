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

    def test_commit_retry_stale_edit_and_rollback(self):
        import server
        import exercises
        with tempfile.TemporaryDirectory() as folder:
            def start():
                a = server.AppState(settings_path=folder+"/settings.json", progress_path=folder+"/progress.json",
                                    sync_state_path=folder+"/state.json", cache_dir=folder+"/cache")
                a.exercises = exercises.load_pgn_file(str(Path(__file__).parent / "e2e/fixtures/Endgames.pgn"))[0]
                a.exercises_by_id = {x.id:x for x in a.exercises}
                return a
            app = start()
            key = app.exercises[0].id
            req = dict(request_id="request", exercise_id=key, attempt_id="a", version="")
            with patch.object(app.ledger, "persist", side_effect=OSError()):
                with self.assertRaises(OSError):
                    app.record_result(key, True, request=req)
            self.assertFalse(app.ledger.events)
            self.assertFalse(app.progress.attempts(key))
            app.record_result(key, True, request=req)
            app = start()
            app.record_result(key, True, request=req)
            self.assertEqual(app.progress.attempts(key), 1)
            self.assertEqual(len(app.ledger.events), 1)
            with self.assertRaises(ValueError):
                app.record_result(key, True, request={**req, "request_id":"stale"})
            app.record_result(key, False)
            with self.assertRaises(ValueError):
                app.undo_last_record(key, request=dict(exercise_id=key, edit_attempt="a"))
