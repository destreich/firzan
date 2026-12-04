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


class TestDiscoveryNames(unittest.TestCase):
    """Databases that share a filename must still get unique names (cache/state/ID keys)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir_a = os.path.join(self.tmp.name, "exercises")
        self.dir_b = os.path.join(self.tmp.name, "other")
        os.makedirs(self.dir_a)
        os.makedirs(self.dir_b)
        for p in (
            os.path.join(self.dir_a, "book.si5"),
            os.path.join(self.dir_a, "solo.si5"),
            os.path.join(self.dir_b, "Book.si5"),
        ):
            open(p, "wb").close()

    def tearDown(self):
        self.tmp.cleanup()

    def test_duplicate_stems_get_unique_stable_names(self):
        extra = os.path.join(self.dir_b, "Book.si5")
        dbs = scid_sync.discover_databases(self.dir_a, extra_dbs=[extra])
        names = [d["name"] for d in dbs]
        self.assertEqual(len(names), 3)
        self.assertEqual(len({n.casefold() for n in names}), 3)
        # The first (exercises folder) database keeps its plain name so existing progress survives
        self.assertIn("book", names)
        self.assertIn("solo", names)
        dup = next(d for d in dbs if os.path.normcase(d["si5_path"]) == os.path.normcase(extra))
        self.assertTrue(dup["name"].startswith("Book~"))
        self.assertEqual(dup["display_name"], "Book (other)")
        # Stable across rescans
        again = scid_sync.discover_databases(self.dir_a, extra_dbs=[extra])
        self.assertEqual([d["name"] for d in again], names)

    def test_same_file_listed_twice_is_not_duplicated(self):
        extra = os.path.join(self.dir_a, "book.si5")
        dbs = scid_sync.discover_databases(self.dir_a, extra_dbs=[extra])
        self.assertEqual(sorted(d["name"] for d in dbs), ["book", "solo"])

    def test_find_scid_exe_rejects_arbitrary_programs(self):
        rogue = os.path.join(self.tmp.name, "notepad.exe")
        open(rogue, "wb").close()
        self.assertIsNone(common.find_scid_exe(rogue))
        real_name = os.path.join(self.tmp.name, "bin", "scid.exe")
        os.makedirs(os.path.dirname(real_name))
        open(real_name, "wb").close()
        self.assertEqual(common.find_scid_exe(real_name), real_name)
        self.assertEqual(common.find_scid_exe(self.tmp.name), real_name)


class TestExportTimeout(unittest.TestCase):
    def test_timeout_scales_with_size_and_is_capped(self):
        with tempfile.TemporaryDirectory() as tmp:
            small = os.path.join(tmp, "small.sg5")
            with open(small, "wb") as f:
                f.write(b"x" * 1024)
            big = os.path.join(tmp, "big.sg5")
            with open(big, "wb") as f:
                f.truncate(40 * 1024 * 1024)  # 40 MB sparse file
            self.assertEqual(scid_sync.export_timeout_for([small]), scid_sync.EXPORT_TIMEOUT_BASE_S)
            self.assertEqual(
                scid_sync.export_timeout_for([big]),
                scid_sync.EXPORT_TIMEOUT_BASE_S + 40 * scid_sync.EXPORT_TIMEOUT_PER_MB_S,
            )
            self.assertEqual(scid_sync.export_timeout_for([os.path.join(tmp, "missing")]),
                             scid_sync.EXPORT_TIMEOUT_BASE_S)
            huge = [big] * 1000
            self.assertEqual(scid_sync.export_timeout_for(huge), scid_sync.EXPORT_TIMEOUT_MAX_S)

    def test_default_paths_are_not_tied_to_one_user(self):
        home = os.path.expanduser("~")
        self.assertTrue(common.DEFAULT_EXERCISES_DIR.startswith(home))
        self.assertTrue(common.DEFAULT_REPERTOIRE_DIR.startswith(home))


if __name__ == "__main__":
    unittest.main()
