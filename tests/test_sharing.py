"""Two computers that share their data through a folder."""
import glob
import json
import os
import sys
import tempfile
import time
import unittest
import zipfile
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))

import sample_books  # noqa: E402
import server  # noqa: E402
import sharing  # noqa: E402

BOOK = '[Event "Ch 1"]\n[SetUp "1"]\n[FEN "8/8/8/8/8/4k3/4P3/3QK3 w - - 0 1"]\n\n1. Qd3+ Kf4 2. Qf3+ *\n'
MORE = '[Event "Ch 2"]\n[SetUp "1"]\n[FEN "8/8/8/8/4k3/8/4P3/3QK3 w - - 0 1"]\n\n1. Qd3+ Kf4 *\n'
OTHER = '[Event "Ch 3"]\n[SetUp "1"]\n[FEN "8/8/8/8/3k4/8/4P3/3QK3 w - - 0 1"]\n\n1. Qd3+ Ke5 *\n'
LINES = '[Event "Ruy"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 *\n'
LONGER = '[Event "Ruy"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 *\n'


class Counts(unittest.TestCase):
    def test_newest(self):
        self.assertEqual(sharing.newest({}, {}), "same")
        self.assertEqual(sharing.newest({"a": 1}, {"a": 1}), "same")
        self.assertEqual(sharing.newest({"a": 2}, {"a": 1}), "mine")
        self.assertEqual(sharing.newest({"a": 1}, {"a": 1, "b": 1}), "theirs")
        self.assertEqual(sharing.newest({"a": 2}, {"a": 1, "b": 1}), "both")

    def test_combining_is_the_same_on_both_sides(self):
        a = {"events": [{"ts": 1, "id": "x", "r": 1}, {"ts": 5, "id": "y"}], "extra": {},
             "exercises": {"x": {"seen": 5, "n": "a"}, "only a": {"seen": 1}}, "openings": {"old": {"first": 1, "seen": 9}},
             "games": {"g": [{"ts": 1}]}, "missed": {"m": {"added": 1}}, "dismissed": ["p"]}
        b = {"events": [{"ts": 1, "id": "x", "r": 2}, {"ts": 3, "id": "z"}], "extra": {},
             "exercises": {"x": {"seen": 7, "n": "b"}}, "openings": {"new": {"first": 1, "seen": 4}},
             "games": {"g": [{"ts": 2}]}, "missed": {"m": {"added": 2}}, "dismissed": ["q"]}
        one, two = (sharing.combine_training(x, y, [(2, {"old": "new"})]) for x, y in ((a, b), (b, a)))
        self.assertEqual(one, two)
        self.assertEqual([e["id"] for e in one["events"]], ["x", "z", "y"])
        self.assertEqual(one["exercises"], {"x": {"seen": 7, "n": "b"}, "only a": {"seen": 1}})
        self.assertEqual(one["openings"], {"new": {"first": 1, "seen": 9}})   # the line has a new id since
        self.assertEqual((one["games"], one["dismissed"]), ({"g": [{"ts": 1}, {"ts": 2}]}, ["p", "q"]))


class TwoComputers(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name
        self.folder = os.path.join(tmp.name, "OneDrive", "SCID Drills")
        os.mkdir(os.path.dirname(self.folder))
        self.addCleanup(mock.patch.stopall)
        for name in ("start_lichess_fetch", "start_blunder_checks"):
            mock.patch.object(server.AppState, name, lambda self: None).start()

    def app(self, name, share=True):
        """The app on the computer called `name`, started (again)."""
        data = os.path.join(self.tmp, name)
        os.makedirs(data, exist_ok=True)
        with mock.patch.object(sharing.platform, "node", lambda: name):
            app = server.AppState(
                settings_path=os.path.join(data, "settings.json"), progress_path=os.path.join(data, "drill_progress.json"),
                sync_state_path=os.path.join(data, "sync_state.json"))
        app.load_books()
        app.sharing._keep_looking = lambda: None   # the tests say when it looks
        if share:
            app.sharing.set_folder(self.folder)
        return app

    def home(self, **kw):
        sample_books.put(os.path.join(self.tmp, "HOME"), "exercise", "tactics", BOOK + "\n" + MORE)
        sample_books.put(os.path.join(self.tmp, "HOME"), "repertoire", "white", LINES)
        return self.app("HOME", **kw)

    def drill(self, app, n=0, solved=True):
        ex = app.exercises[n]
        self.assertIsNotNone(app.record_result(ex.id, solved=solved))
        return ex.id

    def look(self, *apps):
        for app in apps:
            app.sharing.round(now=True)
            self.assertEqual(app.sharing.error, "")

    def same(self, a, b):
        self.assertEqual(a.sharing._hashes(), b.sharing._hashes())
        self.assertEqual({e.id for e in a.exercises}, {e.id for e in b.exercises})
        self.assertEqual(a.progress.data, b.progress.data)

    def files(self):
        return sorted(os.path.basename(p) for p in glob.glob(os.path.join(self.folder, "*")))

    def test_a_new_computer_gets_everything_and_back(self):
        home = self.home(share=False)
        self.drill(home)
        home.update_settings({"new_per_day": 7, "engine_threads": 1, "training": {"hour": 2}})
        home.rename_database("exercise", "tactics", "My tactics")
        home.sharing.set_folder(self.folder)
        away = self.app("AWAY")
        self.assertEqual(away.sharing.taken["name"], "HOME")
        self.same(home, away)
        self.assertEqual((away.cfg["new_per_day"], away.cfg["training"]["hour"]), (7, 2))
        self.assertEqual(away.discovered_dbs[0]["display_name"], "My tactics")
        self.assertEqual(away.progress.day_hour, 2)
        # It was all loaded, not made there: nothing for the first computer to fetch
        self.look(home, away, home)
        self.assertIsNone(home.sharing.taken)
        # Travelling: drills, a book and a setting. The app at home was left running all the time.
        first = self.drill(away, 1, solved=False)
        away.library_action({"action": "add", "kind": "exercise", "title": "Endings", "text": OTHER})
        away.update_settings({"new_per_day": 9})
        self.look(away, home)
        self.same(home, away)
        self.assertEqual(home.cfg["new_per_day"], 9)
        self.assertIn(first, home.progress.data)
        self.assertEqual(len(home.ledger.events), 2)
        self.assertEqual(len(home.discovered_dbs), 2)
        self.assertEqual(len(self.files()), 2)
        # ... and it is there after a restart as well
        again = self.app("HOME", share=False)
        self.assertEqual(again.progress.data, away.progress.data)
        self.assertEqual(again.sharing.folder, self.folder)

    def test_nothing_is_written_when_nothing_changed(self):
        home = self.home()
        away = self.app("AWAY")
        self.look(home, away)
        before = {p: os.stat(p).st_mtime_ns for p in glob.glob(os.path.join(self.folder, "*"))}
        for _ in range(3):
            self.look(home, away)
        self.assertEqual(before, {p: os.stat(p).st_mtime_ns for p in glob.glob(os.path.join(self.folder, "*"))})

    def test_a_change_waits_until_it_is_quiet(self):
        home = self.home()
        own = home.sharing._own_file()
        saved = os.stat(own).st_mtime_ns
        self.drill(home)
        home.sharing.round()
        self.assertEqual(os.stat(own).st_mtime_ns, saved)
        self.assertTrue(home.sharing.status()["waiting"])
        home.sharing._last_change -= sharing.SAVE_AFTER_QUIET_S
        home.sharing.round()
        self.assertNotEqual(os.stat(own).st_mtime_ns, saved)
        self.drill(home, 1)
        home.sharing.close()   # quitting doesn't wait
        self.assertFalse(home.sharing.status()["waiting"])
        self.assertEqual(json.loads(home.sharing.state["pushed"]), home.sharing.state["counts"])

    def test_reviews_on_both_are_combined(self):
        home = self.home()
        away = self.app("AWAY")
        a = self.drill(home, 0)
        b = self.drill(away, 1)
        self.look(home, away, home, away)
        self.same(home, away)
        self.assertEqual(set(home.progress.data), {a, b})
        self.assertEqual(len(home.ledger.events), 2)
        self.assertIsNone(home.sharing.conflict)

    def test_reviews_alone_do_not_read_the_books_again(self):
        home = self.home()
        away = self.app("AWAY")
        self.drill(home)
        self.look(home)
        with mock.patch.object(away, "load_books") as read:
            self.look(away)
        read.assert_not_called()
        self.same(home, away)

    def test_both_combine_at_once(self):
        home = self.home()
        away = self.app("AWAY")
        self.drill(home, 0)
        self.drill(away, 1)
        with mock.patch.object(sharing.Sharing, "_meet", lambda *a: False):
            self.look(home, away)   # both files are there before either computer has looked
        home.sharing._read_others()
        away.sharing._read_others()
        for app in (home, away):
            with mock.patch.object(app.sharing, "_read_others"):
                self.look(app)
        for _ in range(3):
            self.look(home, away)
        self.same(home, away)
        self.assertEqual(home.sharing.state["counts"], away.sharing.state["counts"])

    def test_a_line_edited_here_and_drilled_there(self):
        home = self.home()
        away = self.app("AWAY")
        home.record_opening_result(home.openings[0].id, solved=True)
        self.look(home, away)
        old = away.openings[0].id
        away.record_opening_result(old, solved=True)
        with open(home.library.path("repertoire", "white"), "w", encoding="utf-8") as f:
            f.write(LONGER)
        time.sleep(0.01)
        home.load_books()
        new = home.openings[0].id
        self.assertNotEqual(old, new)
        self.look(home, away, home, away)
        self.same(home, away)
        self.assertEqual(set(home.rep_progress.data), {new})
        self.assertEqual(home.rep_progress.data[new]["attempts"], 2)

    def books_changed_on_both(self):
        home = self.home()
        away = self.app("AWAY")
        home.library_action({"action": "append", "kind": "exercise", "name": "tactics", "text": OTHER})
        away.library_action({"action": "add", "kind": "exercise", "title": "Endings", "text": OTHER})
        self.drill(home, 0)
        self.drill(away, 2)   # another card: Endings comes first here
        self.look(home, away, home)
        return home, away

    def test_books_changed_on_both_are_never_replaced_unasked(self):
        home, away = self.books_changed_on_both()
        for app, other in ((home, away), (away, home)):
            conflict = app.sharing.status()["conflict"]
            self.assertEqual(conflict["name"], other.sharing.state["computer"])
            self.assertEqual({b["name"]: b["only"] for b in conflict["books"]},
                             {"tactics": "", "Endings": "mine" if app is away else "theirs"})
            self.assertEqual(len(app.progress.data), 1)   # reviews wait for the answer
        self.assertEqual((len(home.discovered_dbs), len(away.discovered_dbs)), (1, 2))
        with self.assertRaises(ValueError):
            home.sharing.choose("somebody", "mine")

    def test_keep_mine(self):
        home, away = self.books_changed_on_both()
        home.sharing.choose(away.sharing.state["id"], "mine")
        self.look(away, home, away)
        self.same(home, away)
        self.assertEqual([d["name"] for d in away.discovered_dbs], ["tactics"])
        self.assertEqual(len(away.progress.data), 2)
        self.assertEqual((home.sharing.conflict, away.sharing.conflict), (None, None))
        # The books that lost are in a copy
        kept = glob.glob(os.path.join(self.tmp, "AWAY", "backups", "before-sharing-*.zip"))
        self.assertTrue(any("library/Exercise books/Endings.pgn" in zipfile.ZipFile(p).namelist() for p in kept))

    def test_keep_theirs(self):
        home, away = self.books_changed_on_both()
        home.sharing.choose(away.sharing.state["id"], "theirs")
        self.look(away, home, away)
        self.same(home, away)
        self.assertEqual(len(home.discovered_dbs), 2)
        self.assertEqual(len(home.progress.data), 2)
        self.assertEqual((home.sharing.conflict, away.sharing.conflict), (None, None))

    def test_a_computer_with_its_own_books_is_asked(self):
        self.home()
        sample_books.put(os.path.join(self.tmp, "AWAY"), "exercise", "mine", OTHER)
        away = self.app("AWAY")
        self.assertEqual({b["name"] for b in away.sharing.conflict["books"]}, {"tactics", "white", "mine"})
        self.assertEqual([d["name"] for d in away.discovered_dbs], ["mine"])

    def test_a_file_that_is_still_arriving(self):
        home = self.home()
        self.drill(home)
        self.look(home)
        path = home.sharing._own_file()
        with open(path, "rb") as f:
            whole = f.read()
        with open(path, "wb") as f:
            f.write(whole[:len(whole) // 2])
        away = self.app("AWAY")
        self.assertIn("can't be read yet", away.sharing.note)
        self.assertEqual((away.sharing.error, away.exercises), ("", []))
        with open(path, "wb") as f:
            f.write(whole)
        self.look(away)
        self.same(home, away)

    def test_a_copy_that_onedrive_kept(self):
        """OneDrive names a second version of a file after the computer."""
        home = self.home()
        with open(home.sharing._own_file(), "rb") as f:
            old = f.read()
        self.drill(home)
        self.look(home)
        with open(home.sharing._own_file()[:-4] + "-HOME.zip", "wb") as f:
            f.write(old)
        with zipfile.ZipFile(os.path.join(self.folder, "holiday.zip"), "w") as z:
            z.writestr("photo.txt", "not ours")
        away = self.app("AWAY")
        self.look(home, away)
        self.same(home, away)
        self.assertEqual(len(away.sharing.others), 1)
        self.assertEqual((len(home.progress.data), away.sharing.note), (1, ""))

    def test_the_folder_goes_away(self):
        home = self.home()
        os.rename(self.folder, self.folder + " moved")
        self.drill(home)
        home.sharing.round(now=True)
        self.assertIn("isn't there", home.sharing.error)
        self.assertEqual(len(home.progress.data), 1)
        os.rename(self.folder + " moved", self.folder)
        away = self.app("AWAY")
        self.look(home, away)
        self.same(home, away)

    def test_cut_short_while_loading(self):
        """The app is closed between two files: the next start does it again, and doesn't take the
        half for its own work."""
        home = self.home()
        away = self.app("AWAY")
        self.drill(home)
        home.library_action({"action": "append", "kind": "exercise", "name": "tactics", "text": OTHER})
        self.look(home)
        with mock.patch.object(away.ledger, "replace", side_effect=OSError("cut")):
            away.sharing.round(now=True)
        self.assertEqual((away.sharing.error, away.sharing.state["taking"]), ("cut", ["library", "training"]))
        away = self.app("AWAY", share=False)
        self.look(away, home)
        self.same(home, away)
        self.assertEqual((away.sharing.state["taking"], away.sharing.conflict), ([], None))
        self.assertIsNone(home.sharing.taken)

    def test_an_older_copy_of_the_data_put_back(self):
        home = self.home()
        with open(home.sharing.path, encoding="utf-8") as f:
            old = f.read()
        self.drill(home)
        self.look(home)
        saved = home.ledger.documents()
        home.ledger.replace({**{k: {} for k in saved}, "events": [], "extra": saved["extra"]})
        with open(home.sharing.path, "w", encoding="utf-8") as f:
            f.write(old)
        with mock.patch.object(sharing.platform, "node", lambda: "HOME"):
            home.sharing.state = home.sharing._load()
        self.look(home)
        self.assertEqual(len(home.progress.data), 1)

    def test_a_newer_app(self):
        home = self.home()
        with mock.patch.object(sharing, "FORMAT", 99):
            home.sharing.state["pushed"] = ""
            self.look(home)
        away = self.app("AWAY")
        self.assertIn("newer version", away.sharing.note)
        self.assertEqual(away.exercises, [])

    def test_only_safe_names_are_unpacked(self):
        path = os.path.join(self.tmp, "x.zip")
        about = {"format": 1, "id": "x", "computer": "X", "saved": 1, "counts": {}, "hashes": {}, "changed": {}}
        for name in ("library/../../evil.pgn", "library/a:b.pgn", "/library/a.pgn", "library/evil.exe"):
            with zipfile.ZipFile(path, "w") as z:
                z.writestr("about.json", json.dumps(about))
                z.writestr(name, "x")
            with self.assertRaises(ValueError, msg=name):
                sharing.Other(path).files()

    def test_folders_that_cannot_be_used(self):
        home = self.home(share=False)
        for folder in ("somewhere", os.path.join(self.tmp, "no", "such"), os.path.join(sharing.common.PROJECT_DIR, "x")):
            with self.assertRaises(ValueError, msg=folder):
                home.sharing.set_folder(folder)
        self.assertEqual(home.sharing.folder, "")
        home.sharing.set_folder(self.folder)
        home.sharing.set_folder("")
        self.drill(home)
        home.sharing.round(now=True)
        self.assertEqual(home.sharing.status()["folder"], "")


if __name__ == "__main__":
    unittest.main()
