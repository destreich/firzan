"""Two computers that share their data through a folder."""
import glob
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
import zipfile
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))

import lichess  # noqa: E402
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
        self._apps = {}
        self.folder = os.path.join(tmp.name, "OneDrive", "Firzan")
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
        self.addCleanup(app.evals.close)
        self._apps.setdefault(name, []).append(app)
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
        path = home.library.path("repertoire", "white")
        with open(path, "w", encoding="utf-8") as f:
            f.write(LONGER)
        later = time.time() + 5
        os.utime(path, (later, later))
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

    # ---- books or reviews that are gone from one computer
    def three_reviews(self):
        home = self.home()
        self.drill(home, 0)
        self.drill(home, 1)
        home.record_opening_result(home.openings[0].id, solved=True)
        away = self.app("AWAY")
        self.look(home, away, home)
        self.assertEqual(len(away.ledger.events), 3)
        return home, away

    def lose(self, name, *what):
        for app in self._apps.get(name, ()):
            app.evals.close()
        for n in what:
            path = os.path.join(self.tmp, name, n)
            if os.path.isdir(path):
                shutil.rmtree(path)
            elif os.path.exists(path):
                os.remove(path)

    def whole(self, *apps):
        for app in apps:
            self.assertEqual((len(app.exercises), len(app.openings), len(app.ledger.events)), (2, 1, 3))
        self.assertIsNone(apps[0].sharing.conflict)

    def test_lost_books_come_back(self):
        home, away = self.three_reviews()
        self.lose("HOME", "library")
        home = self.app("HOME", share=False)
        self.assertEqual(home.exercises, [])
        home.sharing.start()
        self.assertEqual(home.sharing.taken["restored"], ["library"])
        self.assertEqual(home.sharing.status()["restored"]["parts"], ["library"])
        self.look(home, away, home, away)
        self.whole(home, away)
        self.same(home, away)
        self.assertEqual(len(self.files()), 2)   # the zip under the old id is cleared away
        self.assertEqual([o["name"] for o in home.sharing.status()["others"]], ["AWAY"])

    def test_everything_lost_comes_back(self):
        home, away = self.three_reviews()
        self.lose("HOME", *(n for n in os.listdir(os.path.join(self.tmp, "HOME")) if n not in ("sharing.json", "backups")))
        home = self.app("HOME", share=False)
        self.assertEqual((home.exercises, home.ledger.events), ([], []))
        self.look(home, away, home, away)
        self.whole(home, away)
        self.same(home, away)

    def test_lost_with_no_other_computer(self):
        home = self.home()
        for n in (0, 1):
            self.drill(home, n)
        home.record_opening_result(home.openings[0].id, solved=True)
        self.look(home)
        self.lose("HOME", *(n for n in os.listdir(os.path.join(self.tmp, "HOME")) if n not in ("sharing.json", "backups")))
        home = self.app("HOME", share=False)
        self.look(home)
        self.whole(home)
        self.assertEqual(home.sharing.taken["name"], "")   # its own last copy
        self.look(home)
        self.assertEqual((len(self.files()), home.sharing.status()["others"]), (1, []))

    def test_one_book_file_is_gone(self):
        home, away = self.three_reviews()
        os.remove(home.library.path("repertoire", "white"))
        home = self.app("HOME", share=False)
        self.look(home, away, home)
        self.whole(home, away)
        # A file that no computer has any more: said once, not looked for for ever
        for app in (home, away):
            os.remove(app.library.path("repertoire", "white"))
        for path in glob.glob(os.path.join(self.folder, "*")):
            os.remove(path)
        self.look(home, away, home, away)
        ids = [app.sharing.state["id"] for app in (home, away)]
        self.look(home, away, home, away)
        self.assertEqual(ids, [app.sharing.state["id"] for app in (home, away)])

    def test_drills_done_after_a_loss_are_kept(self):
        home, away = self.three_reviews()
        saved = home.ledger.documents()
        os.rename(self.folder, self.folder + " away")
        home.ledger.replace({**{k: {} for k in saved}, "events": [], "extra": saved["extra"]})
        home.sharing.round(now=True)
        self.drill(home, 0)
        home.sharing.round(now=True)
        os.rename(self.folder + " away", self.folder)
        self.look(home, away, home)
        self.assertEqual(len(home.ledger.events), 4)
        self.same(home, away)

    def test_deleting_and_undoing_are_no_losses(self):
        home = self.home()
        self.drill(home)
        away = self.app("AWAY")
        for kind, name in (("exercise", "tactics"), ("repertoire", "white")):
            home.library_action({"action": "delete", "kind": kind, "name": name})
        saved = home.ledger.documents()
        home.ledger.replace({**{k: {} for k in saved}, "events": [], "extra": saved["extra"]})
        self.look(home, away, home)
        self.assertEqual((away.exercises, away.openings, away.ledger.events, home.exercises), ([], [], [], []))
        self.assertIsNone(home.sharing.status()["restored"])

    def test_an_older_app_that_passes_a_loss_on(self):
        home, away = self.three_reviews()
        self.lose("HOME", "library", os.path.basename(home.ledger.path))
        home = self.app("HOME", share=False)
        with mock.patch.object(sharing.Sharing, "_notice_losses", lambda *a: None):
            self.look(home)
            self.assertEqual(home.exercises, [])
        self.look(away)
        self.whole(away)
        self.look(home, away)
        self.whole(home, away)

    # ---- Lichess games and what Stockfish says of them
    def test_lichess_games_and_checks_are_shared_by_themselves(self):
        def game(gid, t, *plies):
            return {"id": gid, "t": t, "c": "w", "s": "rapid", "r": True, "res": "1-0", "m": "e2e4 e7e5", "opp": "x",
                    **({"analyzed": True, "blunders": [{"ply": p} for p in plies]} if plies else {})}

        home = self.home()
        home.lichess.cache.reset("me", ["rapid"], True)
        home.lichess.cache.data.update(fetched_from=1, fetched_until=20, games=[game("a", 10, 1), game("b", 20)])
        home.lichess.version += 1
        home.blunder_store.record_check("blunder:a:1", {"before": [], "after": []})
        self.look(home)
        away = self.app("AWAY")
        self.assertEqual(away.lichess.shared(), home.lichess.shared())   # nothing to fetch, nothing to check
        self.assertIsNotNone(away.blunder_store.check("blunder:a:1"))
        # Fetched again there, with more of Lichess's analysis, and checked: no review or book changed
        away.lichess.cache.add([game("a", 10, 1, 3), game("c", 30, 5)])
        away.lichess.cache.data["fetched_until"] = 30
        away.lichess.version += 1
        away.blunder_store.record_check("blunder:a:3", {"before": [], "after": []})
        with mock.patch.object(home, "load_books") as read:
            self.look(away, home)
        read.assert_not_called()
        self.assertEqual([(g["id"], len(g.get("blunders", ()))) for g in home.lichess.shared()["games"]], [("a", 2), ("b", 0), ("c", 1)])
        self.assertEqual(home.lichess.shared()["fetched_until"], 30)
        self.assertIsNotNone(home.blunder_store.check("blunder:a:3"))
        self.look(home, away)
        before = {p: os.stat(p).st_mtime_ns for p in glob.glob(os.path.join(self.folder, "*"))}
        self.look(home, away, home)
        self.assertEqual(before, {p: os.stat(p).st_mtime_ns for p in glob.glob(os.path.join(self.folder, "*"))})
        # Another account's games stay out
        away.lichess.merge({**home.lichess.shared(), "username": "you", "games": [game("z", 1)]})
        self.assertEqual(len(away.lichess.shared()["games"]), 3)
        self.assertEqual(away.lichess.shared()["version"], lichess.CACHE_VERSION)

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

    def test_training_hash_updates_even_when_file_stat_is_unchanged(self):
        home = self.home()
        h1 = home.sharing._training_hash()
        st = os.stat(home.ledger.path)
        # Replace dismissed set with same length -> dismissed_version changes even though stat & len match
        home.blunder_store.set_dismissed(["b1"])
        h2 = home.sharing._training_hash()
        home.blunder_store.set_dismissed(["b2"])
        h3 = home.sharing._training_hash()
        self.assertNotEqual(h1, h2)
        self.assertNotEqual(h2, h3)
        # Force identical stat result across a ledger.replace -> ledger.version still invalidates cache
        with mock.patch("os.stat", return_value=st):
            before = home.sharing._training_hash()
            docs = home.ledger.documents()
            docs["events"] = [*docs["events"], {"id": "e1", "ts": 1, "rating": 3}]
            home.ledger.replace(docs)
            after = home.sharing._training_hash()
            self.assertNotEqual(before, after)

    def test_pack_uses_thread_safe_blunder_snapshot(self):
        home = self.home()
        errors = []
        stop = threading.Event()

        def writer():
            i = 0
            while not stop.is_set():
                home.blunder_store.record_check(f"g{i}:1", {"before": [], "after": []})
                i += 1

        t = threading.Thread(target=writer, daemon=True)
        t.start()
        try:
            for _ in range(15):
                try:
                    home.sharing._pack()
                except Exception as exc:
                    errors.append(exc)
        finally:
            stop.set()
            t.join(5)
        self.assertEqual(errors, [])

    def test_put_library_ignores_path_traversal_entries(self):
        home = self.home()
        root = home.library.root
        escaped_posix = os.path.normpath(os.path.join(root, "..", "escaped_posix.pgn"))
        escaped_win = os.path.normpath(os.path.join(root, "..", "escaped_win.pgn"))
        with home.lock:
            home.sharing._put_library({
                "library/../escaped_posix.pgn": b"bad",
                "library/..\\escaped_win.pgn": b"bad",
                "library/D:/drive_abs.pgn": b"bad",
                "library/C:drive_rel.pgn": b"bad",
                "library/repertoire/safe.pgn:ads": b"bad",
                "library/repertoire/NUL.pgn": b"bad",
                "library/repertoire/con.pgn": b"bad",
                "library//empty_seg.pgn": b"bad",
                "library/./dot_seg.pgn": b"bad",
                "library/repertoire/safe.pgn": b'[Event "Safe"]\n\n1. e4 *\n',
            })
        self.assertFalse(os.path.exists(escaped_posix))
        self.assertFalse(os.path.exists(escaped_win))
        pgns = {
            os.path.relpath(os.path.join(dp, fn), root).replace("\\", "/")
            for dp, _, fns in os.walk(root)
            for fn in fns
            if fn.endswith(".pgn")
        }
        self.assertEqual(pgns, {"repertoire/safe.pgn"})

    def test_recent_ratings_cache_updates_and_isolates_callers(self):
        home = self.home()
        ex_id = home.exercises[0].id
        self.assertEqual(home.ledger.recent_ratings(ex_id), [])
        self.drill(home, 0, solved=True)
        got = home.ledger.recent_ratings(ex_id)
        self.assertEqual(got, [3])
        # Mutating the returned list or map must not corrupt cached entries
        got.append(1)
        m = home.ledger.recent_ratings_map()
        m[ex_id].append(2)
        self.assertEqual(home.ledger.recent_ratings(ex_id), [3])

        # Regrading (same event count!) must invalidate the cache
        home.regrade_last_record_easy(ex_id, easy=True)
        self.assertEqual(home.ledger.recent_ratings(ex_id), [4])

        # Recording another review and undoing it must invalidate the cache
        self.drill(home, 0, solved=False)
        self.assertEqual(home.ledger.recent_ratings(ex_id), [4, 1])
        home.undo_last_record(ex_id)
        self.assertEqual(home.ledger.recent_ratings(ex_id), [4])

        # Failed atomic operation after add_moves() must roll back moves and cache cleanly
        def boom(app):
            app.ledger.add_moves(9_999_999_997, {ex_id: "rolled-back"})
            raise RuntimeError("abort")

        with self.assertRaises(RuntimeError):
            home.ledger.execute(boom, (), {}, {})
        self.assertEqual(home.ledger.recent_ratings(ex_id), [4])
        self.assertEqual(home.ledger.recent_ratings("rolled-back"), [])

        # Adding a live migration via add_moves() must invalidate immediately
        home.ledger.add_moves(9_999_999_998, {ex_id: "live-moved"})
        self.assertEqual(home.ledger.recent_ratings("live-moved"), [4])
        self.assertEqual(home.ledger.recent_ratings(ex_id), [])

        # Loading repertoire line migrations must also invalidate the cache
        mig_path = os.path.join(self.tmp, "HOME", "migrations.jsonl")
        with open(mig_path, "w", encoding="utf-8") as f:
            f.write(f'{{"ts": 9999999999, "from": "{ex_id}", "to": "moved-id"}}\n')
        home.ledger.load_moves(mig_path)
        self.assertEqual(home.ledger.recent_ratings("moved-id"), [4])
        self.assertEqual(home.ledger.recent_ratings(ex_id), [])

        # ledger.replace() must invalidate cached ratings
        docs = home.ledger.documents()
        docs["events"] = [{"id": ex_id, "ts": 10_000_000_000, "rating": 2}]
        home.ledger.replace(docs)
        self.assertEqual(home.ledger.recent_ratings(ex_id), [2])
        self.assertEqual(home.ledger.recent_ratings("moved-id"), [])


if __name__ == "__main__":
    unittest.main()
