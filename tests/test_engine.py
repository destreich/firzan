"""Tests for engine.py: finding Stockfish, grading guesses, and closing the engine process."""
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

import chess
import chess.engine

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src"))

import engine  # noqa: E402

START = chess.STARTING_FEN


class Done:
    """Stands in for SimpleAnalysisResult once the search is over."""

    def __init__(self, infos):
        self.multipv = infos

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def would_block(self):
        return False

    def next(self):
        return None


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

    def analysis(self, board, limit, multipv=None, root_moves=None):
        self.limits.append(limit)
        if self.fail:
            raise chess.engine.EngineTerminatedError("crashed")
        moves = root_moves or [chess.Move.from_uci(max(self.table, key=self.table.get))]
        infos = [
            {"pv": [m], "score": chess.engine.PovScore(chess.engine.Cp(self.table[m.uci()]), board.turn)}
            for m in moves
        ]
        return Done(infos)

    def quit(self):
        self.quit_called = True

    def close(self):
        self.closed = True


def _wait_until(check, seconds=5.0):
    """Poll `check()` until truthy or fail after `seconds` (avoids brittle fixed sleeps)."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        out = check()
        if out:
            return out
        time.sleep(0.01)
    raise AssertionError("condition was not met in time")


class BlockingAnalysis:
    """Fake analysis stream that blocks until `release` is set, for deterministic stop/close tests."""

    def __init__(self, infos=None, entered=None, release=None, fail_on_next=False):
        self.multipv = infos or []
        self.entered = entered
        self.release = release or threading.Event()
        self.fail_on_next = fail_on_next
        self.exited = False
        self._done = False

    def __enter__(self):
        if self.entered is not None:
            self.entered.set()
        return self

    def __exit__(self, *_):
        self.exited = True

    def would_block(self):
        return not self.release.is_set()

    def next(self):
        if self.fail_on_next:
            raise chess.engine.EngineTerminatedError("crashed mid-search")
        if self._done:
            return None
        self._done = True
        return None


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

    def test_find_engine_ranks_version_before_simd_and_probes_for_cpu_support(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in (
                "stockfish.exe",
                "stockfish-16-avx2.exe",
                "stockfish-17-sse41-popcnt.exe",
                "stockfish-17-avx2.exe",
                "stockfish-17-vnni512.exe",
                "stockfish-17.1-bmi2.exe",
            ):
                with open(os.path.join(tmp, name), "w") as f:
                    f.write("")
            files = [os.path.basename(p) for p in engine._engine_files(tmp)]
            self.assertEqual(files, [
                "stockfish-17.1-bmi2.exe",
                "stockfish-17-vnni512.exe",
                "stockfish-17-avx2.exe",
                "stockfish-17-sse41-popcnt.exe",
                "stockfish-16-avx2.exe",
                "stockfish.exe",
            ])
            # On a CPU without BMI2/AVX-512, probing skips unsupported builds and picks avx2
            with mock.patch.object(engine, "_probe_engine",
                                   side_effect=lambda p: "bmi2" not in p and "vnni512" not in p):
                self.assertTrue(engine.find_engine(tmp).endswith("stockfish-17-avx2.exe"))

    def test_configure_engine_supports_multi_folder_syzygy_and_tolerates_errors(self):
        with tempfile.TemporaryDirectory() as d1, tempfile.TemporaryDirectory() as d2:
            eng = FakeEngine({})
            missing = os.path.join(d1, "does-not-exist")
            engine.configure_engine(eng, 2, 128, os.pathsep.join([d1, missing, d2]))
            self.assertEqual(eng.options["Threads"], 2)
            self.assertEqual(eng.options["Hash"], 128)
            self.assertEqual(eng.options["SyzygyPath"], os.pathsep.join([d1, d2]))

            class FailingSyzygy(FakeEngine):
                def configure(self, options):
                    if "SyzygyPath" in options:
                        raise chess.engine.EngineError("unsupported")
                    super().configure(options)

            eng2 = FailingSyzygy({})
            engine.configure_engine(eng2, 1, 64, d1)
            self.assertEqual(eng2.options, {"Threads": 1, "Hash": 64})

    def test_score_out_from_eval_preserves_mate_distance(self):
        # White to move: #1 (99999) strictly beats #5 (99995); -#5 (-99995) strictly beats -#1 (-99999)
        m1 = engine._score_out_from_eval({"cp": None, "mate": 1}, chess.WHITE)
        m5 = engine._score_out_from_eval({"cp": None, "mate": 5}, chess.WHITE)
        lm1 = engine._score_out_from_eval({"cp": None, "mate": -1}, chess.WHITE)
        lm5 = engine._score_out_from_eval({"cp": None, "mate": -5}, chess.WHITE)
        self.assertEqual(m1["mover_cp"], engine.MATE_CP - 1)
        self.assertEqual(m5["mover_cp"], engine.MATE_CP - 5)
        self.assertGreater(m1["mover_cp"], m5["mover_cp"])
        self.assertEqual(lm1["mover_cp"], -engine.MATE_CP + 1)
        self.assertEqual(lm5["mover_cp"], -engine.MATE_CP + 5)
        self.assertGreater(lm5["mover_cp"], lm1["mover_cp"])
        # Black to move: White-POV mate -2 means Black mates in 2 -> mover_cp = MATE_CP - 2
        bm2 = engine._score_out_from_eval({"cp": None, "mate": -2}, chess.BLACK)
        self.assertEqual((bm2["mover_mate"], bm2["mover_cp"]), (2, engine.MATE_CP - 2))

    def test_hash_mb_scales_with_depth_and_threads(self):
        self.assertEqual((engine.hash_mb(16, 1), engine.hash_mb(18, 1), engine.hash_mb(24, 1)), (16, 64, 128))
        self.assertEqual((engine.hash_mb(16, 4), engine.hash_mb(18, 4), engine.hash_mb(24, 4)), (64, 256, 512))
        self.assertEqual(engine.hash_mb(24, 16), 512)  # capped at 512 MB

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

    def test_find_engine_checks_engines_subfolder_and_picks_newest_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            sub = os.path.join(tmp, "engines")
            os.makedirs(sub)
            older = os.path.join(sub, "stockfish-16.exe")
            newer = os.path.join(sub, "stockfish-19")
            for p in (older, newer):
                with open(p, "w") as f:
                    f.write("")
            self.assertEqual(engine.find_engine(tmp), newer)
            self.assertEqual(engine.find_engine(newer), newer)

    def test_detect_engine_prefers_newest_stockfish_folder_over_scid(self):
        with tempfile.TemporaryDirectory() as tmp:
            for rel in (
                os.path.join("SCID 5", "engines", "stockfish-15.exe"),
                os.path.join("stockfish-9", "stockfish.exe"),
                os.path.join("stockfish-19", "stockfish-19.exe"),
            ):
                full = os.path.join(tmp, rel)
                os.makedirs(os.path.dirname(full), exist_ok=True)
                with open(full, "w") as f:
                    f.write("")
            old_env = {k: os.environ.get(k) for k in ("ProgramFiles", "ProgramW6432", "ProgramFiles(x86)")}
            try:
                os.environ["ProgramFiles"] = tmp
                os.environ.pop("ProgramW6432", None)
                os.environ.pop("ProgramFiles(x86)", None)
                self.assertEqual(engine.detect_engine(), os.path.join(tmp, "stockfish-19", "stockfish-19.exe"))
                # Removing stockfish* folders falls back to SCID's bundled engine
                os.remove(os.path.join(tmp, "stockfish-19", "stockfish-19.exe"))
                os.remove(os.path.join(tmp, "stockfish-9", "stockfish.exe"))
                self.assertEqual(engine.detect_engine(), os.path.join(tmp, "SCID 5", "engines", "stockfish-15.exe"))
            finally:
                for k, v in old_env.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v

    def test_hash_mb_scales_across_all_depth_tiers(self):
        self.assertEqual(engine.hash_mb(12), 16)
        self.assertEqual(engine.hash_mb(16), 16)
        self.assertEqual(engine.hash_mb(18), 64)
        self.assertEqual(engine.hash_mb(20), 64)
        self.assertEqual(engine.hash_mb(21), 128)
        self.assertEqual(engine.hash_mb(30), 128)

    def test_search_raises_stopped_and_propagates_mid_search_crash(self):
        class StreamEngine:
            def __init__(self, stream):
                self.stream = stream

            def analysis(self, board, limit, **kwargs):
                return self.stream

        stream = BlockingAnalysis()
        with self.assertRaises(engine.Stopped):
            engine.search(StreamEngine(stream), chess.Board(START), 16, stopped=lambda: True)
        self.assertTrue(stream.exited)

        rel = threading.Event()
        rel.set()
        crash_stream = BlockingAnalysis(release=rel, fail_on_next=True)
        with self.assertRaises(chess.engine.EngineTerminatedError):
            engine.search(StreamEngine(crash_stream), chess.Board(START), 16)
        self.assertTrue(crash_stream.exited)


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
        _wait_until(lambda: made[0].closed)
        self.assertTrue(made[0].quit_called and made[0].closed)

    def test_zero_idle_timeout_closes_engine_immediately_after_grade(self):
        grader, made = self._grader({"e2e4": 30, "d2d4": 25}, idle_timeout=0)
        res = grader.grade("sf", START, "d2d4", "e2e4")
        self.assertTrue(res["available"])
        self.assertTrue(made[0].quit_called and made[0].closed)

    def test_close_interrupts_in_flight_grade_and_closes_engine(self):
        entered = threading.Event()
        made = []

        class BlockingGraderEngine(FakeEngine):
            def analysis(self, board, limit, multipv=None, root_moves=None):
                return BlockingAnalysis(entered=entered)

        def open_engine(_path):
            made.append(BlockingGraderEngine({}))
            return made[-1]

        grader = engine.Grader(open_engine=open_engine)
        out = []
        worker = threading.Thread(target=lambda: out.append(grader.grade("sf", START, "d2d4", "e2e4")))
        worker.start()
        self.assertTrue(entered.wait(5))
        grader.close()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertFalse(out[0]["available"])
        self.assertIn("closed", out[0]["error"])
        self.assertTrue(made[0].quit_called and made[0].closed)

    def test_mate_scores_black_pov_tie_break_and_configure_error(self):
        class MateEngine(FakeEngine):
            def configure(self, options):
                raise chess.engine.EngineError("unsupported option")

            def analysis(self, board, limit, multipv=None, root_moves=None):
                if root_moves:
                    # Both moves tie at Mate(+2) for Black to move
                    return Done([
                        {"pv": [m], "score": chess.engine.PovScore(chess.engine.Mate(2), board.turn)}
                        for m in root_moves
                    ])
                return Done([
                    {"pv": [chess.Move.from_uci("d7d5")],
                     "score": chess.engine.PovScore(chess.engine.Mate(2), board.turn)}
                ])

        black_to_move = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"
        grader = engine.Grader(open_engine=lambda _p: MateEngine({}))
        self.addCleanup(grader.close)
        res = grader.grade("sf", black_to_move, "d7d5", "e7e5")
        self.assertTrue(res["available"])
        self.assertEqual(res["verdict"], "equal")
        # White POV is -2 (Black mates in 2); mover POV is +2
        self.assertEqual((res["move"]["mate"], res["move"]["mover_mate"]), (-2, 2))
        self.assertEqual(res["best"]["uci"], "d7d5")

    def test_incomplete_pair_scores_report_unavailable_and_close_engine(self):
        class PartialEngine(FakeEngine):
            def analysis(self, board, limit, multipv=None, root_moves=None):
                return Done([{"pv": [chess.Move.from_uci("e2e4")],
                              "score": chess.engine.PovScore(chess.engine.Cp(20), board.turn)}])

        made = []

        def open_engine(_p):
            made.append(PartialEngine({}))
            return made[-1]

        grader = engine.Grader(open_engine=open_engine)
        res = grader.grade("sf", START, "d2d4", "e2e4")
        self.assertFalse(res["available"])
        self.assertTrue(made[0].closed)

    def test_concurrent_grades_serialize_and_reuse_cache(self):
        calls = []

        class CountingEngine(FakeEngine):
            def analysis(self, board, limit, multipv=None, root_moves=None):
                calls.append(root_moves)
                return super().analysis(board, limit, multipv=multipv, root_moves=root_moves)

        grader = engine.Grader(open_engine=lambda _p: CountingEngine({"e2e4": 30, "d2d4": 25}))
        self.addCleanup(grader.close)
        results = []
        threads = [
            threading.Thread(target=lambda: results.append(grader.grade("sf", START, "d2d4", "e2e4")))
            for _ in range(4)
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join(5)
        self.assertEqual(len(results), 4)
        self.assertTrue(all(r["verdict"] == "equal" for r in results))
        self.assertEqual(len(calls), 2)  # only the first caller searched; the other 3 hit the cache

    def test_cache_evicts_oldest_entries_beyond_cache_size(self):
        board = chess.Board(START)
        moves = [m.uci() for m in board.legal_moves]
        table = {u: 10 for u in moves}
        grader, _ = self._grader(table)
        with mock.patch.object(engine, "CACHE_SIZE", 2):
            grader.grade("sf", START, moves[1], moves[0])
            grader.grade("sf", START, moves[2], moves[0])
            grader.grade("sf", START, moves[3], moves[0])
            self.assertEqual(len(grader._cache), 2)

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

            def analysis(self, board, limit, multipv=None, root_moves=None):
                if root_moves:
                    return super().analysis(board, limit, multipv=multipv, root_moves=root_moves)
                uci, cp = self.best_pick
                return Done([{
                    "pv": [chess.Move.from_uci(uci)],
                    "score": chess.engine.PovScore(chess.engine.Cp(cp), board.turn),
                }])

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
        # Transposition with different move counters hits the fen4 cache
        self.assertEqual(grader.grade("sf", START.replace(" 0 1", " 4 8"), "d2d4", "e2e4"), first)
        # A cached full grade (need_best=True) also satisfies need_best=False
        self.assertEqual(grader.grade("sf", START, "d2d4", "e2e4", need_best=False), first)
        self.assertEqual(len(made[0].limits), 2)

    def test_need_best_false_retry_cache_and_eval_store_skip_redundant_searches(self):
        calls = []

        class TrackingEngine(FakeEngine):
            def analysis(self, board, limit, multipv=None, root_moves=None):
                calls.append((multipv, [m.uci() for m in root_moves] if root_moves else None))
                return super().analysis(board, limit, multipv=multipv, root_moves=root_moves)

        evals = engine.EvalStore(None)
        grader = engine.Grader(open_engine=lambda _p: TrackingEngine({"e2e4": 30, "d2d4": 25, "b1c3": -40, "g2g4": -150}),
                               evals=evals)
        self.addCleanup(grader.close)

        # need_best=False runs only the pair search (no unrestricted search)
        r1 = grader.grade("sf", START, "d2d4", "e2e4", need_best=False)
        self.assertIsNone(r1["best"])
        self.assertEqual(calls, [(2, ["d2d4", "e2e4"])])

        # Retry on same position reuses cached game move e2e4 -> single-move search only
        r2 = grader.grade("sf", START, "b1c3", "e2e4", need_best=False)
        self.assertEqual(r2["verdict"], "decent")
        self.assertEqual(calls[1:], [(None, ["b1c3"])])

        # Pre-populate EvalStore at >= check_depth -> need_best=True skips unrestricted search
        evals.put(START, {"cp": 30, "mate": None, "depth": engine.CHECK_DEPTH, "pv": [{"uci": "e2e4", "san": "e4"}]})
        calls.clear()
        r3 = grader.grade("sf", START, "g2g4", "e2e4", need_best=True)
        self.assertEqual(r3["best"]["uci"], "e2e4")
        self.assertEqual(calls, [(None, ["g2g4"])])  # only g2g4 searched; e2e4 cached, best from EvalStore

    def test_settings_set_the_search_and_the_strictness(self):
        # d4 gives up about 5.5 win-% points next to e4: decent normally, as good when lenient
        table = {"e2e4": 60, "d2d4": 0}
        grader, made = self._grader(table)
        res = grader.grade("sf", START, "d2d4", "e2e4")
        self.assertEqual(res["verdict"], "decent")
        self.assertEqual(made[0].options, {"Threads": 1, "Hash": 16})
        self.assertEqual(made[0].limits, [chess.engine.Limit(depth=engine.CHECK_DEPTH)] * 2)  # never a time

        # A new strictness reuses the cached search: no new engine
        lenient = engine.Options(strictness="lenient")
        self.assertEqual(grader.grade("sf", START, "d2d4", "e2e4", lenient)["verdict"], "equal")
        strict = engine.Options(strictness="strict")
        self.assertEqual(grader.grade("sf", START, "d2d4", "e2e4", strict)["verdict"], "decent")
        self.assertEqual(len(made), 1)

        # A deeper search with more threads closes the old warm process and opens a new one
        deep = engine.Options(threads=engine.MAX_THREADS, check_depth=20)
        grader.grade("sf", START, "d2d4", "e2e4", deep)
        self.assertEqual(len(made), 2)
        self.assertTrue(made[0].quit_called and made[0].closed)
        self.assertEqual(made[1].options, {"Threads": engine.MAX_THREADS, "Hash": engine.hash_mb(20, engine.MAX_THREADS)})
        self.assertEqual([x.depth for x in made[1].limits], [20, 20])
        grader.close()
        self.assertTrue(made[1].quit_called and made[1].closed)

    def test_options_from_settings_are_checked(self):
        opts = engine.Options.from_settings({"engine_depth": 22, "engine_threads": "2", "engine_strictness": "strict"})
        expected_threads = min(2, engine.MAX_THREADS)
        self.assertEqual((opts.depth, opts.threads, opts.strictness), (22, expected_threads, "strict"))
        self.assertEqual(opts.limits, (2.0, 6.0))
        # Move checks and the live engine have their own depths
        self.assertEqual((opts.check_depth, opts.live_depth), (engine.CHECK_DEPTH, engine.LIVE_DEPTH))
        self.assertEqual(engine.Options.from_settings({"engine_check_depth": 12, "engine_live_depth": 30}),
                         engine.Options(check_depth=12, live_depth=30, batch_workers=engine.DEFAULT_BATCH_WORKERS))
        for bad in ("x", None, 0, 500, True):
            self.assertEqual(engine.Options.from_settings({"engine_depth": bad}).depth, engine.GAME_DEPTH)
        bad = engine.Options.from_settings({"engine_threads": 999, "engine_strictness": "x"})
        self.assertEqual((bad.threads, bad.strictness), (engine.MAX_THREADS, "normal"))
        self.assertEqual(engine.Options.from_settings({}),
                         engine.Options(batch_workers=engine.DEFAULT_BATCH_WORKERS))
        self.assertEqual(engine.Options.from_settings({"engine_batch_workers": 1}).batch_workers, 1)
        self.assertEqual(engine.Options.from_settings({"engine_batch_workers": True}).batch_workers,
                         engine.DEFAULT_BATCH_WORKERS)
        self.assertEqual(engine.Options.from_settings({"engine_threads": "many"}).threads, 1)
        self.assertEqual(engine.Options.from_settings({"engine_threads": True}).threads, 1)
        self.assertEqual(engine.Options.from_settings({"engine_threads": False}).threads, 1)
        self.assertEqual(engine.Options.from_settings({"engine_live_lines": 1}).live_lines, 1)
        self.assertEqual(engine.Options.from_settings({"engine_live_lines": 99}).live_lines, engine.LIVE_LINES)
        self.assertEqual(engine.Options.from_settings({"engine_live_lines": True}).live_lines, engine.LIVE_LINES)
        self.assertEqual(engine.Options.from_settings({"engine_syzygy_path": "  /tb  "}).syzygy_path, "/tb")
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

    def test_grader_persists_best_to_eval_store_and_handles_need_best_upgrade(self):
        evals = engine.EvalStore(None)
        calls = []

        class RecordingEngine(FakeEngine):
            def analysis(self, board, limit, multipv=None, root_moves=None):
                calls.append(tuple(m.uci() for m in root_moves) if root_moves else "all")
                return super().analysis(board, limit, multipv=multipv, root_moves=root_moves)

        grader = engine.Grader(open_engine=lambda _p: RecordingEngine({"e2e4": 30, "d2d4": 25, "c2c4": 40}),
                               evals=evals)
        self.addCleanup(grader.close)
        r1 = grader.grade("sf", START, "d2d4", "e2e4", need_best=False)
        self.assertIsNone(r1["best"])
        self.assertEqual(calls, [("d2d4", "e2e4")])
        # Upgrading same pair to need_best=True reuses cached move scores and only runs unrestricted best,
        # which is also persisted to EvalStore.
        r2 = grader.grade("sf", START, "d2d4", "e2e4", need_best=True)
        self.assertEqual(r2["best"]["uci"], "c2c4")
        self.assertEqual(calls, [("d2d4", "e2e4"), "all"])
        stored = evals.get([START])[engine.eval_key(START)]
        self.assertEqual(stored["pv"][0]["uci"], "c2c4")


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

    def analysis(self, board, limit):
        if self.gate is not None and not self.gate.acquire(timeout=5):
            raise TimeoutError("the test never let the search through")
        self.searches += 1
        self.limits.append(limit)
        return Done([{"score": chess.engine.PovScore(chess.engine.Cp(50), board.turn)}])

    def quit(self):
        pass

    def close(self):
        self.closed = True


class TestGameAnalyzer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = os.path.join(self.tmp.name, "evaluations.sqlite3")
        self.fens = _scholars_mate_fens()

    def _analyzer(self, gate=None, idle_stop=engine.ANALYSIS_IDLE_STOP):
        made = []

        def open_engine(path):
            made.append(GatedEngine(gate))
            return made[-1]

        evals = engine.EvalStore(self.store)
        self.addCleanup(evals.close)
        return engine.GameAnalyzer(evals, open_engine=open_engine, idle_stop=idle_stop), made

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
        self.assertEqual({ev["depth"] for ev in evals[:-1]}, {engine.GAME_DEPTH})  # every move the same
        self.assertTrue(all(x == chess.engine.Limit(depth=engine.GAME_DEPTH) for x in made[0].limits))
        self.assertTrue(made[0].closed)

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
        while analyzer.request("g1", self.fens, "sf")["count"] < 3:  # two, and the mate on the board
            time.sleep(0.01)
        self.assertTrue(analyzer.stop("g2") is False)  # another game's: nothing to stop
        self.assertTrue(analyzer.stop("g1"))
        gate.release(1)  # the search under way finishes, then it stops
        self._join(analyzer)
        self.assertTrue(made[0].closed)
        kept = 7 - len(analyzer._job["todo"])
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
        _wait_until(lambda: time.monotonic() - analyzer._job["last_request"] > 0.06)
        gate.release(1)
        self._join(analyzer)
        self.assertTrue(made[0].closed)
        self.assertTrue(analyzer._job["todo"])

        # A request for another game stops the one running
        gate2 = threading.Semaphore(0)
        analyzer, made = self._analyzer(gate2)
        analyzer.request("g1", self.fens, "sf")
        first = analyzer._job
        analyzer.request("g2", self.fens, "sf")
        gate2.release(20)
        first["thread"].join(5)
        self._join(analyzer)
        self.assertTrue(all(e.closed for e in made))
        self.assertTrue(first["todo"])
        self.assertTrue(analyzer.request("g2", self.fens, "sf")["done"])

    def test_stalemate_insufficient_material_and_black_mate_need_no_engine(self):
        stalemate = "7k/5Q2/6K1/8/8/8/8/8 b - - 0 1"
        insuff = "8/8/8/4k3/8/8/8/4K3 w - - 0 1"
        black_mate = "rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3"
        analyzer, made = self._analyzer()
        res = analyzer.request("endings", [stalemate, insuff, black_mate], None)
        self.assertTrue(res["done"])
        self.assertEqual(res["evals"], [
            {"cp": 0, "mate": None, "over": "1/2-1/2"},
            {"cp": 0, "mate": None, "over": "1/2-1/2"},
            {"cp": -engine.MATE_CP, "mate": None, "over": "0-1"},
        ])
        self.assertEqual(made, [])

    def test_mid_game_crash_preserves_already_saved_plies(self):
        class CrashOnThirdEngine:
            def __init__(self):
                self.searches = 0
                self.closed = False

            def configure(self, _opts):
                pass

            def analysis(self, board, limit):
                self.searches += 1
                if self.searches == 3:
                    raise chess.engine.EngineTerminatedError("died on ply 2")
                return Done([{"score": chess.engine.PovScore(chess.engine.Cp(25), board.turn),
                              "pv": [next(iter(board.legal_moves))]}])

            def quit(self):
                pass

            def close(self):
                self.closed = True

        eng = CrashOnThirdEngine()
        evals = engine.EvalStore(self.store)
        self.addCleanup(evals.close)
        analyzer = engine.GameAnalyzer(evals, open_engine=lambda _p: eng)
        analyzer.request("g1", self.fens, "sf")
        self._join(analyzer)
        res = analyzer.request("g1", self.fens, "sf")
        self.assertFalse(res["available"])
        self.assertIn("died on ply 2", res["error"])
        self.assertTrue(eng.closed)
        # First two plies were persisted before the crash
        saved = evals.get(self.fens)
        self.assertIn(engine.eval_key(self.fens[0]), saved)
        self.assertIn(engine.eval_key(self.fens[1]), saved)
        self.assertNotIn(engine.eval_key(self.fens[2]), saved)

    def test_lines_true_upgrades_pvless_evals_and_truncates_long_pvs(self):
        evals = engine.EvalStore(self.store)
        self.addCleanup(evals.close)
        evals.put(self.fens[0], {"cp": 10, "mate": None, "depth": 22})

        class LongPvEngine:
            def __init__(self):
                self.searches = 0

            def configure(self, _opts):
                pass

            def analysis(self, board, limit):
                self.searches += 1
                b, pv = board.copy(stack=False), []
                for _ in range(engine.SAVED_PV_PLIES + 4):
                    if b.is_game_over():
                        break
                    mv = next(iter(b.legal_moves))
                    pv.append(mv)
                    b.push(mv)
                return Done([{"score": chess.engine.PovScore(chess.engine.Cp(15), board.turn), "pv": pv}])

            def quit(self):
                pass

            def close(self):
                pass

        eng = LongPvEngine()
        analyzer = engine.GameAnalyzer(evals, open_engine=lambda _p: eng)
        analyzer.request("g1", self.fens[:2], "sf", lines=True)
        self._join(analyzer)
        self.assertEqual(eng.searches, 2)  # ply 0 upgraded because it lacked "pv"
        res = analyzer.request("g1", self.fens[:2], None, lines=True)
        self.assertEqual(len(res["evals"][0]["pv"]), engine.SAVED_PV_PLIES)

    def test_stop_with_wait_cancels_blocking_search(self):
        entered = threading.Event()
        closed = []

        class BlockingGameEngine:
            def configure(self, _opts):
                pass

            def analysis(self, board, limit):
                return BlockingAnalysis(entered=entered)

            def quit(self):
                pass

            def close(self):
                closed.append(True)

        evals = engine.EvalStore(self.store)
        self.addCleanup(evals.close)
        analyzer = engine.GameAnalyzer(evals, open_engine=lambda _p: BlockingGameEngine())
        analyzer.request("g1", self.fens, "sf")
        self.assertTrue(entered.wait(5))
        self.assertTrue(analyzer.stop("g1", wait=5.0))
        self.assertFalse(analyzer.running())
        self.assertEqual(closed, [True])

    def test_no_engine_or_a_broken_one(self):
        analyzer, _ = self._analyzer()
        res = analyzer.request("g1", self.fens, None)
        self.assertFalse(res["available"])
        opened = []

        def broken(path):
            opened.append(path)
            raise OSError("no such file")

        evals = engine.EvalStore(self.store)
        self.addCleanup(evals.close)
        analyzer = engine.GameAnalyzer(evals, open_engine=broken)
        analyzer.request("g1", self.fens, "sf")
        self._join(analyzer)
        res = analyzer.request("g1", self.fens, "sf")
        self.assertFalse(res["available"])
        self.assertIn("no such file", res["error"])
        analyzer.request("g1", self.fens, "sf")
        self.assertEqual(len(opened), 1)  # not retried on every request
        analyzer.request("g1", self.fens, "sf", start=True)
        self._join(analyzer)
        self.assertEqual(len(opened), 2)  # but when you press Analyze again

    def test_known_positions_are_not_searched_again(self):
        analyzer, made = self._analyzer()
        analyzer.request("g1", self.fens, "sf", lines=True)
        self._join(analyzer)
        # A game changed after three moves: only what's new is searched
        board = chess.Board(self.fens[3])
        changed = [*self.fens[:4]]
        for uci in ("g8f6", "d2d3"):
            board.push_uci(uci)
            changed.append(board.fen())
        analyzer.request("g1", changed, "sf", lines=True)
        self._join(analyzer)
        self.assertEqual(made[1].searches, 2)
        # Deeper: every position that wasn't looked at that far; and then it's done
        analyzer.evals.put(changed[2], {"cp": 7, "mate": None, "pv": [], "depth": 30})
        analyzer.request("g1", changed, "sf", lines=True, depth=24)
        self._join(analyzer)
        self.assertEqual((made[2].searches, made[2].limits[0].depth), (5, 24))
        res = analyzer.request("g1", changed, None, lines=True, depth=24)
        self.assertEqual((res["done"], [ev["depth"] for ev in res["evals"]]), (True, [24, 24, 30, 24, 24, 24]))
        # Less deep than what is there: nothing to do. Deeper in Settings: again
        self.assertTrue(analyzer.request("g1", changed, None, lines=True)["done"])
        self.assertFalse(analyzer.request("g1", changed, None, engine.Options(depth=26), lines=True)["done"])

    def test_parallel_workers_analyze_game_with_one_thread_each_and_close_cleanly(self):
        configured = []
        barrier = threading.Barrier(3, timeout=5)

        class ConfigGatedEngine(GatedEngine):
            def configure(self, options):
                configured.append(dict(options))

        made = []

        def open_engine(_p):
            eng = ConfigGatedEngine()
            made.append(eng)
            barrier.wait()  # deterministically prove all 3 workers run concurrently
            return eng

        evals = engine.EvalStore(self.store)
        self.addCleanup(evals.close)
        analyzer = engine.GameAnalyzer(evals, open_engine=open_engine)
        opts = engine.Options(depth=18, threads=4, batch_workers=3)
        analyzer.request("par", self.fens, "sf", opts)
        self._join(analyzer)
        res = analyzer.request("par", self.fens, None, opts)
        self.assertTrue(res["done"])
        self.assertEqual(len(made), 3)
        self.assertTrue(all(e.closed for e in made))
        self.assertEqual(sum(e.searches for e in made), 7)
        # Parallel workers use 1 thread each for deterministic linear scaling
        self.assertTrue(all(c["Threads"] == 1 for c in configured))

    def test_interactive_gate_pauses_and_stop_unblocks_background_analyzer(self):
        gate = engine.InteractiveGate()
        made = []
        entered_wait = threading.Event()
        orig_wait = gate.wait_if_busy

        def tracked_wait(stopped=None, tick=0.05):
            entered_wait.set()
            return orig_wait(stopped, tick=0.01)

        gate.wait_if_busy = tracked_wait

        def open_engine(_p):
            made.append(GatedEngine())
            return made[-1]

        evals = engine.EvalStore(self.store)
        self.addCleanup(evals.close)
        analyzer = engine.GameAnalyzer(evals, open_engine=open_engine, interactive=gate)
        with gate.busy():
            analyzer.request("g1", self.fens[:3], "sf")
            self.assertTrue(entered_wait.wait(2.0))
            # While interactive is busy, worker hasn't even opened or searched an engine yet
            self.assertEqual(len(made), 0)
        self._join(analyzer)
        self.assertEqual(sum(e.searches for e in made), 3)

        # Stopping while InteractiveGate is held unblocks promptly without deadlock
        entered_wait.clear()
        with gate.busy():
            analyzer.request("g2", self.fens[3:6], "sf")
            self.assertTrue(entered_wait.wait(2.0))
            self.assertTrue(analyzer.stop("g2", wait=2.0))
            self.assertFalse(analyzer.running())

    def test_forced_single_legal_move_propagates_child_eval_without_searching(self):
        # White king on a1 in check from Black rook on a8, with h2 rook cutting off rank 2 -> only Kb1 is legal
        forced_fen = "r6k/8/8/8/8/8/7r/K7 w - - 0 1"
        board = chess.Board(forced_fen)
        only = next(iter(board.legal_moves))
        board.push(only)
        child_fen = board.fen()

        evals = engine.EvalStore(self.store)
        self.addCleanup(evals.close)
        evals.put(child_fen, {"cp": -500, "mate": None, "depth": 18, "pv": [{"uci": "a8a7", "san": "Ra7"}]})
        analyzer, made = self._analyzer()
        analyzer.evals = evals
        analyzer.request("forced", [forced_fen, child_fen], "sf")
        self._join(analyzer)
        self.assertEqual(len(made), 0)  # derived directly from child without opening an engine
        res = analyzer.request("forced", [forced_fen, child_fen], None)
        self.assertTrue(res["done"])
        self.assertEqual(res["evals"][0]["cp"], -500)
        self.assertEqual(res["evals"][0]["pv"][0]["uci"], only.uci())

    def test_forced_chain_orders_child_first_and_verifies_continuity(self):
        # White Ka1 checked by Ra8 & Rh2 -> only legal move is Kb1 (a1b1)
        forced0 = "r6k/8/8/8/8/8/7r/K7 w - - 0 1"
        b0 = chess.Board(forced0)
        mv0 = next(iter(b0.legal_moves))
        b0.push(mv0)
        child0 = b0.fen()

        # Both plies uncached with 1 worker: chunk_size=4 reverses [0, 1] -> [1, 0], so ply 1 is searched
        # and ply 0 is propagated for free (only 1 search total instead of 2!).
        analyzer, made = self._analyzer()
        analyzer.request("chain", [forced0, child0], "sf")
        self._join(analyzer)
        self.assertEqual(made[0].searches, 1)
        res = analyzer.request("chain", [forced0, child0], None)
        self.assertEqual(res["evals"][0]["cp"], res["evals"][1]["cp"])
        self.assertEqual(res["evals"][0]["pv"][0]["uci"], mv0.uci())

        # Non-consecutive FEN after a forced move must NOT propagate an unrelated position's eval
        unrelated = chess.STARTING_FEN
        evals2 = engine.EvalStore(None)
        evals2.put(unrelated, {"cp": 123, "mate": None, "depth": 18, "pv": [{"uci": "e2e4", "san": "e4"}]})
        analyzer2, made2 = self._analyzer()
        analyzer2.evals = evals2
        analyzer2.request("disjoint", [forced0, unrelated], "sf")
        self._join(analyzer2)
        self.assertEqual(made2[0].searches, 1)
        self.assertNotEqual(analyzer2.request("disjoint", [forced0, unrelated], None)["evals"][0]["cp"], 123)

    def test_clean_batch_workers_handles_zero_negative_bool_and_bounds(self):
        self.assertEqual(engine.clean_batch_workers(0), engine.DEFAULT_BATCH_WORKERS)
        self.assertEqual(engine.clean_batch_workers(-3), engine.DEFAULT_BATCH_WORKERS)
        self.assertEqual(engine.clean_batch_workers(True), engine.DEFAULT_BATCH_WORKERS)
        self.assertEqual(engine.clean_batch_workers("bad"), engine.DEFAULT_BATCH_WORKERS)
        self.assertEqual(engine.clean_batch_workers(999), engine.MAX_THREADS)
        self.assertEqual(engine.clean_batch_workers(1), 1)


class TestEvalStore(unittest.TestCase):
    A, B = chess.STARTING_FEN, "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = os.path.join(self.tmp.name, "e.sqlite3")

    def test_the_deeper_one_stays(self):
        store = engine.EvalStore(self.path)
        self.addCleanup(store.close)
        key = engine.eval_key(self.A)
        store.put(self.A, {"cp": 10, "mate": None})
        store.put(self.A, {"cp": 20, "mate": None, "pv": [], "depth": 20})
        store.put(self.A, {"cp": 30, "mate": None, "pv": [], "depth": 15})
        store.put(self.A, {"cp": 40, "mate": None})
        again = engine.EvalStore(self.path)
        self.addCleanup(again.close)
        self.assertEqual(again.get([self.A, self.B]),
                         {key: {"cp": 20, "mate": None, "pv": [], "depth": 20}})
        # From a timed search: still shown, and replaced by the first one to a depth
        store.put(self.B, {"cp": 5, "mate": None, "pv": [], "depth": 31, "seconds": 0.65})
        self.assertEqual([ev["depth"] for ev in again.get([self.B]).values()], [0])
        store.put(self.B, {"cp": 6, "mate": None, "pv": [], "depth": 18})
        self.assertEqual([ev["cp"] for ev in again.get([self.B]).values()], [6])
        # The move counters don't matter
        self.assertIn(key, again.get([self.A.replace(" 0 1", " 6 9")]))

    def test_a_file_that_cannot_be_used(self):
        with open(self.path, "wb") as f:
            f.write(b"not a database" * 100)
        store = engine.EvalStore(self.path)
        self.addCleanup(store.close)
        store.put(self.A, {"cp": 10, "mate": None})
        self.assertEqual(len(store.get([self.A])), 1)
        with open(os.path.join(self.tmp.name, "app.log"), encoding="utf-8") as f:   # beside the file, not in data/
            self.assertEqual(len(f.readlines()), 1)

    def test_what_was_saved_by_game_is_taken_over(self):
        old = os.path.join(self.tmp.name, "game_analysis.json")
        evals = [{"cp": 10, "mate": None}, {"cp": -20, "mate": None}]
        with open(old, "w", encoding="utf-8") as f:
            json.dump({"here": {"evals": evals}, "gone": {"evals": evals}, "changed": {"evals": evals[:1]}}, f)
        store = engine.EvalStore(self.path)
        self.addCleanup(store.close)
        store.adopt(old, lambda g: None if g == "gone" else [self.A, self.B])
        self.assertEqual(store.get([self.A, self.B]), dict(zip(map(engine.eval_key, (self.A, self.B)), evals, strict=True)))
        with open(old, encoding="utf-8") as f:
            self.assertEqual(list(json.load(f)), ["gone"])
        store.adopt(old, lambda g: [self.A, self.B])
        self.assertFalse(os.path.exists(old))
        store.adopt(old, lambda g: None)

    def test_in_memory_all_batch_chunking_and_same_batch_dedup(self):
        mem = engine.EvalStore(None)
        mem.put_all([
            (self.A, {"cp": 10, "mate": None, "pv": [], "depth": 14}),
            (self.A, {"cp": 25, "mate": None, "pv": [], "depth": 20}),
            (self.A, {"cp": 30, "mate": None, "pv": [], "depth": 12}),
        ])
        self.assertEqual(mem.all(), {engine.eval_key(self.A): {"cp": 25, "mate": None, "pv": [], "depth": 20}})

        # More than 500 genuinely distinct keys exercises SQLite IN-clause chunking
        def rank_with(piece, col):
            return (f"{col}" if col else "") + piece + (f"{7 - col}" if col < 7 else "")

        store = engine.EvalStore(self.path)
        self.addCleanup(store.close)
        fens = [
            f"8/8/8/8/8/{rank_with('p', i // 64)}/{rank_with('k', (i // 8) % 8)}/{rank_with('K', i % 8)} w - - 0 1"
            for i in range(520)
        ]
        self.assertEqual(len({engine.eval_key(f) for f in fens}), 520)
        store.put_all([(f, {"cp": idx, "mate": None, "pv": [], "depth": 16}) for idx, f in enumerate(fens)])
        got = store.get(fens)
        self.assertEqual(len(got), 520)
        self.assertEqual(len(store.all()), 520)

    def test_adopt_skips_over_entries_and_ignores_corrupt_json(self):
        old = os.path.join(self.tmp.name, "game_analysis.json")
        with open(old, "w", encoding="utf-8") as f:
            json.dump({"g": {"evals": [{"cp": 10, "mate": None}, {"cp": 100000, "mate": None, "over": "1-0"}]}}, f)
        store = engine.EvalStore(self.path)
        self.addCleanup(store.close)
        store.adopt(old, lambda _g: [self.A, self.B])
        self.assertIn(engine.eval_key(self.A), store.get([self.A, self.B]))
        self.assertNotIn(engine.eval_key(self.B), store.get([self.A, self.B]))

        bad = os.path.join(self.tmp.name, "corrupt.json")
        with open(bad, "w", encoding="utf-8") as f:
            f.write("{not json")
        store.adopt(bad, lambda _g: [self.A])
        self.assertTrue(os.path.exists(bad))

    def test_persistent_connection_reuses_handle_and_survives_close_reopen(self):
        store = engine.EvalStore(self.path)
        self.addCleanup(store.close)
        store.put(self.A, {"cp": 15, "mate": None, "pv": [], "depth": 18})
        db1 = store._db
        self.assertIsNotNone(db1)
        store.put(self.B, {"cp": -12, "mate": None, "pv": [], "depth": 18})
        self.assertIs(store._db, db1)  # single persistent connection reused
        store.close()
        self.assertIsNone(store._db)
        # Reopening on next get/put works seamlessly
        self.assertEqual(store.get([self.A, self.B])[engine.eval_key(self.B)]["cp"], -12)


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
            evals = engine.EvalStore(os.path.join(tmp, "a.sqlite3"))
            analyzer = engine.GameAnalyzer(evals, open_engine=open_engine)
            try:
                quick = engine.Options(depth=12)
                fens = _scholars_mate_fens()
                analyzer.request("done", fens, engine.DETECTED_ENGINE, quick)
                analyzer._job["thread"].join(30)
                res = analyzer.request("done", fens, engine.DETECTED_ENGINE, quick)
                self.assertTrue(res["done"])
                self.assertEqual((res["evals"][6]["mate"], res["evals"][6]["pv"][0]["san"]), (1, "Qxf7#"))
                self.assertEqual(res["evals"][7]["over"], "1-0")

                # Stopped part way (as when the app closes): the process is gone too
                # in the middle of a search that would take minutes
                analyzer.request("stopped", fens, engine.DETECTED_ENGINE, depth=50)
                time.sleep(0.5)
                began = time.monotonic()
                self.assertTrue(analyzer.stop(wait=10))
                self.assertLess(time.monotonic() - began, 8)  # also on a busy computer
                self.assertFalse(analyzer.running())
                self.assertEqual(len(engines), 2)
                for eng in engines:
                    self.assertTrue(eng.protocol.returncode.done())
            finally:
                evals.close()

    def test_closing_the_grader_ends_a_long_check(self):
        engines, out = [], []

        def open_engine(path):
            engines.append(engine._open_engine(path))
            return engines[-1]

        grader = engine.Grader(open_engine)
        checking = threading.Thread(target=lambda: out.append(
            grader.grade(engine.DETECTED_ENGINE, START, "a2a3", "e2e4", engine.Options(check_depth=50))))
        checking.start()
        time.sleep(1)
        grader.close()
        checking.join(5)
        self.assertFalse(checking.is_alive())
        self.assertFalse(out[0]["available"])
        self.assertTrue(engines[0].protocol.returncode.done())


class FakeSearch:
    """Stands in for SimpleAnalysisResult: one level deeper every time it's looked at."""

    def __init__(self, eng, board, limit, multipv):
        self.eng, self.board, self.moves = eng, board, list(board.legal_moves)[:multipv]
        self.ends_at = limit.depth
        self.depth, self.news, self.stopped = 0, 0, False

    def would_block(self):
        self.news = (self.news + 1) % 2
        return self.news == 0

    def next(self):
        if self.eng.dies_at is not None and self.depth >= self.eng.dies_at:
            raise chess.engine.EngineTerminatedError("crashed")
        if self.depth >= self.ends_at:
            return None
        self.depth += 1
        return {"depth": self.depth}

    @property
    def multipv(self):
        if not self.depth:
            return [{}]
        return [{"depth": self.depth, "pv": [m], "score": chess.engine.PovScore(chess.engine.Cp(30), self.board.turn)}
                for m in self.moves]

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.stopped = True


class FakeLive(FakeEngine):
    def __init__(self, dies_at=None):
        super().__init__({})
        self.id = {"name": "Stockfish 99"}
        self.dies_at, self.searches = dies_at, []

    def analysis(self, board, limit, multipv=None):
        self.searches.append(FakeSearch(self, board, limit, multipv))
        return self.searches[-1]


class TestLiveEngine(unittest.TestCase):
    def make(self, idle_stop=60, warm_idle=0.0, **kwargs):
        self.engines = []

        def open_engine(path):
            # Never two at once
            self.assertTrue(all(e.closed for e in self.engines))
            self.engines.append(FakeLive(**kwargs))
            return self.engines[-1]
        live = engine.LiveEngine(open_engine, idle_stop=idle_stop, warm_idle=warm_idle)
        self.addCleanup(live.stop, wait=5)
        return live

    def until(self, check, seconds=5):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if out := check():
                return out
            time.sleep(0.02)
        self.fail("It never happened")

    def assertAllClosed(self, live):
        self.until(lambda: not live.running())
        self.assertTrue(self.engines and all(e.quit_called and e.closed for e in self.engines))
        self.assertTrue(all(s.stopped for e in self.engines for s in e.searches))

    def after(self, *sans):
        board = chess.Board()
        for san in sans:
            board.push_san(san)
        return board.fen()

    def test_follows_the_board_in_one_process_until_stopped(self):
        live = self.make()
        self.assertEqual(live.request("a", START, "sf", start=True)["lines"], [])
        deep = self.until(lambda: (r := live.request("a", START, "sf"))["depth"] > 2 and r)
        self.assertEqual((deep["name"], deep["done"], len(deep["lines"])), ("Stockfish 99", False, engine.LIVE_LINES))
        self.assertEqual((deep["lines"][0]["cp"], deep["lines"][0]["pv"][0]["san"]), (30, "Nh3"))
        # Black to move: still White's evaluation
        live.request("a", self.after("e4"), "sf", start=True)
        black = self.until(lambda: (r := live.request("a", self.after("e4"), "sf"))["lines"] and r)
        self.assertEqual(black["lines"][0]["cp"], -30)
        # Back again: what was found is still there
        self.assertGreaterEqual(live.request("a", START, "sf", start=True)["depth"], deep["depth"])
        self.assertTrue(live.stop("a", wait=5))
        self.assertEqual(len(self.engines), 1)
        self.assertAllClosed(live)

    def test_a_late_question_starts_nothing(self):
        live = self.make()
        live.request("a", START, "sf", start=True)
        self.until(lambda: self.engines)
        live.stop("a", wait=5)
        self.assertTrue(live.request("a", START, "sf")["stopped"])
        self.assertFalse(live.running())
        self.assertAllClosed(live)

    def test_closes_at_its_depth_and_keeps_the_result(self):
        live, four = self.make(), engine.Options(live_depth=4)
        live.request("a", START, "sf", four, start=True)
        found = self.until(lambda: (r := live.request("a", START, "sf", four))["done"] and r)
        self.assertEqual((found["depth"], found["target"], len(found["lines"])), (4, 4, 3))
        self.assertAllClosed(live)
        self.assertTrue(live.request("a", START, "sf", four, start=True)["done"])
        self.assertFalse(live.running())
        # A deeper setting carries on from there
        six = engine.Options(live_depth=6)
        self.assertFalse(live.request("a", START, "sf", six, start=True)["done"])
        self.until(lambda: live.request("a", START, "sf", six)["done"])
        self.assertEqual(live.request("a", START, "sf", six)["depth"], 6)

    def test_stays_warm_after_reaching_depth_reusing_process_and_fen4_cache(self):
        live = self.make(warm_idle=5.0)
        four = engine.Options(live_depth=4)
        live.request("a", START, "sf", four, start=True)
        self.until(lambda: live.request("a", START, "sf", four)["done"])
        # Process stays warm (not closed yet) after reaching live_depth
        self.assertTrue(live.running())
        self.assertEqual(len(self.engines), 1)
        self.assertFalse(self.engines[0].closed)
        # Same position with different move counters hits the fen4 cache
        self.assertTrue(live.request("a", START.replace(" 0 1", " 2 5"), "sf", four, start=True)["done"])
        # Stepping to a new position reuses the exact same warm engine process
        e4 = self.after("e4")
        live.request("a", e4, "sf", four, start=True)
        self.until(lambda: live.request("a", e4, "sf", four)["done"])
        self.assertEqual(len(self.engines), 1)
        # Explicit stop closes the warm process immediately
        self.assertTrue(live.stop("a", wait=5))
        self.assertAllClosed(live)

        # Short warm_idle closes the idle engine automatically without explicit stop
        live2 = self.make(warm_idle=0.05)
        live2.request("a", START, "sf", four, start=True)
        self.until(lambda: live2.request("a", START, "sf", four)["done"])
        self.assertAllClosed(live2)

    def test_live_lines_and_syzygy_path_options(self):
        with tempfile.TemporaryDirectory() as tb_dir:
            live = self.make(warm_idle=0.0)
            one = engine.Options(live_depth=4, live_lines=1, syzygy_path=tb_dir)
            live.request("a", START, "sf", one, start=True)
            found = self.until(lambda: (r := live.request("a", START, "sf", one))["done"] and r)
            self.assertEqual(len(found["lines"]), 1)
            self.assertEqual(self.engines[0].options.get("SyzygyPath"), tb_dir)

    def test_other_client_stop_does_not_kill_warm_idle_engine_and_hash_reconfigures(self):
        live = self.make(warm_idle=5.0)
        four = engine.Options(live_depth=4, threads=4)
        live.request("a", START, "sf", four, start=True)
        self.until(lambda: live.request("a", START, "sf", four)["done"])
        self.assertTrue(live.running())
        # Client "b" polling a cached done position with start=False must NOT steal warm-idle ownership
        cached = live.request("b", START, "sf", four, start=False)
        self.assertTrue(cached["done"])
        # Client "b" stopping still must NOT kill client "a"'s warm-idle process
        self.assertFalse(live.stop("b"))
        self.assertTrue(live.running())
        # Raising live_depth into a larger hash tier restarts with the new Hash size
        deep = engine.Options(live_depth=24, threads=4)
        live.request("a", self.after("e4"), "sf", deep, start=True)
        self.until(lambda: len(self.engines) == 2)
        self.assertEqual(self.engines[0].options["Hash"], 128)
        self.assertEqual(self.engines[1].options["Hash"], 512)
        live.stop("a", wait=5)
        self.assertAllClosed(live)

    def test_closes_when_nobody_asks(self):
        live = self.make(idle_stop=0.3)
        live.request("a", START, "sf", start=True)
        self.assertAllClosed(live)

    def test_two_windows_share_one_engine(self):
        live = self.make()
        there = self.after("d4")
        live.request("a", START, "sf", start=True)
        self.assertTrue(live.request("b", there, "sf")["elsewhere"])    # only asking doesn't take it
        self.assertNotIn("elsewhere", live.request("b", there, "sf", start=True))
        self.assertTrue(live.request("a", START, "sf")["elsewhere"])
        self.assertFalse(live.stop("a"))                                # nor can it be stopped from there
        self.until(lambda: live.request("b", there, "sf")["lines"])
        live.stop("b", wait=5)
        self.assertEqual(len(self.engines), 1)
        self.assertAllClosed(live)

    def test_new_settings_open_a_new_engine(self):
        live = self.make()
        live.request("a", START, "sf", engine.Options(threads=1), start=True)
        self.until(lambda: self.engines and self.engines[0].searches)
        live.request("a", self.after("e4"), "other", engine.Options(threads=1), start=True)
        self.until(lambda: len(self.engines) == 2)
        live.stop(wait=5)
        self.assertAllClosed(live)

    def test_a_crash_is_reported_and_tried_again_only_when_asked(self):
        live = self.make(dies_at=1)
        live.request("a", START, "sf", start=True)
        broken = self.until(lambda: (r := live.request("a", START, "sf")).get("error") and r)
        self.assertEqual((broken["available"], "crashed" in broken["error"]), (False, True))
        self.assertFalse(live.running())
        self.assertTrue(self.engines[0].closed)
        self.assertEqual(len(self.engines), 1)
        live.request("a", START, "sf", start=True)
        self.until(lambda: len(self.engines) == 2)

    def test_no_engine_a_finished_game_and_bad_positions(self):
        live = self.make()
        self.assertFalse(live.request("a", START, None, start=True)["available"])
        mate = live.request("a", self.after("f3", "e5", "g4", "Qh4"), "sf", start=True)
        self.assertEqual((mate["over"], mate["done"], mate["lines"]), ("0-1", True, []))
        for bad in ("", None, "8/8/8/8/8/8/8/8 w - - 0 1"):
            with self.assertRaises(ValueError):
                live.request("a", bad, "sf", start=True)
        self.assertEqual(self.engines, [])

    def test_saves_deep_enough_result_to_eval_store_and_skips_shallow(self):
        evals = engine.EvalStore(None)
        engines = []

        def open_engine(_path):
            engines.append(FakeLive())
            return engines[-1]

        live = engine.LiveEngine(open_engine, idle_stop=60, evals=evals)
        self.addCleanup(live.stop, wait=5)
        # Below LIVE_SAVED_DEPTH (12): not saved to EvalStore
        shallow = engine.Options(live_depth=engine.LIVE_SAVED_DEPTH - 2)
        live.request("a", START, "sf", shallow, start=True)
        self.until(lambda: live.request("a", START, "sf", shallow)["done"])
        self.assertEqual(evals.get([START]), {})

        # At or above LIVE_SAVED_DEPTH: saved to EvalStore
        deep = engine.Options(live_depth=engine.LIVE_SAVED_DEPTH)
        live.request("a", START, "sf", deep, start=True)
        self.until(lambda: live.request("a", START, "sf", deep)["done"])
        saved = evals.get([START]).get(engine.eval_key(START))
        self.assertIsNotNone(saved)
        self.assertEqual(saved["depth"], engine.LIVE_SAVED_DEPTH)
        self.assertTrue(saved["pv"])

    def test_same_fen_takeover_stalemate_stop_and_open_failure(self):
        live = self.make()
        live.request("a", START, "sf", start=True)
        self.until(lambda: live.request("a", START, "sf")["lines"])
        # Client b takes over the exact same FEN without spawning a second engine
        res = live.request("b", START, "sf", start=True)
        self.assertNotIn("elsewhere", res)
        self.assertTrue(live.request("a", START, "sf")["elsewhere"])
        self.assertEqual(len(self.engines), 1)

        # Requesting a stalemate position stops the active search cleanly
        stalemate = "7k/5Q2/6K1/8/8/8/8/8 b - - 0 1"
        over = live.request("b", stalemate, "sf", start=True)
        self.assertEqual((over["over"], over["done"]), ("1/2-1/2", True))
        self.assertAllClosed(live)

        # Open-time failure reports unavailable
        failing = engine.LiveEngine(lambda _p: (_ for _ in ()).throw(OSError("exec failed")))
        self.addCleanup(failing.stop, wait=5)
        failing.request("a", START, "sf", start=True)
        err = self.until(lambda: (r := failing.request("a", START, "sf")).get("error") and r)
        self.assertFalse(err["available"])
        self.assertIn("exec failed", err["error"])

    def test_live_kept_evicts_oldest_positions(self):
        with mock.patch.object(engine, "LIVE_KEPT", 2):
            live = self.make()
            four = engine.Options(live_depth=4)
            fens = [START, self.after("e4"), self.after("d4")]
            for fen in fens:
                live.request("a", fen, "sf", four, start=True)
                self.until(lambda f=fen: live.request("a", f, "sf", four)["done"])
            self.assertEqual(len(live._found), 2)

    def test_deeper_search_interrupted_preserves_prior_done_depth(self):
        live = self.make()
        four = engine.Options(live_depth=4)
        live.request("a", START, "sf", four, start=True)
        self.until(lambda: live.request("a", START, "sf", four)["done"])
        # Ask for depth 20 and wait until depth >= 5 so _keep() actually runs with done=0
        twenty = engine.Options(live_depth=20)
        live.request("a", START, "sf", twenty, start=True)
        self.until(lambda: live.request("a", START, "sf", twenty)["depth"] >= 5)
        live.stop("a", wait=5)
        key = ("sf", engine.eval_key(START), engine.LIVE_LINES, "")
        self.assertLess(live._found[key]["depth"], 20)
        # Returning to depth 4 must still see the position as done (done=4 was not wiped to 0)
        res = live.request("a", START, "sf", four, start=True)
        self.assertTrue(res["done"])
        self.assertFalse(live.running())


if __name__ == "__main__":
    unittest.main()
