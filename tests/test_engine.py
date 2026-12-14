"""Tests for engine.py: finding Stockfish, grading guesses, and closing the engine process."""
import os
import sys
import tempfile
import threading
import time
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
        self.options = {}
        self.limits = []

    def configure(self, options):
        self.options.update(options)

    def analyse(self, board, limit, multipv=None, root_moves=None):
        self.limits.append(limit.time)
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
    def _grader(self, table, fail=False, idle_timeout=engine.GRADER_IDLE_TIMEOUT):
        made = []

        def open_engine(path):
            made.append(FakeEngine(table, fail))
            return made[-1]

        grader = engine.Grader(open_engine=open_engine, idle_timeout=idle_timeout)
        self.addCleanup(grader.close)
        return grader, made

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
        # Consecutive grades with the same settings reuse the warm engine; close() shuts it down
        self.assertEqual(len(made), 1)
        self.assertFalse(made[0].closed)
        grader.close()
        self.assertTrue(made[0].quit_called and made[0].closed)

    def test_idle_timeout_closes_warm_engine(self):
        grader, made = self._grader({"e2e4": 30, "d2d4": 25}, idle_timeout=0.05)
        grader.grade("sf", START, "d2d4", "e2e4")
        self.assertEqual(len(made), 1)
        self.assertFalse(made[0].closed)
        time.sleep(0.15)
        self.assertTrue(made[0].quit_called and made[0].closed)

    def test_a_clearly_better_move_than_the_game(self):
        grader, _ = self._grader({"e2e4": 30, "a2a3": -60, "d2d4": 25})
        res = grader.grade("sf", START, "e2e4", "a2a3")
        self.assertEqual(res["verdict"], "better")
        self.assertEqual(res["loss"], 0.0)
        self.assertGreater(res["gain"], engine.EQUAL_LOSS)
        # Only slightly ahead of the game move: as good
        res = grader.grade("sf", START, "e2e4", "d2d4")
        self.assertEqual((res["verdict"], res["loss"]), ("equal", 0.0))

    def test_best_pick_stays_consistent_when_searches_disagree(self):
        class DriftingEngine(FakeEngine):
            def __init__(self, pair_table, best_pick):
                super().__init__(pair_table)
                self.best_pick = best_pick  # (uci, cp)

            def analyse(self, board, limit, multipv=None, root_moves=None):
                if root_moves:
                    return super().analyse(board, limit, multipv=multipv, root_moves=root_moves)
                uci, cp = self.best_pick
                return {
                    "pv": [chess.Move.from_uci(uci)],
                    "score": chess.engine.PovScore(chess.engine.Cp(cp), board.turn),
                }

        # Unrestricted search picks d4 (+5.7), but pair search scored d4 (+5.1) below e4 (+5.6):
        # never report d4 as the engine's pick while showing d4 < e4.
        g1 = engine.Grader(open_engine=lambda _p: DriftingEngine({"d2d4": 510, "e2e4": 560}, ("d2d4", 570)))
        self.addCleanup(g1.close)
        r1 = g1.grade("sf", START, "d2d4", "e2e4")
        self.assertEqual(r1["best"]["uci"], "e2e4")
        self.assertEqual(r1["best"]["cp"], 560)

        # Unrestricted search picks a 3rd move (Nc3) with a lower score (+5.2 <= +5.6): keep e4.
        g2 = engine.Grader(open_engine=lambda _p: DriftingEngine({"d2d4": 510, "e2e4": 560}, ("b1c3", 520)))
        self.addCleanup(g2.close)
        r2 = g2.grade("sf", START, "d2d4", "e2e4")
        self.assertEqual(r2["best"]["uci"], "e2e4")

        # Unrestricted search picks a 3rd move (Nc3) with a strictly higher score (+6.4 > +5.6): report Nc3.
        g3 = engine.Grader(open_engine=lambda _p: DriftingEngine({"d2d4": 510, "e2e4": 560}, ("b1c3", 640)))
        self.addCleanup(g3.close)
        r3 = g3.grade("sf", START, "d2d4", "e2e4")
        self.assertEqual(r3["best"]["uci"], "b1c3")
        self.assertEqual(r3["best"]["cp"], 640)

    def test_cached_grades_start_no_engine(self):
        grader, made = self._grader({"e2e4": 30, "d2d4": 25})
        first = grader.grade("sf", START, "d2d4", "e2e4")
        self.assertEqual(grader.grade("sf", START, "d2d4", "e2e4"), first)
        self.assertEqual(len(made), 1)

    def test_settings_set_the_search_and_the_strictness(self):
        # d4 gives up about 5.5 win-% points next to e4: decent normally, as good when lenient
        table = {"e2e4": 60, "d2d4": 0}
        grader, made = self._grader(table)
        res = grader.grade("sf", START, "d2d4", "e2e4")
        self.assertEqual(res["verdict"], "decent")
        self.assertEqual(made[0].options, {"Threads": 1, "Hash": 16})
        self.assertEqual(made[0].limits, [0.35, 0.35])

        # A new strictness reuses the cached search: no new engine
        lenient = engine.Options(strictness="lenient")
        self.assertEqual(grader.grade("sf", START, "d2d4", "e2e4", lenient)["verdict"], "equal")
        strict = engine.Options(strictness="strict")
        self.assertEqual(grader.grade("sf", START, "d2d4", "e2e4", strict)["verdict"], "decent")
        self.assertEqual(len(made), 1)

        # A longer search with more threads closes the old warm process and opens a new one
        deep = engine.Options(think="deep", threads=engine.MAX_THREADS, check_think="deep")
        grader.grade("sf", START, "d2d4", "e2e4", deep)
        self.assertEqual(len(made), 2)
        self.assertTrue(made[0].quit_called and made[0].closed)
        self.assertEqual(made[1].options, {"Threads": engine.MAX_THREADS, "Hash": 64})
        self.assertEqual(made[1].limits, [1.0, 1.0])
        # Grader.pv scales with options.search_seconds
        pv_deep = grader.pv("sf", START, deep)
        self.assertEqual(pv_deep, ["e2e4"])
        self.assertEqual(made[1].limits[-1], 1.0)
        grader.close()
        self.assertTrue(made[1].quit_called and made[1].closed)

    def test_options_from_settings_are_checked(self):
        opts = engine.Options.from_settings({"engine_think": "thorough", "engine_threads": "2", "engine_strictness": "strict"})
        expected_threads = min(2, engine.MAX_THREADS)
        self.assertEqual((opts.think, opts.threads, opts.strictness), ("thorough", expected_threads, "strict"))
        self.assertEqual((opts.search_seconds, opts.hash_mb, opts.limits), (2.5, 128, (2.0, 6.0)))
        # Move checks have their own, faster default, whatever the scan setting
        self.assertEqual((opts.check_think, opts.check_seconds), ("normal", 0.35))
        quick = engine.Options.from_settings({"engine_check_think": "quick", "engine_think": "thorough"})
        self.assertEqual((quick.check_seconds, quick.scan_seconds), (0.2, 0.5))
        self.assertEqual(engine.Options.from_settings({"engine_check_think": "x"}).check_think, "normal")
        bad = engine.Options.from_settings({"engine_think": "forever", "engine_threads": 999, "engine_strictness": "x"})
        self.assertEqual((bad.think, bad.threads, bad.strictness), ("normal", engine.MAX_THREADS, "normal"))
        self.assertEqual(engine.Options.from_settings({}), engine.Options())
        self.assertEqual(engine.Options.from_settings({"engine_threads": "many"}).threads, 1)
        self.assertEqual(engine.THREAD_CHOICES[0], 1)
        self.assertLessEqual(engine.THREAD_CHOICES[-1], engine.MAX_THREADS)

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


def _scholars_mate_fens():
    board = chess.Board()
    fens = [board.fen()]
    for san in ["e4", "e5", "Bc4", "Nc6", "Qh5", "Nf6", "Qxf7#"]:
        board.push_san(san)
        fens.append(board.fen())
    return fens


class GatedEngine:
    """Stands in for SimpleEngine in whole-game analysis: every position is +0.5 for the side to
    move. With a gate, each search waits for the test to let it through."""

    def __init__(self, gate=None):
        self.gate = gate
        self.searches = 0
        self.limits = []
        self.closed = False

    def configure(self, options):
        pass

    def analyse(self, board, limit):
        if self.gate is not None and not self.gate.acquire(timeout=5):
            raise TimeoutError("the test never let the search through")
        self.searches += 1
        self.limits.append(limit.time)
        return {"score": chess.engine.PovScore(chess.engine.Cp(50), board.turn)}

    def quit(self):
        pass

    def close(self):
        self.closed = True


class TestGameAnalyzer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = os.path.join(self.tmp.name, "game_analysis.json")
        self.fens = _scholars_mate_fens()

    def _analyzer(self, gate=None, idle_stop=engine.ANALYSIS_IDLE_STOP):
        made = []

        def open_engine(path):
            made.append(GatedEngine(gate))
            return made[-1]

        return engine.GameAnalyzer(self.store, open_engine=open_engine, idle_stop=idle_stop), made

    def _join(self, analyzer):
        analyzer._job["thread"].join(5)
        self.assertFalse(analyzer.running())

    def test_every_position_from_whites_side_then_saved(self):
        analyzer, made = self._analyzer()
        analyzer.request("g1", self.fens, "sf")
        self._join(analyzer)
        res = analyzer.request("g1", self.fens, "sf")
        self.assertTrue(res["done"])
        self.assertEqual(res["total"], 8)
        evals = res["evals"]
        self.assertEqual(len(evals), 8)
        # +0.5 for the side to move is +0.5 for White, then -0.5 with Black to move
        self.assertEqual((evals[0]["cp"], evals[1]["cp"]), (50, -50))
        # The mate is read off the board, with no search
        self.assertEqual(evals[-1], {"cp": engine.MATE_CP, "mate": None, "over": "1-0"})
        self.assertEqual(made[0].searches, 7)
        self.assertTrue(all(t == engine.Options(think="normal").analysis_seconds for t in made[0].limits))
        self.assertTrue(made[0].closed)

        # Whole-game eval graphs scale proportionally with thinking time (while staying well below single-move grading)
        analyzer2, made2 = self._analyzer()
        thorough = engine.Options(think="thorough")
        analyzer2.request("g_thorough", self.fens, "sf", thorough)
        self._join(analyzer2)
        self.assertTrue(all(t == thorough.analysis_seconds for t in made2[0].limits))
        self.assertGreater(thorough.analysis_seconds, engine.Options(think="normal").analysis_seconds)
        self.assertLess(thorough.analysis_seconds, thorough.search_seconds)

        # Saved: another analyzer (the app restarted) answers without an engine
        again, made_again = self._analyzer()
        res = again.request("g1", self.fens, None)
        self.assertTrue(res["done"])
        self.assertEqual(res["evals"], evals)
        self.assertEqual(made_again, [])

    def test_stopped_part_way_then_resumed(self):
        gate = threading.Semaphore(0)
        analyzer, made = self._analyzer(gate)
        res = analyzer.request("g1", self.fens, "sf")
        self.assertFalse(res["done"])
        gate.release(2)
        while len(analyzer.request("g1", self.fens, "sf")["evals"]) < 2:
            time.sleep(0.01)
        self.assertTrue(analyzer.stop("g2") is False)  # another game's: nothing to stop
        self.assertTrue(analyzer.stop("g1"))
        gate.release(1)  # the search under way finishes, then it stops
        self._join(analyzer)
        self.assertTrue(made[0].closed)
        kept = len(analyzer._job["evals"])
        self.assertIn(kept, (2, 3))

        # Asked again, it carries on from there in a new process
        gate.release(10)
        analyzer.request("g1", self.fens, "sf")
        self._join(analyzer)
        res = analyzer.request("g1", self.fens, "sf")
        self.assertTrue(res["done"])
        self.assertEqual(len(made), 2)
        self.assertEqual(made[1].searches, 7 - kept)
        self.assertTrue(made[1].closed)

    def test_gives_up_when_nobody_asks_and_on_another_game(self):
        gate = threading.Semaphore(0)
        analyzer, made = self._analyzer(gate, idle_stop=0.05)
        analyzer.request("g1", self.fens, "sf")
        time.sleep(0.15)
        gate.release(1)
        self._join(analyzer)
        self.assertTrue(made[0].closed)
        self.assertFalse(analyzer._job["done"])

        # A request for another game stops the one running
        analyzer, made = self._analyzer(gate)
        analyzer.request("g1", self.fens, "sf")
        first = analyzer._job
        analyzer.request("g2", self.fens, "sf")
        gate.release(20)
        first["thread"].join(5)
        self._join(analyzer)
        self.assertTrue(all(e.closed for e in made))
        self.assertFalse(first["done"])
        self.assertTrue(analyzer.request("g2", self.fens, "sf")["done"])

    def test_no_engine_or_a_broken_one(self):
        analyzer, _ = self._analyzer()
        res = analyzer.request("g1", self.fens, None)
        self.assertFalse(res["available"])
        opened = []

        def broken(path):
            opened.append(path)
            raise OSError("no such file")

        analyzer = engine.GameAnalyzer(self.store, open_engine=broken)
        analyzer.request("g1", self.fens, "sf")
        self._join(analyzer)
        res = analyzer.request("g1", self.fens, "sf")
        self.assertFalse(res["available"])
        self.assertIn("no such file", res["error"])
        analyzer.request("g1", self.fens, "sf")
        self.assertEqual(len(opened), 1)  # not retried on every request


@unittest.skipUnless(engine.DETECTED_ENGINE, "Stockfish is not installed")
class TestRealEngine(unittest.TestCase):
    def test_grades_and_the_process_exits(self):
        engines = []

        def open_engine(path):
            engines.append(engine._open_engine(path))
            return engines[-1]

        grader = engine.Grader(open_engine=open_engine)
        # 1.e4 e5 2.Nf3 Qh4??: taking the queen (the game move) against a3, which leaves it be. A
        # margin no search can miss (1.g4 against 1.e4 was sometimes only "decent" in 0.35 s).
        hung_queen = "rnb1kbnr/pppp1ppp/8/4p3/4P2q/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3"
        res = grader.grade(engine.DETECTED_ENGINE, hung_queen, "a2a3", "f3h4")
        self.assertTrue(res["available"])
        self.assertEqual(res["verdict"], "miss")
        # Calling close() exits the warm engine cleanly
        grader.close()
        self.assertEqual(len(engines), 1)
        rc = engines[0].protocol.returncode
        self.assertTrue(rc.done())

    def test_game_analysis_closes_the_process_when_done_or_stopped(self):
        engines = []

        def open_engine(path):
            engines.append(engine._open_engine(path))
            return engines[-1]

        with tempfile.TemporaryDirectory() as tmp:
            analyzer = engine.GameAnalyzer(os.path.join(tmp, "a.json"), open_engine=open_engine)
            quick = engine.Options(think="quick")
            fens = _scholars_mate_fens()
            analyzer.request("done", fens, engine.DETECTED_ENGINE, quick)
            analyzer._job["thread"].join(30)
            res = analyzer.request("done", fens, engine.DETECTED_ENGINE, quick)
            self.assertTrue(res["done"])
            self.assertEqual(res["evals"][6], {"cp": None, "mate": 1})  # Qxf7# is next
            self.assertEqual(res["evals"][7]["over"], "1-0")

            # Stopped part way (as when the app closes): the process is gone too
            analyzer.request("stopped", fens, engine.DETECTED_ENGINE, engine.Options(think="thorough"))
            time.sleep(0.5)
            self.assertTrue(analyzer.stop(wait=10))
            self.assertFalse(analyzer.running())
            self.assertEqual(len(engines), 2)
            for eng in engines:
                self.assertTrue(eng.protocol.returncode.done())


if __name__ == "__main__":
    unittest.main()
