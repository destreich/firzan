"""Tests for srs.py: Leitner spaced repetition intervals, hints, relearn, retire, and queue ordering."""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import exercises
import srs


class TestSRS(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.prog_path = os.path.join(self.tmp.name, "progress.json")
        self.prog = srs.Progress(self.prog_path)

    def tearDown(self):
        self.tmp.cleanup()

    def test_first_solve_and_hint_and_progression(self):
        t0 = 1_700_000_000.0
        # New card solved cleanly -> level 1 (3 days)
        lvl, due = self.prog.record("ex1", solved=True, hinted=False, now=t0)
        self.assertEqual(lvl, 1)
        self.assertAlmostEqual(due, t0 + 3 * srs.DAY)
        self.assertEqual(self.prog.state("ex1", now=t0 + 100), "later")
        self.assertEqual(self.prog.state("ex1", now=due + 1), "due")

        # Solving when due advances to level 2 (7 days)
        lvl2, due2 = self.prog.record("ex1", solved=True, hinted=False, now=due + 10)
        self.assertEqual(lvl2, 2)
        self.assertAlmostEqual(due2, due + 10 + 7 * srs.DAY)

        # Hinted first solve starts at level 0 (1 day)
        lvl_h, due_h = self.prog.record("ex2", solved=True, hinted=True, now=t0)
        self.assertEqual(lvl_h, 0)
        self.assertAlmostEqual(due_h, t0 + 1 * srs.DAY)

    def test_fail_relearn_and_retire_and_persistence(self):
        t0 = 1_700_000_000.0
        self.prog.record("ex1", solved=True, now=t0)
        lvl, due = self.prog.record("ex1", solved=False, now=t0 + 10)
        self.assertEqual(lvl, -1)
        self.assertAlmostEqual(due, t0 + 10 + srs.RELEARN_MINUTES * 60)
        self.assertEqual(self.prog.status("ex1"), "failed")

        self.prog.retire("ex1", now=t0)
        self.assertEqual(self.prog.state("ex1", now=t0), "retired")

        # Reload from disk
        reloaded = srs.Progress(self.prog_path)
        self.assertEqual(reloaded.state("ex1", now=t0), "retired")
        self.assertTrue(reloaded.unretire("ex1"))
        self.assertEqual(reloaded.state("ex1", now=due + 1), "due")

    def test_review_queue_ordering(self):
        pgn = """
[Event "Ch"]
[Site "1"]
[FEN "8/8/8/8/8/4k3/4P3/4K3 w - - 0 1"]
1. Kd1 *

[Event "Ch"]
[Site "2"]
[FEN "8/8/8/8/8/3k4/3P4/3K4 w - - 0 1"]
1. Ke1 *

[Event "Ch"]
[Site "3"]
[FEN "8/8/8/8/8/5k2/5P2/5K2 w - - 0 1"]
1. Ke1 *
"""
        exs, _ = exercises.load_pgn_text(pgn, db_name="endgames")
        t0 = 1_700_000_000.0
        # exs[0] -> later, exs[1] -> due, exs[2] -> new (and newly synced)
        self.prog.record(exs[0].id, solved=True, now=t0)
        self.prog.record(exs[1].id, solved=False, now=t0 - 1000)
        exs[2].is_new = True

        ordered = srs.review_queue(exs, self.prog, now=t0)
        self.assertEqual([e.id for e in ordered], [exs[1].id, exs[2].id, exs[0].id])


if __name__ == "__main__":
    unittest.main()
