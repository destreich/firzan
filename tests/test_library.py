"""The library: books as PGN files, taken over from SCID once, with earlier versions kept."""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))

import games as games_mod  # noqa: E402
import library  # noqa: E402
import scid_sync  # noqa: E402
import server  # noqa: E402

BOOK = '[Event "Ch 1"]\n[SetUp "1"]\n[FEN "8/8/8/8/8/4k3/4P3/3QK3 w - - 0 1"]\n\n1. Qd3+ Kf4 2. Qf3+ *\n'
MORE = '[Event "Ch 2"]\n[SetUp "1"]\n[FEN "8/8/8/8/4k3/8/4P3/3QK3 w - - 0 1"]\n\n1. Qd3+ Kf4 *\n'
LINES = '[Event "Ruy"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 *\n'
LONGER = '[Event "Ruy"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 *\n'
MINE = "".join(
    f'[Event "Club"]\n[Site "{site}"]\n[Date "2020.01.0{i}"]\n[White "{w}"]\n[Black "{b}"]\n[Result "{r}"]\n\n{m} {r}\n\n'
    for i, (site, w, b, r, m) in enumerate((
        ("Town", "Me, Just", "Ann", "1-0", "1. e4 e5 2. Nf3"),
        ("Town", "Bob", "Just Me", "1-0", "1. d4 d5"),
        ("https://lichess.org/abcdefgh", "Just Me", "Cy", "1/2-1/2", "1. c4 e5"),
    ), 1))


class LibraryFiles(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = os.path.join(tmp.name, "library")
        self.lib = library.Library(self.root)

    def read(self, kind, name):
        with open(self.lib.path(kind, name), encoding="utf-8") as f:
            return f.read()

    def test_file_names(self):
        name = library.file_name_for
        self.assertEqual(name("Dvoretsky: Endgame Manual", []), "Dvoretsky_Endgame_Manual")
        self.assertEqual(name("My book", ["my_BOOK"]), "My_book_2")
        self.assertEqual(name("../..\\evil", []), "evil")
        self.assertEqual(name("con", []), "con_book")
        self.assertEqual(name("???", []), "Book")

    def test_add_append_and_go_back(self):
        name = self.lib.add("exercise", "Tactics", BOOK)
        self.assertEqual(self.lib.versions("exercise", name), [])
        self.lib.append("exercise", name, MORE)
        self.assertEqual(self.read("exercise", name).count("[Event "), 2)
        first, = self.lib.versions("exercise", name)
        self.assertEqual(first["games"], 1)
        self.lib.append("exercise", name, MORE)   # the same day: the first version is the one kept
        self.assertEqual([v["games"] for v in self.lib.versions("exercise", name)], [1])

        self.lib.restore("exercise", name, first["id"])
        self.assertEqual(self.read("exercise", name).count("[Event "), 1)
        # What it replaced is there too, and everything is found again after a restart
        self.assertEqual([v["games"] for v in library.Library(self.root).versions("exercise", name)], [3, 1])
        with self.assertRaises(ValueError):
            self.lib.restore("exercise", name, "../../library")

    def test_delete_and_bring_back(self):
        name = self.lib.add("game", "Classics", MINE)
        self.lib.delete("game", name, "Classics")
        self.assertFalse(os.path.exists(self.lib.path("game", name)))
        self.assertEqual([b["title"] for b in self.lib.deleted_books()], ["Classics"])
        self.assertEqual(self.lib.add("game", "Classics", MINE), "Classics_2")  # never on top of it
        self.lib.undelete("game", name)
        self.assertEqual(self.read("game", name), MINE)
        self.assertEqual(self.lib.deleted_books(), [])

    def test_a_damaged_list_is_made_again_from_the_files(self):
        name = self.lib.add("exercise", "Tactics", BOOK)
        with open(self.lib.index_path, "w", encoding="utf-8") as f:
            f.write("{oops")
        with mock.patch("common.log_event"):
            again = library.Library(self.root)
        self.assertEqual(list(again.books), [f"exercise/{name}"])

    def test_what_is_refused(self):
        for kind, text, why in (
            ("exercise", "", "no games"), ("game", '[Event "x"]\n\n*\n', "no moves"),
            ("exercise", "x" * (library.MAX_BOOK_CHARS + 1), "too big"),
        ):
            with self.assertRaisesRegex(ValueError, why):
                library.check(kind, text)
        library.check("repertoire", LINES)


class LibraryInTheApp(unittest.TestCase):
    """SCID's exports are faked: `self.scid` holds the PGN each database exports."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        self.scid = {"yusupov_boost": BOOK, "White_Rep": LINES, "Classics": MINE, "otb": MINE}
        for folder, name in (("exercises", "yusupov_boost"), ("repertoire", "White_Rep"),
                             ("collections", "Classics"), ("games", "otb")):
            os.makedirs(os.path.join(self.dir, folder))
            self.touch(folder, name)
        self.exports = []
        patcher = mock.patch.object(scid_sync, "export_scid_to_pgn", self.export)
        patcher.start()
        self.addCleanup(patcher.stop)
        with open(os.path.join(self.dir, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({"exercises_dir": self.path("exercises"), "repertoire_dir": self.path("repertoire"),
                       "games_dir": self.path("collections")}, f)
        self.app = self.start()

    def path(self, *parts):
        return os.path.join(self.dir, *parts)

    def touch(self, folder, name, text="1"):
        with open(self.path(folder, f"{name}.si5"), "w", encoding="utf-8") as f:
            f.write(text)

    def export(self, si5, target, scid_dir=None):
        name = os.path.splitext(os.path.basename(si5))[0]
        self.exports.append(name)
        with open(target, "w", encoding="utf-8") as f:
            f.write(self.scid[name])
        return target

    def start(self):
        return server.AppState(settings_path=self.path("settings.json"), progress_path=self.path("progress.json"),
                               sync_state_path=self.path("sync_state.json"), cache_dir=self.path("pgn_cache"))

    def act(self, action, kind, name="", **more):
        return self.app.library_action({"action": action, "kind": kind, "name": name, **more})

    def test_old_copies_are_taken_over_with_ids_and_progress(self):
        # What the version before the library left: its copy of the book, and the sync state
        os.makedirs(self.path("pgn_cache"))
        with open(self.path("pgn_cache", "yusupov_boost.pgn"), "w", encoding="utf-8") as f:
            f.write(BOOK)
        db, = scid_sync.discover_databases(self.path("exercises"))
        state = scid_sync.SyncState(self.path("sync_state.json"))
        state.update("yusupov_boost", db["fingerprint"], "x", ["yusupov_boost:1"], 1)
        state.save()
        self.app = self.start()
        self.app.run_sync()
        self.assertNotIn("yusupov_boost", self.exports)  # it hasn't changed, so it isn't exported again
        self.assertTrue(self.app.exercises[0].id.startswith("yusupov_boost:"))
        self.assertEqual(self.app.exercises[0].db_label, "Yusupov: Boost Your Chess")
        self.assertTrue(os.path.isfile(self.path("library", "Exercise books", "yusupov_boost.pgn")))
        self.assertTrue(os.path.isfile(self.path("pgn_cache", "yusupov_boost.pgn")))

    def test_books_follow_scid_until_told_otherwise(self):
        self.app.run_sync()
        self.scid["yusupov_boost"] = BOOK + "\n" + MORE
        self.touch("exercises", "yusupov_boost", "22")
        self.app.run_sync()
        self.assertEqual(len(self.app.exercises), 2)
        version, = self.app.library.versions("exercise", "yusupov_boost")

        # Going back to an earlier version is a change of yours: SCID doesn't undo it
        st = self.act("restore", "exercise", "yusupov_boost", version=version["id"])
        self.assertEqual(len(st["exercises"]), 1)
        self.assertFalse(st["databases"][0]["follow"])
        self.touch("exercises", "yusupov_boost", "333")
        self.app.run_sync(force=True)
        self.assertEqual(len(self.app.exercises), 1)
        self.act("follow", "exercise", "yusupov_boost", on=True)
        self.assertEqual(len(self.app.exercises), 2)

    def test_a_book_stays_without_its_scid_file(self):
        self.app.run_sync()
        ids = [e.id for e in self.app.exercises]
        os.remove(self.path("exercises", "yusupov_boost.si5"))
        self.app = self.start()
        self.app.run_sync()
        self.assertEqual([e.id for e in self.app.exercises], ids)
        self.assertEqual(self.app.sync_errors, [])

    def test_deleting_keeps_the_history_and_sync_does_not_bring_it_back(self):
        self.app.run_sync()
        card = self.app.exercises[0].id
        self.app.record_result(card, solved=True)
        st = self.act("delete", "exercise", "yusupov_boost")
        self.assertEqual(st["exercises"], [])
        self.app.run_sync(force=True)
        self.assertEqual(self.app.exercises, [])
        st = self.act("undelete", "exercise", "yusupov_boost")
        self.assertEqual([(e["id"], e["attempts"]) for e in st["exercises"]], [(card, 1)])

    def test_switched_off_books_are_copied_but_not_drilled(self):
        self.app.run_sync()
        line = self.app.openings[0].id
        for payload in ({"action": "toggle", "kind": "repertoire", "name": "White_Rep"},
                        {"action": "toggle", "kind": "exercise", "name": "yusupov_boost"}):
            st = self.app.update_databases(payload)
        self.assertEqual((st["openings"], st["exercises"]), ([], []))
        self.assertEqual((st["repertoires"][0]["off"], st["repertoires"][0]["line_count"]), (True, 1))
        self.assertEqual((st["databases"][0]["selected"], st["databases"][0]["exercise_count"]), (False, 1))

        # A change in SCID still arrives, and its lines keep their progress when it's switched on
        self.scid["yusupov_boost"] = BOOK + "\n" + MORE
        self.touch("exercises", "yusupov_boost", "22")
        self.app.run_sync()
        self.assertEqual((self.app.exercises, self.app.db_stats["yusupov_boost"]["exercise_count"]), ([], 2))
        st = self.app.update_databases({"action": "toggle", "kind": "repertoire", "name": "White_Rep"})
        self.assertEqual([ln["id"] for ln in st["openings"]], [line])

    def test_a_line_keeps_its_progress_when_its_book_goes_back_a_version(self):
        self.app.run_sync()
        self.scid["White_Rep"] = LONGER
        self.touch("repertoire", "White_Rep", "22")
        self.app.run_sync()
        self.app.record_opening_result(self.app.openings[0].id, solved=True)
        version, = self.app.library.versions("repertoire", "White_Rep")
        st = self.act("restore", "repertoire", "White_Rep", version=version["id"])
        self.assertEqual([ln["attempts"] for ln in st["openings"]], [1])

    def test_adding_a_book(self):
        self.app.run_sync()
        st = self.act("add", "repertoire", title="Caro: my way", side="Black", text="\ufeff" + LINES)
        added = next(r for r in st["repertoires"] if r["display_name"] == "Caro: my way")
        self.assertEqual({ln["side"] for ln in st["openings"] if ln["db_name"] == added["name"]}, {"Black"})
        self.assertFalse(added["follow"])
        st = self.act("add", "exercise", title="Mine", text=BOOK)
        self.assertTrue(next(d for d in st["databases"] if d["name"] == "Mine")["selected"])
        self.assertEqual(len(st["exercises"]), 2)
        for more, why in (({"title": "mine"}, "already"), ({"title": " "}, "name"),
                          ({"title": "x", "text": "nothing"}, "no moves")):
            with self.assertRaisesRegex(ValueError, why):
                self.act("add", "exercise", **{"text": BOOK, **more})
        with self.assertRaisesRegex(ValueError, "side"):
            self.act("add", "repertoire", title="x", text=LINES)
        # Without a file, an empty book to fill in the editor
        st = self.act("add", "exercise", title="From scratch", text="")
        self.assertEqual(next(d["game_count"] for d in st["databases"] if d["name"] == "From_scratch"), 0)
        with self.assertRaises(ValueError):
            self.act("delete", "exercise", "../settings")

    def test_a_scid_database_with_the_name_of_your_own_book(self):
        self.app.run_sync()
        self.act("add", "exercise", title="New one", text=BOOK)
        self.scid["New_one"] = MORE
        self.touch("exercises", "New_one")
        self.app.run_sync()
        self.app.run_sync()
        self.assertEqual(sorted(d["display_name"] for d in self.app.discovered_dbs),
                         ["New one", "New one (SCID)", "Yusupov: Boost Your Chess"])
        self.assertEqual(len(self.app.exercises), 3)

    def test_your_own_games(self):
        self.app.run_sync()
        st = self.app.get_state_payload()
        self.assertEqual([(c["name"], c["game_count"]) for c in st["my_games"]], [("otb", 3)])
        self.assertEqual([c["name"] for c in st["game_collections"]], ["Classics"])
        self.assertEqual({(g["db_name"], g["mine"]) for g in st["games"]}, {("Classics", False), ("otb", True)})
        games = self.app._explorer_indexes()[1]
        self.assertEqual(sorted(info[1:] for info in games.info), [("b", "l"), ("w", "d"), ("w", "w")])
        # One that was fetched from Lichess counts there, not twice
        mine = [g for g in self.app.games if g.mine]
        self.assertEqual(len(games_mod.played_records(mine, known=[{"id": "abcdefgh", "m": "x"}])), 2)
        self.assertEqual(len(games_mod.played_records(mine, known=[{"id": "other", "m": "d2d4 d7d5"}])), 2)

    def test_editing_a_game_keeps_its_history_and_its_missed_moves(self):
        self.scid["White_Rep"] = '[Event "d4"]\n\n1. d4 d5 *\n'  # a move in the repertoire needs no card
        self.app.run_sync()
        g = next(g for g in self.app.games if not g.mine and g.mainline_plies == 3)
        misses = [{"ply": 1, "result": "first"}, {"ply": 3, "result": "missed"}]
        self.app.record_game_attempt(g.id, "White", 0, misses)
        card, = [e.id for e in self.app.exercises if e.game_id == g.id]
        view = self.app.game_view(g.id)

        def edit(op, base=None):
            nonlocal view
            view = self.app.edit_game(g.id, base or view["base"], op)
            return view

        first = view["text"]
        res = edit({"type": "note", "path": [0], "text": "King's pawn"})
        self.assertTrue(res["left_scid"])
        self.assertEqual((res["game"]["id"], res["game"]["comment_count"], res["game"]["attempts"]), (g.id, 1, 1))
        self.assertFalse(edit({"type": "note", "path": [0], "text": ""})["left_scid"])
        self.assertTrue(self.app.get_game_detail(g.id)["last_attempt"])

        # Another third move: the card about the old one waits, and so does the review of that attempt
        edit({"type": "play", "path": [0, 0], "moves": ["f1c4"]})
        self.assertIn(card, self.app.exercises_by_id)
        self.assertTrue(edit({"type": "up", "path": [0, 0, 1]})["cards"])
        self.assertNotIn(card, self.app.exercises_by_id)
        self.assertIsNone(self.app.get_game_detail(g.id)["last_attempt"])

        # A sync and a restart later it's the same game, and nothing came back from SCID
        self.touch("collections", "Classics", "22")
        self.app = self.start()
        self.app.run_sync(force=True)
        self.assertEqual(self.app.games_by_id[g.id].root.mainline_child.mainline_child.mainline_child.san, "Bc4")
        self.assertEqual(self.app.guess_history.summary(g.id)["attempts"], 1)
        edit({"type": "text", "text": first, "path": []}, base=self.app.game_view(g.id)["base"])
        self.assertIn(card, self.app.exercises_by_id)
        self.assertEqual(len(self.app.library.versions("game", "Classics")), 1)
        self.assertEqual(self.app.edit_game(g.id, "old", {"type": "delete", "path": [0]}), {"moved": True})

    def test_a_games_details(self):
        self.app.run_sync()
        g = next(g for g in self.app.games if g.mine and g.my_side == "Black")
        row = next(r for r in self.app.get_state_payload()["games"] if r["id"] == g.id)
        self.assertEqual((row["side"], row["eco"], row["opening"], row["tags"]), ("Black", "D00", "Queen's Pawn Game", {}))
        view = self.app.game_view(g.id)
        tags = [t for t in view["tags"] if t[0] not in ("White", "Black")]
        res = self.app.edit_game(g.id, view["base"], {"type": "tags", "tags": [
            *tags, ["White", "Just Me"], ["Black", "Bob"], ["WhiteElo", "1500"], ["Opening", "My own name"]]})
        row = res["game"]
        self.assertEqual((row["id"], row["side"], row["opening"], row["tags"]),
                         (g.id, "White", "My own name", {"WhiteElo": "1500"}))
        self.assertNotIn("TrainerId", dict(res["tags"]))
        with self.assertRaisesRegex(ValueError, "isn't a date"):
            self.app.edit_game(g.id, res["base"], {"type": "tags", "tags": [["Date", "x"]]})

    def test_my_games_open_from_my_side(self):
        self.app.run_sync()
        sides = [self.app.game_view(g.id)["side"] for g in self.app.games if g.mine]
        self.assertEqual(sides, ["White", "Black", "White"])


if __name__ == "__main__":
    unittest.main()
