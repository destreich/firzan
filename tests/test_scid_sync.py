"""Tests for scid_sync.py: strictly read-only SCID5 export, fingerprint caching, and new-exercise detection."""
import hashlib
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import common
import scid_sync


def _file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


class TestScidSync(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cache_dir = os.path.join(self.tmp.name, "pgn_cache")
        self.state_path = os.path.join(self.tmp.name, "sync_state.json")

    def tearDown(self):
        self.tmp.cleanup()

    def test_real_scid_databases_readonly_and_incremental_sync(self):
        scid_exe = common.find_scid_exe(common.DEFAULT_SCID_DIR)
        ex_dir = common.DEFAULT_EXERCISES_DIR
        if not scid_exe or not os.path.isdir(ex_dir):
            self.skipTest("SCID 5.2 or exercises directory not present on this machine")

        dbs = scid_sync.discover_databases(ex_dir)
        self.assertGreater(len(dbs), 0, "Expected at least one .si5 database in exercises dir")

        # Snapshot original file hashes & mtimes across all .si5/.sg5/.sn5 files BEFORE sync
        before = {}
        for db in dbs:
            for fpath in db["files"]:
                st = os.stat(fpath)
                before[fpath] = (_file_sha256(fpath), st.st_size, st.st_mtime_ns)

        # First sync exports all selected databases
        res1 = scid_sync.sync_databases(
            dbs,
            scid_dir=common.DEFAULT_SCID_DIR,
            cache_dir=self.cache_dir,
            sync_state_path=self.state_path,
        )
        self.assertEqual(res1["errors"], [])
        self.assertEqual(len(res1["exported_dbs"]), len(dbs))
        self.assertGreater(len(res1["exercises"]), 100)
        # All IDs unique
        ids = [e.id for e in res1["exercises"]]
        self.assertEqual(len(ids), len(set(ids)))

        # Verify strictly READ-ONLY: every single source SCID file hash, size, and mtime is identical!
        for fpath, expected_sig in before.items():
            st = os.stat(fpath)
            after_sig = (_file_sha256(fpath), st.st_size, st.st_mtime_ns)
            self.assertEqual(after_sig, expected_sig, f"Source SCID file was touched: {fpath}")

        # Second sync with unchanged files skips re-exporting all databases
        res2 = scid_sync.sync_databases(
            dbs,
            scid_dir=common.DEFAULT_SCID_DIR,
            cache_dir=self.cache_dir,
            sync_state_path=self.state_path,
        )
        self.assertEqual(res2["errors"], [])
        self.assertEqual(res2["exported_dbs"], [])
        self.assertEqual(len(res2["exercises"]), len(res1["exercises"]))
        self.assertEqual(res2["new_exercise_ids"], [])

        # Simulate newly added exercises in a DB by dropping 2 IDs from saved sync state
        state = scid_sync.SyncState(self.state_path)
        first_db = dbs[0]["name"]
        saved_ids = list(state.dbs[first_db]["exercise_ids"])
        self.assertGreaterEqual(len(saved_ids), 2)
        removed = set(saved_ids[-2:])
        state.dbs[first_db]["exercise_ids"] = saved_ids[:-2]
        state.save()

        res3 = scid_sync.sync_databases(
            dbs,
            scid_dir=common.DEFAULT_SCID_DIR,
            cache_dir=self.cache_dir,
            sync_state_path=self.state_path,
        )
        self.assertEqual(set(res3["new_exercise_ids"]), removed)
        marked_new = {e.id for e in res3["exercises"] if e.is_new}
        self.assertEqual(marked_new, removed)


if __name__ == "__main__":
    unittest.main()
