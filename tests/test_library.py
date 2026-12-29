"""The library: books as PGN files, with earlier versions kept."""
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))

import bookedit  # noqa: E402
import games as games_mod  # noqa: E402
import library  # noqa: E402
import lichess  # noqa: E402
import sample_books  # noqa: E402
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

    def test_a_file_put_there_by_hand_is_a_book_even_with_the_name_of_a_deleted_one(self):
        name = self.lib.add("game", "Classics", MINE)
        self.lib.delete("game", name, "Classics")
        with open(self.lib.path("game", name), "w", encoding="utf-8") as f:
            f.write(BOOK)
        self.lib.find_new()
        self.assertEqual([self.read("game", b["name"]) for b in self.lib.list("game")], [BOOK])
        self.lib.undelete("game", name)   # beside it, not over it
        self.assertEqual({b["name"]: self.read("game", b["name"]) for b in self.lib.list("game")},
                         {"Classics": MINE, "Classics_2": BOOK})
        self.assertEqual(self.lib.deleted_books(), [])

    def test_adding_games_leaves_the_rest_of_the_file_as_it_was(self):
        name = self.lib.add("exercise", "Tactics", BOOK)
        old = BOOK.replace("Ch 1", "Schl\xfcssel").encode("latin-1")   # not UTF-8
        with open(self.lib.path("exercise", name), "wb") as f:
            f.write(old)
        self.lib.append("exercise", name, MORE)
        with open(self.lib.path("exercise", name), "rb") as f:
            self.assertIn(old.rstrip(), f.read())

    def test_a_damaged_list_is_made_again_from_the_files(self):
        name = self.lib.add("exercise", "Tactics", BOOK)
        with open(self.lib.index_path, "w", encoding="utf-8") as f:
            f.write("{oops")
        again = library.Library(self.root)
        self.assertEqual(list(again.books), [f"exercise/{name}"])
        self.assertTrue(os.path.exists(os.path.join(os.path.dirname(self.root), "app.log")))   # not in data/

    def test_what_is_refused(self):
        for kind, text, why in (
            ("exercise", "", "no games"), ("game", '[Event "x"]\n\n*\n', "no moves"),
            ("exercise", "x" * (library.MAX_BOOK_CHARS + 1), "too big"),
        ):
            with self.assertRaisesRegex(ValueError, why):
                library.check(kind, text)
        library.check("repertoire", LINES)


class LibraryInTheApp(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        for kind, name, text in (("exercise", "yusupov_boost", BOOK), ("repertoire", "White_Rep", LINES),
                                 ("game", "Classics", MINE), ("mine", "otb", MINE)):
            sample_books.put(self.dir, kind, name, text)
        self.app = self.start()

    def path(self, *parts):
        return os.path.join(self.dir, *parts)

    def start(self):
        app = server.AppState(settings_path=self.path("settings.json"), progress_path=self.path("progress.json"),
                              sync_state_path=self.path("sync_state.json"))
        self.addCleanup(app.evals.close)
        return app

    def act(self, action, kind, name="", **more):
        return self.app.library_action({"action": action, "kind": kind, "name": name, **more})

    def test_going_back_to_an_earlier_version(self):
        self.app.load_books()
        self.app.library.append("exercise", "yusupov_boost", MORE)
        self.app.load_books()
        self.assertEqual([e.is_new for e in self.app.exercises], [False, True])
        version, = self.app.library.versions("exercise", "yusupov_boost")
        st = self.act("restore", "exercise", "yusupov_boost", version=version["id"])
        self.assertEqual(len(st["exercises"]), 1)

    def test_two_books_of_a_kind_never_have_the_same_name(self):
        self.app.load_books()
        for title in ("Mates", "Pins"):
            self.act("add", "exercise", title=title, text=BOOK)

        def titles():
            return sorted(d["display_name"] for d in self.app.get_state_payload()["databases"])
        before = titles()
        with self.assertRaisesRegex(ValueError, "already have one called Mates"):
            self.app.rename_database("exercise", "Pins", " mates ")
        self.assertEqual(titles(), before)
        self.app.rename_database("exercise", "Mates", "MATES")   # its own name, written another way

        # Nor by going back to its first name, or by bringing one back
        self.app.rename_database("exercise", "Mates", "Forks")
        self.app.rename_database("exercise", "Pins", "Mates")
        with self.assertRaisesRegex(ValueError, "already have one called Mates"):
            self.app.rename_database("exercise", "Mates", "")
        self.act("delete", "exercise", "Mates")
        self.app.rename_database("exercise", "Pins", "Forks")
        with self.assertRaisesRegex(ValueError, "called Forks"):
            self.act("undelete", "exercise", "Mates")
        self.app.rename_database("exercise", "Pins", "Pins")
        self.act("undelete", "exercise", "Mates")
        self.assertEqual(titles(), sorted([t for t in before if t != "Mates"] + ["Forks"]))

    def test_books_that_came_from_scid_are_now_like_any_other(self):
        self.app.load_books()
        index = self.app.library.index_path
        with open(index, encoding="utf-8") as f:
            data = json.load(f)
        books = data["books"].values() if isinstance(data["books"], dict) else data["books"]
        for book in books:
            book.update(origin="C:/SCID/x.si5", follow=True)
        with open(index, "w", encoding="utf-8") as f:
            json.dump(data, f)
        self.app = self.start()
        self.app.load_books()
        self.assertEqual((len(self.app.exercises), self.app.exercises[0].db_label), (1, "Yusupov: Boost Your Chess"))
        self.assertEqual({(b["origin"], "follow" in b) for b in self.app.library.books.values()}, {("C:/SCID/x.si5", False)})

    def test_deleting_keeps_the_history(self):
        self.app.load_books()
        card = self.app.exercises[0].id
        self.app.record_result(card, solved=True)
        st = self.act("delete", "exercise", "yusupov_boost")
        self.assertEqual(st["exercises"], [])
        self.app.load_books()
        self.assertEqual(self.app.exercises, [])
        st = self.act("undelete", "exercise", "yusupov_boost")
        self.assertEqual([(e["id"], e["attempts"]) for e in st["exercises"]], [(card, 1)])

    def test_switched_off_books_are_not_drilled(self):
        self.app.load_books()
        line = self.app.openings[0].id
        for payload in ({"action": "toggle", "kind": "repertoire", "name": "White_Rep"},
                        {"action": "toggle", "kind": "exercise", "name": "yusupov_boost"}):
            st = self.app.update_databases(payload)
        self.assertEqual((st["openings"], st["exercises"]), ([], []))
        self.assertEqual((st["repertoires"][0]["off"], st["repertoires"][0]["line_count"]), (True, 1))
        self.assertEqual((st["databases"][0]["selected"], st["databases"][0]["exercise_count"]), (False, 1))

        # A changed file is still noticed, and a book's lines keep their progress when it's switched on
        path = sample_books.put(self.dir, "exercise", "yusupov_boost", BOOK + "\n" + MORE)
        os.utime(path, (time.time() + 5, time.time() + 5))
        self.app.load_books()
        self.assertEqual((self.app.exercises, self.app.db_stats["yusupov_boost"]["exercise_count"]), ([], 2))
        st = self.app.update_databases({"action": "toggle", "kind": "repertoire", "name": "White_Rep"})
        self.assertEqual([ln["id"] for ln in st["openings"]], [line])
        st = self.app.update_databases({"action": "toggle", "kind": "exercise", "name": "yusupov_boost"})
        self.assertEqual(len(st["exercises"]), 2)

    def test_a_book_switched_while_the_books_are_being_read_is_switched(self):
        self.app.load_books()
        self.assertTrue(self.app.openings)
        reading, go_on = threading.Event(), threading.Event()
        real = server.books_mod.load

        def slow(*args):
            if not reading.is_set():
                reading.set()
                go_on.wait(10)
            return real(*args)
        with mock.patch.object(server.books_mod, "load", slow):
            first = threading.Thread(target=self.app.load_books)
            first.start()
            reading.wait(10)
            second = threading.Thread(target=self.app.update_databases,
                                      args=({"action": "toggle", "kind": "repertoire", "name": "White_Rep"},))
            second.start()
            second.join(1)
            go_on.set()
            first.join(10)
            second.join(10)
        self.assertEqual(self.app.openings, [])
        self.assertFalse(self.app.loading)

    def test_a_line_keeps_its_progress_when_its_book_goes_back_a_version(self):
        self.app.load_books()
        self.app.library.change("repertoire", "White_Rep", LONGER)
        self.app.load_books()
        self.app.record_opening_result(self.app.openings[0].id, solved=True)
        version, = self.app.library.versions("repertoire", "White_Rep")
        st = self.act("restore", "repertoire", "White_Rep", version=version["id"])
        self.assertEqual([ln["attempts"] for ln in st["openings"]], [1])

    def test_adding_a_book(self):
        self.app.load_books()
        st = self.act("add", "repertoire", title="Caro: my way", side="Black", text="\ufeff" + LINES)
        added = next(r for r in st["repertoires"] if r["display_name"] == "Caro: my way")
        self.assertEqual({ln["side"] for ln in st["openings"] if ln["db_name"] == added["name"]}, {"Black"})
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

    def test_your_own_games(self):
        self.app.load_books()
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
        # A move in the repertoire needs no card
        sample_books.put(self.dir, "repertoire", "White_Rep", '[Event "d4"]\n\n1. d4 d5 *\n')
        self.app.load_books()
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
        self.assertEqual((res["game"]["id"], res["game"]["comment_count"], res["game"]["attempts"]), (g.id, 1, 1))
        edit({"type": "note", "path": [0], "text": ""})
        self.assertTrue(self.app.get_game_detail(g.id)["last_attempt"])

        # Another third move: the card about the old one waits, and so does the review of that attempt
        edit({"type": "play", "path": [0, 0], "moves": ["f1c4"]})
        self.assertIn(card, self.app.exercises_by_id)
        self.assertTrue(edit({"type": "up", "path": [0, 0, 1]})["cards"])
        self.assertNotIn(card, self.app.exercises_by_id)
        self.assertIsNone(self.app.get_game_detail(g.id)["last_attempt"])

        # A restart later it's the same game
        self.app = self.start()
        self.app.load_books()
        self.assertEqual(self.app.games_by_id[g.id].root.mainline_child.mainline_child.mainline_child.san, "Bc4")
        self.assertEqual(self.app.guess_history.summary(g.id)["attempts"], 1)
        edit({"type": "text", "text": first, "path": []}, base=self.app.game_view(g.id)["base"])
        self.assertIn(card, self.app.exercises_by_id)
        self.assertEqual(len(self.app.library.versions("game", "Classics")), 1)
        self.assertEqual(self.app.edit_game(g.id, "old", {"type": "delete", "path": [0]}), {"moved": True})

    def test_a_games_details(self):
        self.app.load_books()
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

    def test_a_lichess_game_goes_to_the_online_games_once(self):
        self.app.load_books()
        text = ('[Event "rated rapid game"]\n[Site "https://lichess.org/newgame1"]\n[White "Just Me"]\n[Black "Di"]\n'
                '[Result "1-0"]\n\n1. e4 c5 2. Nf3 1-0\n\n\n')
        with mock.patch.object(lichess, "fetch_pgn", return_value=text) as fetch:
            added = self.app.add_lichess_game("newgame1")
            self.assertEqual(self.app.add_lichess_game("newgame1")["id"], added["id"])
            fetch.assert_called_once()
            # One that is already in any book of yours isn't fetched either
            self.assertEqual(self.app.add_lichess_game("abcdefgh")["book"], "otb")
            fetch.assert_called_once()
        self.assertEqual((added["book"], added["index"]), ("Online", 1))
        self.assertEqual(games_mod.lichess_ids(self.app.games)["newgame1"].white, "Just Me")
        gone = bookedit.edit(self.app, "mine", "Online", added["index"], added["base"], {"type": "remove"})
        self.assertNotIn("error", gone)
        self.assertNotIn("newgame1", games_mod.lichess_ids(self.app.games))

        # Another one goes to the book that's there, whatever the case of its name
        self.app.rename_database("mine", "Online", "My web games")
        with mock.patch.object(lichess, "fetch_pgn", return_value=text.replace("newgame1", "newgame2")):
            self.assertEqual(self.app.add_lichess_game("newgame2")["label"], "My web games")
        with mock.patch.object(lichess, "fetch_pgn", return_value="Not a game"), self.assertRaises(ValueError):
            self.app.add_lichess_game("newgame3")
        with self.assertRaisesRegex(lichess.LichessError, "isn't a Lichess game"):
            lichess.fetch_pgn("../../x")

    def test_a_single_game_from_lichess(self):
        def answer(text):
            return mock.patch.object(lichess.urllib.request, "urlopen", return_value=io.BytesIO(text.encode()))

        with answer('[Site "https://lichess.org/game/newgame1"]\n\n1. e4 *\n') as asked:
            self.assertIn('[Site "https://lichess.org/newgame1"]', lichess.fetch_pgn("newgame1"))
        self.assertEqual(asked.call_args.args[0].full_url,
                         "https://lichess.org/game/export/newgame1?clocks=false&evals=false")
        with answer("<html>"), self.assertRaisesRegex(lichess.LichessError, "something else"):
            lichess.fetch_pgn("newgame1")

    def test_my_games_open_from_my_side(self):
        self.app.load_books()
        sides = [self.app.game_view(g.id)["side"] for g in self.app.games if g.mine]
        self.assertEqual(sides, ["White", "Black", "White"])


if __name__ == "__main__":
    unittest.main()
