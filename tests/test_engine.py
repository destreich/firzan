"""Tests for engine.py: finding Stockfish, grading guesses, and closing the engine process."""
import os
import sys
import tempfile
import unittest

import chess
import chess.engine

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src"))

import engine  # noqa: E402

START = chess.STARTING_FEN


class FakeEngine:
    """Stands in for SimpleEngine: scores from a {uci: centipawns} table, for the side to move."""

    def __init__(self, table, fail=False):
        self.table = table
        self.fail = fail
        self.quit_called = False
        self.closed = False

    def configure(self, options):
        pass

    def analyse(self, board, limit, multipv=None, root_moves=None):
        if self.fail:
            raise chess.engine.EngineTerminatedError("crashed")
        moves = root_moves or [chess.Move.from_uci(max(self.table, key=self.table.get))]
        infos = [
            {"pv": [m], "score": chess.engine.PovScore(chess.engine.Cp(self.table[m.uci()]), board.turn)}
            for m in moves
        ]
        return infos if multipv else infos[0]

    def quit(self):
        self.quit_called = True

    def close(self):
        self.closed = True


class TestFindEngine(unittest.TestCase):
    def test_only_files_named_like_stockfish(self):
        with tempfile.TemporaryDirectory() as tmp:
            other = os.path.join(tmp, "notepad.exe")
            sf = os.path.join(tmp, "stockfish-windows-x86-64-avx2.exe")
            for p in (other, sf):
                with open(p, "w") as f:
                    f.write("")
            self.assertIsNone(engine.find_engine(other))
            self.assertEqual(engine.find_engine(sf), sf)
            self.assertEqual(engine.find_engine(tmp), sf)  # a folder holding one
            self.assertIsNone(engine.find_engine(os.path.join(tmp, "missing")))
            self.assertIsNone(engine.find_engine(""))
            # An empty setting means the detected engine
            self.assertEqual(engine.resolve_engine(""), engine.DETECTED_ENGINE)
            self.assertEqual(engine.resolve_engine(tmp), sf)

    def test_win_pct_and_verdicts(self):
        self.assertAlmostEqual(engine.win_pct(0), 50.0)
        self.assertGreater(engine.win_pct(300), 75)
        self.assertLess(engine.win_pct(-300), 25)
        self.assertEqual(engine.classify(engine.EQUAL_LOSS), "equal")
        self.assertEqual(engine.classify(engine.DECENT_LOSS), "decent")
        self.assertEqual(engine.classify(engine.DECENT_LOSS + 0.1), "miss")
        # Gaining a little on the game move is still "as good"; more is "better"
        self.assertEqual(engine.classify(0.0, engine.EQUAL_LOSS), "equal")
        self.assertEqual(engine.classify(0.0, engine.EQUAL_LOSS + 0.1), "better")


class TestGrader(unittest.TestCase):
    def _grader(self, table, fail=False):
        made = []

        def open_engine(path):
            made.append(FakeEngine(table, fail))
            return made[-1]

        return engine.Grader(open_engine=open_engine), made

    def test_verdicts_by_win_chance_lost(self):
        grader, made = self._grader({"e2e4": 30, "d2d4": 25, "b1c3": -40, "g2g4": -150})
        res = grader.grade("sf", START, "d2d4", "e2e4")
        self.assertTrue(res["available"])
        self.assertEqual(res["verdict"], "equal")
        self.assertEqual(res["move"]["san"], "d4")
        self.assertEqual(res["game"]["cp"], 30)
        self.assertEqual(res["best"]["san"], "e4")
        self.assertEqual(grader.grade("sf", START, "b1c3", "e2e4")["verdict"], "decent")
        self.assertEqual(grader.grade("sf", START, "g2g4", "e2e4")["verdict"], "miss")
        # Every engine was told to quit and closed
        self.assertEqual(len(made), 3)
        self.assertTrue(all(e.quit_called and e.closed for e in made))

    def test_a_clearly_better_move_than_the_game(self):
        grader, _ = self._grader({"e2e4": 30, "a2a3": -60, "d2d4": 25})
        res = grader.grade("sf", START, "e2e4", "a2a3")
        self.assertEqual(res["verdict"], "better")
        self.assertEqual(res["loss"], 0.0)
        self.assertGreater(res["gain"], engine.EQUAL_LOSS)
        # Only slightly ahead of the game move: as good
        res = grader.grade("sf", START, "e2e4", "d2d4")
        self.assertEqual((res["verdict"], res["loss"]), ("equal", 0.0))

    def test_cached_grades_start_no_engine(self):
        grader, made = self._grader({"e2e4": 30, "d2d4": 25})
        first = grader.grade("sf", START, "d2d4", "e2e4")
        self.assertEqual(grader.grade("sf", START, "d2d4", "e2e4"), first)
        self.assertEqual(len(made), 1)

    def test_a_crash_closes_the_engine_and_reports_it(self):
        grader, made = self._grader({}, fail=True)
        res = grader.grade("sf", START, "d2d4", "e2e4")
        self.assertFalse(res["available"])
        self.assertTrue(made[0].closed)

    def test_no_engine_and_bad_input(self):
        grader, made = self._grader({})
        self.assertFalse(grader.grade(None, START, "d2d4", "e2e4")["available"])
        with self.assertRaises(ValueError):
            grader.grade("sf", START, "e2e5", "e2e4")
        with self.assertRaises(ValueError):
            grader.grade(None, START, "e2e5", "e2e4")  # refused even without an engine
        with self.assertRaises(ValueError):
            grader.grade("sf", "not a fen", "e2e4", "d2d4")
        with self.assertRaises(ValueError):
            grader.grade("sf", START, "e2e4", "e2e4")
        self.assertEqual(made, [])


@unittest.skipUnless(engine.DETECTED_ENGINE, "Stockfish is not installed")
class TestRealEngine(unittest.TestCase):
    def test_grades_and_the_process_exits(self):
        engines = []

        def open_engine(path):
            engines.append(engine._open_engine(path))
            return engines[-1]

        grader = engine.Grader(open_engine=open_engine)
        res = grader.grade(engine.DETECTED_ENGINE, START, "g2g4", "e2e4")
        self.assertTrue(res["available"])
        self.assertEqual(res["verdict"], "miss")
        # The process is gone once the grade is back
        self.assertEqual(len(engines), 1)
        rc = engines[0].protocol.returncode
        self.assertTrue(rc.done())


if __name__ == "__main__":
    unittest.main()
