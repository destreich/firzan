"""Changing an exercise book or a repertoire in the book editor (bookedit.py)."""
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))

import bookedit  # noqa: E402
import exercises  # noqa: E402
import gameedit  # noqa: E402
import server  # noqa: E402

MATE = '[Event "Mates"]\n[Site "1"]\n[SetUp "1"]\n[FEN "k7/8/1K6/8/8/8/8/7Q w - - 0 1"]\n\n1. Qh8# *\n\n'
GAME = ('[Event "Mates"]\n[Site "2-3"]\n\n1. e4 e5 {DIAGRAM POSITION (2) What now?} 2. Qh5 Nc6 '
        '{DIAGRAM POSITION (3)} 3. Bc4 Nf6 4. Qxf7# *\n\n')
LINES = ('[Event "A1 Ruy Lopez"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 (3... Nf6 4. O-O) 4. Ba4 *\n\n'
         '[Event "A2 Petroff"]\n\n1. e4 e5 2. Nf3 Nf6 3. Nxe5 *\n\n')
MIDDLE = "r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4"


class BookEdit(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        self.app = self.start()
        self.app.load_books()
        for kind, title, text in (("exercise", "Mates", MATE + GAME), ("repertoire", "White", LINES),
                                  ("mine", "Otb", '[White "A"]\n[Black "B"]\n\n1. d4 *\n')):
            self.app.library_action({"action": "add", "kind": kind, "title": title, "text": text, "side": "White"})

    def start(self):
        app = server.AppState(
            settings_path=os.path.join(self.dir, "settings.json"), progress_path=os.path.join(self.dir, "progress.json"),
            sync_state_path=os.path.join(self.dir, "sync_state.json"))
        self.addCleanup(app.evals.close)
        return app

    def text(self, kind="exercise", name="Mates"):
        return self.app.library.read(kind, name)

    def do(self, kind, what, index=1, book="Mates", path=(), base=None, **more):
        if base is None and kind in ("exercise", "repertoire") and what not in ("new", "insert"):
            base = bookedit.view(self.app, kind, book, index)["base"]
        return bookedit.edit(self.app, kind, book, index, base, {"type": what, "path": list(path), **more})

    def ids(self):
        return [e.id for e in self.app.exercises]

    def lines(self):
        return {ln.id: ln.mainline_san() for ln in self.app.openings}

    def started(self, progress, ids):
        """As if these had been reviewed."""
        for i in ids:
            progress.data[i] = {"attempts": 1, "stability": 5.0}

    def assertSameAfterRestart(self):
        now = [(e.id, e.fen, e.ref, e.prompt) for e in self.app.exercises], self.lines()
        again = self.start()
        again.load_books()
        self.assertEqual(([(e.id, e.fen, e.ref, e.prompt) for e in again.exercises],
                          {ln.id: ln.mainline_san() for ln in again.openings}), now)
        self.assertFalse(any(c.is_new for c in (*again.exercises, *again.openings) if c.id in self.old))

    old = ()

    def test_a_change_that_could_not_be_saved_leaves_the_book_as_it_was(self):
        places = [(e.id, e.game_index) for e in self.app.exercises]
        with mock.patch.object(self.app.library, "change", side_effect=PermissionError("held")):
            for what, more in (("remove", {}), ("move", {"to": 2})):
                with self.assertRaises(PermissionError):
                    self.do("exercise", what, **more)
                self.assertEqual([(e.id, e.game_index) for e in self.app.exercises], places)

    def test_an_exercise_keeps_its_id_whatever_changes(self):
        self.old = ids = self.ids()
        self.assertEqual(len(ids), 3)
        self.do("exercise", "note", text="Mate in one")
        self.assertEqual(self.ids(), ids)
        text = self.text()
        self.assertEqual([i for i in ids if i in exercises.ids_in(text)], ids)   # the whole book has them
        self.do("exercise", "setup", fen="k7/8/1K6/8/8/8/8/6Q1 w - - 0 40")
        self.assertEqual(self.ids(), ids[1:])     # nothing to solve until it has a move again
        self.do("exercise", "play", moves=["g1g8"])
        self.assertEqual(self.ids(), ids)
        self.assertEqual(self.app.exercises[0].fen, "k7/8/1K6/8/8/8/8/6Q1 w - - 0 40")
        self.do("exercise", "delete", index=2, path=[0, 0, 0, 0, 0])     # 3. Bc4, so (3) has no solution
        self.assertEqual(self.ids(), ids[:2])
        self.do("exercise", "play", index=2, path=[0, 0, 0, 0], moves=["b1c3"])
        self.assertEqual(self.ids(), ids)
        self.assertSameAfterRestart()

    def test_the_first_move_can_have_any_number(self):
        res = self.do("exercise", "new", index=3, fen=MIDDLE.replace("4 4", "0 15"), tags={"Event": "Attack", "Site": "9"})
        self.assertEqual((res["index"], res["items"][2]["event"], res["items"][2]["site"]), (3, "Attack", "9"))
        self.assertEqual(len(self.app.exercises), 3)     # until it has a solution
        self.do("exercise", "play", index=3, moves=["h5f7"])
        self.assertIn("15. Qxf7#", self.text())
        new = self.app.exercises[-1]
        self.assertEqual((new.ref, new.fen.split()[-1]), ("9", "15"))
        self.assertTrue(new.id.startswith("ex:"))
        self.assertSameAfterRestart()

    def test_where_an_exercise_starts(self):
        ids = self.ids()
        # The mate starts one move in, and is still the same exercise
        self.do("exercise", "setup", fen=MIDDLE)
        self.do("exercise", "play", moves=["a2a3", "a7a6", "h5f7"])
        self.do("exercise", "start", path=[0, 0])
        self.assertEqual(self.ids(), ids)
        self.assertEqual(self.app.exercises[0].mainline_san(), "5. Qxf7#")
        # A second start is an exercise of its own
        self.do("exercise", "start", path=[0])
        self.assertEqual(len(self.ids()), 4)
        self.assertTrue(set(ids) < set(self.ids()))
        self.do("exercise", "start", path=[0])
        self.do("exercise", "start", path=[0, 0])
        self.assertEqual(self.ids(), ids)
        self.assertNotIn("%id", str(gameedit.read(self.text()).variations[0].comments))
        # Its number and its question
        self.do("exercise", "number", index=2, path=[0, 0], number="2b")
        self.do("exercise", "note", index=2, path=[0, 0], text="Attack f7")
        second = self.app.exercises[1]
        self.assertEqual((second.id, second.prompt), (ids[1], "Attack f7"))
        self.assertIn("2b", second.ref)
        self.assertNotIn("%id", second.prompt)
        self.assertSameAfterRestart()

    def test_deleting_moving_and_bringing_back(self):
        ids, before = self.ids(), self.do("exercise", "note", text="x")["text"]
        self.do("exercise", "move", index=1, to=2)
        self.assertEqual(self.ids(), [*ids[1:], ids[0]])
        self.do("exercise", "move", index=2, to=1)
        self.do("exercise", "remove", index=1)
        self.assertEqual(self.ids(), ids[1:])
        self.do("exercise", "insert", index=1, text=before)
        self.assertEqual(self.ids(), ids)
        # Pasted twice, it can't have the same id twice
        self.do("exercise", "insert", index=1, text=before)
        self.assertEqual(len(set(self.ids())), 4)
        for _ in range(3):
            res = self.do("exercise", "remove")
        self.assertEqual((res["index"], res["items"], self.ids()), (0, [], []))
        self.assertEqual(self.do("exercise", "new", tags={"Site": "1"})["index"], 1)

    def test_lines_keep_what_you_learned(self):
        self.old = [i for i, moves in self.lines().items() if moves]
        main, side, petroff = self.lines()
        self.started(self.app.rep_progress, [main, side])
        self.assertEqual(len(bookedit.view(self.app, "repertoire", "White")["lines"]), 2)
        # A longer line is the same line to you
        res = self.do("repertoire", "play", book="White", path=[0] * 7, moves=["g8f6"])
        self.assertEqual((res["effect"]["kept"], res["effect"]["lost_started"]), (1, 0))
        longer = next(i for i, m in self.lines().items() if m.endswith("Nf6") and "Ba4" in m)
        self.assertEqual(self.app.rep_progress.data[longer]["stability"], 5.0)
        self.old = ()
        self.assertSameAfterRestart()
        # Deleting the other is told, and undo has all of it back
        before = res["text"]
        res = self.do("repertoire", "delete", book="White", path=[0, 0, 0, 0, 0, 1])
        self.assertEqual(res["effect"]["lost_started"], 1)
        self.do("repertoire", "text", book="White", text=before)
        self.assertEqual(self.app.rep_progress.data[side]["stability"], 5.0)
        self.assertEqual(set(self.lines()), {longer, side, petroff})

    def test_a_new_chapter(self):
        res = self.do("repertoire", "new", index=2, book="White", tags={"Event": "A3 Italian"})
        self.assertEqual([i["event"] for i in res["items"]], ["A1 Ruy Lopez", "A3 Italian", "A2 Petroff"])
        self.assertEqual((res["index"], res["side"], res["lines"]), (2, "White", {}))
        self.do("repertoire", "play", index=2, book="White", moves=["e2e4", "e7e5", "g1f3", "b8c6", "f1c4"])
        self.assertEqual([ln.chapter for ln in self.app.openings], ["A1 Ruy Lopez"] * 2 + ["A3 Italian", "A2 Petroff"])
        self.do("repertoire", "set", index=2, book="White", tags={"Event": "A3 Giuoco"})
        self.assertEqual(self.app.openings[2].chapter, "A3 Giuoco")
        self.assertSameAfterRestart()

    def test_a_new_game(self):
        res = self.do("mine", "new", index=0, book="Otb", tags={"White": "Me", "Black": "You", "Date": "2026-12-20"})
        row = next(g for g in res["games"] if g["id"] == res["id"])
        self.assertEqual((row["game_index"], row["white"], row["date"], row["mine"]), (2, "Me", "2026.12.20", True))
        with self.assertRaises(ValueError):    # its moves are changed on the Games page
            self.do("mine", "play", index=2, book="Otb", moves=["e2e4"])
        again = self.start()
        again.load_books()
        self.assertIn(res["id"], again.games_by_id)
        base = gameedit.stamp(self.text("mine", "Otb")[slice(*gameedit.spans(self.text("mine", "Otb"))[1])])
        self.do("mine", "remove", index=2, book="Otb", base=base)
        self.assertEqual(len(self.app.games), 1)

    def test_what_is_refused(self):
        before = self.text()
        for fen, why in (("8/8/8/8/8/8/8/K7 w - - 0 1", "king"), ("P6k/8/8/8/8/8/8/K7 w - - 0 1", "pawn"),
                         ("k7/8/8/8/8/8/8/K6R w - - 0 1", None), ("k6R/8/8/8/8/8/8/K7 w - - 0 1", "check"), ("x", "position"),
                         ("k7/2Q5/1K6/8/8/8/8/8 b - - 0 1", "no legal move")):
            if why:
                with self.assertRaisesRegex(ValueError, why, msg=fen):
                    self.do("exercise", "setup", fen=fen)
            else:
                gameedit.position(fen)
        for kind, name in (("exercise", "../settings"), ("exercise", "None"), ("nothing", "Mates")):
            with self.assertRaises(ValueError):
                bookedit.view(self.app, kind, name)
        self.assertEqual(self.do("exercise", "note", base="old", text="x"), {"moved": True})
        self.assertEqual(self.do("exercise", "note", index=1, base="old", text="x"), {"moved": True})
        self.assertEqual(self.text(), before)


if __name__ == "__main__":
    unittest.main()
