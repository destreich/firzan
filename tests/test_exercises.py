"""Tests for exercises.py: FEN puzzles, multi-diagram games, markers, sidelines, and stable IDs."""
import io
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import chess.pgn

import common
import exercises

SAMPLE_MULTI_DIAGRAM_PGN = """
[Event "Development of the Pieces"]
[Site "4-5"]
[Date "????.??.??"]
[White ""]
[Black ""]
[Result "*"]

1.e4 e5 2.f4 d5 3.exd5 e4 4.Nc3 Nf6 5.d3 Bb4 6.Bd2 {DIAGRAM POSITION (4)} 6...e3 $1 {"open the center"}
7.Bxe3 O-O 8.Bd2 Bxc3 9.bxc3 Re8+ 10.Be2 Bg4 11.c4 {DIAGRAM POSITION (5)} 11...c6 {"attack spearhead"}
12.dxc6 Nxc6 *

[Event "Development of the Pieces"]
[Site "16-18"]
[Date "????.??.??"]
[White ""]
[Black ""]
[Result "*"]

1.c4 e5 {DIAGRAM POSITION 16} 2.g3 {Marin's move} ( 2.Nc3 Bb4 ) 2...Nc6 {DIAGRAM POSITION 17}
( 2...c6 3.d4 exd4 4.Qxd4 ) 3.Nc3 $1 {Lasker's principle} 3...Nf6 4.Bg2 {DIAGRAM POSITION 18}
4...Bc5 5.Nf3 d6 *

[Event "Leaf Marker Test"]
[Site "12"]
[Result "*"]

1.e4 c5 2.Nf3 e6 3.d4 cxd4 4.Nxd4 {DIAGRAM POSITION 12} 4...Nc6 5.Nc3 ( 5.Nb5 d6 6.N1c3 a6 7.Na3 {DIAGRAM POSITION 13} ) 5...d6 *
"""

SAMPLE_FEN_AND_EVAL_PGN = """
[Event "The windmill"]
[Site "1-4"]
[White "Alpha"]
[Black "Beta"]
[Date "1958.??.??"]
[Result "*"]
[FEN "r2nk1r1/pb3q1p/4p3/3p2pQ/8/BP6/PP3PPP/2R1R1K1 w - - 0 1"]

{Find the forcing tactic}
1.Rc7 Qxh5 2.Re7+ Kf8 3.Rxb7+ Ke8 4.Re7+ Kf8 5.Rxh7+ ( 5.Rxa7+ $2 Ke8 ) 5...Ke8 6.Rxh5 $18 *

[Event "Bishop and Knights"]
[Site "diagram 10"]
[Result "*"]

1.d4 Nf6 2.c4 e6 {EVALUATION POSITION - WHITE TO MOVE

-material even} 3.Nc3 Bb4 *
"""


class TestExercises(unittest.TestCase):
    def test_multi_diagram_splitting_and_truncation(self):
        exs, n_games = exercises.load_pgn_text(SAMPLE_MULTI_DIAGRAM_PGN, db_name="300_MICP")
        self.assertEqual(n_games, 3)
        # 4, 5, 16, 17, 18, 12 -> leaf marker 13 has no moves and must be skipped!
        refs = [e.ref for e in exs]
        self.assertEqual(refs, [
            "4 (4-5)", "5 (4-5)", "16 (16-18)", "17 (16-18)", "18 (16-18)", "12"
        ])

        # Diagram 4 stops cleanly BEFORE opponent's 11.c4 (which starts Diagram 5)
        d4 = exs[0]
        self.assertEqual(d4.side, "Black")
        self.assertEqual(d4.last_move, "c1d2")
        self.assertEqual([n.san for n in d4.mainline_nodes()], [
            "e3", "Bxe3", "O-O", "Bd2", "Bxc3", "bxc3", "Re8+", "Be2", "Bg4"
        ])

        # Diagram 16: 2.g3 is the sole mainline move; 2...c6 stays a sideline (NOT promoted to mainline!)
        d16 = exs[2]
        self.assertEqual(d16.side, "White")
        self.assertEqual([n.san for n in d16.mainline_nodes()], ["g3"])
        self.assertEqual(d16.solver_moves, 1)
        self.assertEqual(len(d16.root.mainline_child.sidelines), 1)
        self.assertEqual(d16.root.mainline_child.sidelines[0].san, "c6")

        # Diagram 17: includes White's 4.Bg2 (solver's move into Diagram 18) and stops there
        d17 = exs[3]
        self.assertEqual(d17.side, "White")
        self.assertEqual([n.san for n in d17.mainline_nodes()], ["Nc3", "Nf6", "Bg2"])

    def test_fen_and_evaluation_marker_and_stable_ids(self):
        exs1, _ = exercises.load_pgn_text(SAMPLE_FEN_AND_EVAL_PGN, db_name="book1")
        self.assertEqual(len(exs1), 2)

        ex0 = exs1[0]
        self.assertEqual(ex0.prompt, "Find the forcing tactic")
        self.assertEqual(ex0.players, "Alpha – Beta")
        self.assertEqual(ex0.date, "1958")
        self.assertIsNone(ex0.last_move)
        self.assertEqual(ex0.root.mainline_child.san, "Rc7")
        # Sideline preserved
        node_5 = ex0.mainline_nodes()[7]  # after 4...Kf8
        self.assertEqual(node_5.mainline_child.san, "Rxh7+")
        self.assertEqual(node_5.sidelines[0].san, "Rxa7+")

        # Evaluation marker parsed cleanly, 'diagram 10' shortened to '10',
        # and SCID double-newline breaks collapse to single newlines
        ex1 = exs1[1]
        self.assertEqual(ex1.ref, "10")
        self.assertEqual(ex1.prompt, "WHITE TO MOVE\n-material even")
        self.assertNotIn("\n\n", ex1.prompt)
        self.assertEqual([n.san for n in ex1.mainline_nodes()], ["Nc3", "Bb4"])

        # Editing comments or adding a sideline does NOT change the stable exercise ID
        edited = SAMPLE_FEN_AND_EVAL_PGN.replace("Find the forcing tactic", "Updated prompt text")
        exs2, _ = exercises.load_pgn_text(edited, db_name="book1")
        self.assertEqual(exs1[0].id, exs2[0].id)
        self.assertEqual(exs1[1].id, exs2[1].id)

    def test_to_pgn_roundtrip(self):
        exs, _ = exercises.load_pgn_text(SAMPLE_FEN_AND_EVAL_PGN, db_name="book1")
        pgn_out = exs[0].to_pgn()
        self.assertIn("[FEN ", pgn_out)
        self.assertIn("1. Rc7", pgn_out)
        self.assertIn("5. Rxa7+", pgn_out)


class TestPgnComments(unittest.TestCase):
    def test_separate_comments_on_one_move_are_joined_with_a_space(self):
        game = chess.pgn.read_game(io.StringIO('{Intro.} 1. e4 {Best by test.} {Fischer} e5 {} *'))
        self.assertEqual(common.pgn_comment(game), "Intro.")
        e4 = game.next()
        self.assertEqual(common.pgn_comment(e4), "Best by test. Fischer")
        self.assertEqual(common.pgn_comment(e4.next()), "")


class TestParseIssues(unittest.TestCase):
    def test_unreadable_moves_are_reported_not_silently_dropped(self):
        pgn = """[Event "Broken"]
[Site "7"]
[FEN "8/8/8/8/8/4k3/4P3/4K3 w - - 0 1"]
[Result "*"]

1. Kd1 Kd3 2. Qh5 *

[Event "Fine"]
[Site "8"]
[FEN "8/8/8/8/8/3k4/3P4/3K4 w - - 0 1"]
[Result "*"]

1. Ke1 *
"""
        issues = []
        with self.assertLogs("chess.pgn", level="ERROR"):
            exs, n_games = exercises.load_pgn_text(pgn, db_name="book", issues=issues)
        self.assertEqual(n_games, 2)
        self.assertEqual(len(issues), 1)
        self.assertEqual(issues[0]["game"], 1)
        self.assertEqual(issues[0]["label"], "Broken / 7")
        self.assertIn("illegal san: 'Kd3'", issues[0]["error"])
        # The readable game still yields its exercise; callers that don't ask get no issues list
        self.assertTrue(any(e.ref == "8" for e in exs))
        with self.assertLogs("chess.pgn", level="ERROR"):
            exs2, _ = exercises.load_pgn_text(pgn, db_name="book")
        self.assertEqual(len(exs2), len(exs))

    def test_find_decisive_stop_ply(self):
        pgn = """
[Event "Mid-line White +-"]
[Site "1"]
[FEN "8/8/8/8/8/3k4/3P4/3K4 w - - 0 1"]
[Result "*"]

1. Ke1 $18 Kc2 2. Ke2 Kc1 3. d3 *

[Event "Terminal White +-"]
[Site "2"]
[FEN "8/8/8/8/8/3k4/3P4/3K4 w - - 0 1"]
[Result "*"]

1. Ke1 Kc2 2. Ke2 $18 *

[Event "Mid-line Black -+"]
[Site "3"]
[FEN "8/8/8/8/8/3k4/3P4/3K4 b - - 0 1"]
[Result "*"]

1... Kd4 2. Ke2 Ke4 $19 3. d3+ Kd4 *

[Event "Wrong-side NAG ignored"]
[Site "4"]
[FEN "8/8/8/8/8/3k4/3P4/3K4 w - - 0 1"]
[Result "*"]

1. Ke1 $19 Kc2 2. Ke2 *

[Event "Mid-line White +/- and Black -/+"]
[Site "5"]
[FEN "8/8/8/8/8/3k4/3P4/3K4 w - - 0 1"]
[Result "*"]

1. Ke1 $16 Kc2 2. Ke2 $18 *

[Event "Mid-line Black -/+"]
[Site "6"]
[FEN "8/8/8/8/8/3k4/3P4/3K4 b - - 0 1"]
[Result "*"]

1... Kd4 $17 2. Ke2 Ke4 *
"""
        exs, _ = exercises.load_pgn_text(pgn, db_name="book")
        by_ref = {e.ref: e for e in exs}
        self.assertEqual(by_ref["1"].decisive_ply, 1)   # move 1 +- with 2 more solver moves after
        self.assertEqual(by_ref["1"].solver_moves, 3)   # full line stays intact in the explorer
        self.assertEqual(by_ref["2"].decisive_ply, 0)   # +- on final move -> no early stop needed
        self.assertEqual(by_ref["3"].decisive_ply, 3)   # Black's 2nd solver move (ply 3) -+
        self.assertEqual(by_ref["4"].decisive_ply, 0)   # -+ on White's move ignored
        self.assertEqual(by_ref["5"].decisive_ply, 1)   # move 1 +/- stops before terminal +-
        self.assertEqual(by_ref["6"].decisive_ply, 1)   # Black's move 1 -/+ stops early


if __name__ == "__main__":
    unittest.main()
