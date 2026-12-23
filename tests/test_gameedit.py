"""Changing one game of a book on the Games page (gameedit.py)."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))

import exercises  # noqa: E402
import gameedit  # noqa: E402
import games  # noqa: E402

FIRST = '[Event "One"]\n[White "A"]\n[Black "B"]\n[Result "*"]\n\n1. d4   d5 { odd   spacing } *\n\n'
SECOND = ('[Event "Two"]\n[White "C"]\n[Black "D"]\n[Result "1-0"]\n[PlyCount "4"]\n\n'
          '{Intro.} 1. e4 {[%clk 0:10:00] A note\nwrapped by SCID.} (1. c4 {English.} e5) 1... e5 2. Nf3 Nc6 1-0\n\n')
THIRD = '[Event "Three"]\n[Result "*"]\n\n1. a3 *\n'
BOOK = FIRST + SECOND + THIRD
ID = "game:0123456789abcdef"


class GameEdit(unittest.TestCase):
    def setUp(self):
        self.text = BOOK

    @property
    def raw(self):
        start, end = gameedit.spans(self.text)[1]
        return self.text[start:end]

    def do(self, kind, path=(), **more):
        self.text, raw, at = gameedit.edit_text(
            self.text, 2, gameedit.stamp(self.raw), ID, {"type": kind, "path": list(path), **more})
        self.assertEqual(raw, self.raw)
        return at

    def moves(self):
        return games.load_games_pgn_text(self.text, "b")[0][1].pgn.split("\n\n", 1)[1].strip()

    def test_only_that_game_is_written_again(self):
        self.do("note", [0], text="New")
        self.assertTrue(self.text.startswith(FIRST))
        self.assertTrue(self.text.endswith(THIRD))
        self.assertIn(f'[TrainerId "{ID}"]', self.raw)
        self.assertEqual(self.text.count("TrainerId"), 1)

    def test_notes(self):
        tree = gameedit.tree(gameedit.read(self.raw))
        self.assertEqual(tree["comment"], "Intro.")
        self.assertEqual(tree["children"][0]["comment"], "A note wrapped by SCID.")
        note = 'Two lines\nand {braces}, a "quote"\n\n- a list\n- of two'
        self.do("note", [0], text=note)
        self.assertIn("[%clk 0:10:00]", self.raw)   # what the page doesn't show is kept
        got = gameedit.tree(gameedit.read(self.raw))["children"][0]["comment"]
        self.assertEqual(got, 'Two lines\nand (braces), a "quote"\n- a list\n- of two')
        self.do("note", [0], text=got)
        self.assertEqual(gameedit.tree(gameedit.read(self.raw))["children"][0]["comment"], got)
        self.do("note", [], text="")
        self.assertNotIn("Intro", self.raw)

    def test_moves_marks_and_order(self):
        # A move the game has is only gone to; the first new one starts a side line
        self.assertEqual(self.do("play", [0], moves=["e7e5", "f1c4", "g8f6"]), [0, 0, 1, 0])
        self.assertIn("( 2. Bc4 Nf6 )", self.moves())
        self.do("marks", [0, 0, 1], nags=[1, 14])
        self.assertIn("2. Bc4 $1 $14", self.moves())
        self.assertEqual(self.do("up", [0, 0, 1]), [0, 0, 0])
        self.assertIn("2. Bc4 $1 $14 ( 2. Nf3 Nc6 ) 2... Nf6", self.moves())
        self.assertEqual(self.do("delete", [0, 0, 0]), [0, 0])
        self.assertNotIn("Bc4", self.moves())
        self.assertEqual(self.do("play", [0, 0, 0, 0], moves=["f1b5"]), [0, 0, 0, 0, 0])
        self.assertIn('[PlyCount "5"]', self.raw)

    def test_undo_puts_the_earlier_text_back(self):
        before = self.raw
        self.do("delete", [0])       # 1. c4 becomes the game
        self.assertEqual(self.do("text", [0, 0, 0], text=before), [0, 0, 0])
        self.assertIn("2. Nf3 Nc6", self.moves())
        self.assertEqual(self.do("text", [1, 0, 5], text=before), [1, 0])  # as far as that path goes

    def test_what_is_refused(self):
        before = self.text
        for op in ({"type": "play", "moves": ["e2e5"]}, {"type": "play", "moves": ["zz"]}, {"type": "delete"},
                   {"type": "note", "path": [7]}, {"type": "note", "path": [-1]}, {"type": "marks", "path": [0], "nags": [1, 2]},
                   {"type": "what", "path": [0]}):
            with self.assertRaises(ValueError, msg=op):
                self.do(op.pop("type"), op.pop("path", ()), **op)
        with self.assertRaisesRegex(ValueError, "isn't possible"), self.assertLogs("chess.pgn"):
            self.do("text", text='[Event "x"]\n\n1. e5 *')
        with self.assertRaises(LookupError):    # it changed since the page got it
            gameedit.edit_text(self.text, 2, "old", ID, {"type": "delete", "path": [0]})
        with self.assertRaises(LookupError):
            gameedit.edit_text(self.text, 9, "old", ID, {"type": "delete", "path": [0]})
        self.assertEqual(self.text, before)
        # A game with a move python-chess can't read would lose what follows it
        bad = '[Event "x"]\n\n1. e4 e5 2. Ke5 Nc6 *\n'
        with self.assertRaisesRegex(ValueError, "can't be read"), self.assertLogs("chess.pgn"):
            gameedit.edit_text(bad, 1, gameedit.stamp(bad), ID, {"type": "note", "path": [0], "text": "x"})

    def test_arrows_and_the_note_before_a_side_line(self):
        raw = '[Event "x"]\n\n1. e4 {[%cal Gg1f3,Re7e5] [%csl Yd5] Look} ({Instead:} 1. d4) 1... e5 *\n'
        e4, d4 = gameedit.tree(gameedit.read(raw))["children"]
        self.assertEqual(sorted(e4["arrows"]), [["d5", "d5", "yellow"], ["e7", "e5", "red"], ["g1", "f3", "green"]])
        self.assertEqual((e4["comment"], d4["before"], d4["is_mainline"]), ("Look", "Instead:", False))

    def test_tags(self):
        self.do("tags", tags=[["White", " Carlsen,  Magnus "], ["WhiteElo", "2830"], ["Date", "2026-8-3"], ["Site", ""],
                              ["TimeControl", '40/"90"+30'], ["PlyCount", "99"], ["FEN", "x"], ["Result", "0-1"]])
        tags = dict(gameedit.read(self.raw).headers.items())
        self.assertEqual(tags, {
            "Event": "?", "Site": "?", "Date": "2026.08.03", "Round": "?", "White": "Carlsen, Magnus", "Black": "?",
            "Result": "0-1", "WhiteElo": "2830", "TimeControl": '40/"90"+30', "PlyCount": "4", "TrainerId": ID})
        self.assertTrue(self.moves().endswith("2. Nf3 Nc6 0-1"))
        # What the file already had is kept as it is, however odd
        self.text = self.text.replace("2026.08.03", "spring 1953")
        self.do("tags", tags=[["Date", "spring 1953"], ["Event", "Club"], ["Result", "*"]])
        self.assertIn("spring 1953", self.raw)
        for given, kept in (("1953", "1953.??.??"), ("1953.7", "1953.07.??"), ("1953.??.??", "1953.??.??")):
            self.do("tags", tags=[["Date", given]])
            self.assertIn(f'[Date "{kept}"]', self.raw)
        for bad in ([["Date", "tomorrow"]], [["Date", "2026-13-01"]], [["Result", "2-0"]], [["Time control", "x"]],
                    [["", "x"]], [["Round", "1"], ["round", "2"]], "x", [["a", "b"]] * 101):
            with self.assertRaises(ValueError, msg=bad):
                self.do("tags", tags=bad)

    def test_ids(self):
        load = lambda text: [g.id for g in games.load_games_pgn_text(text, "b")[0]]  # noqa: E731
        own = load(BOOK)[1]
        text, raw, _ = gameedit.edit_text(BOOK, 2, gameedit.stamp(self.raw), own, {"type": "delete", "path": [0, 0, 0]})
        self.assertEqual(load(text)[1], own)
        self.assertNotEqual(load(exercises.without_ids(text))[1], own)
        self.assertEqual(load(text + "\n" + raw)[3], f"{own}~2")     # a copy of the game in the same book


if __name__ == "__main__":
    unittest.main()
