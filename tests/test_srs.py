"""Tests for srs.py: FSRS-5 scheduling, graceful lapses, overdue recall, retention tuning,
legacy Leitner migration, and progress recovery."""
import datetime
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import common
import exercises
import srs


class TestFSRS(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.prog_path = os.path.join(self.tmp.name, "progress.json")
        # Disable fuzz in deterministic unit tests so interval math is exact
        self.prog = srs.Progress(self.prog_path, enable_fuzz=False)

    def tearDown(self):
        self.tmp.cleanup()

    def test_recent_form_reads_the_last_three_ratings(self):
        for form, cases in {
            "struggling": [[1], [3, 3, 1], [3, 3, 3, 2, 2], [1, 3, 2], [2, 2]],
            "settling": [[], [3], [2], [3, 3], [1, 3], [3, 3, 2], [1, 3, 3]],
            "steady": [[3, 3, 3], [1, 1, 3, 4, 3]],
        }.items():
            for ratings in cases:
                self.assertEqual(srs.recent_form(ratings), form, ratings)

    def test_first_solve_good_vs_hard_and_progression(self):
        t0 = 1_700_000_000.0
        # Clean solve on new card -> Good (~3.17d stability -> 3d interval at 90% retention)
        s1, d1, due1 = self.prog.record("ex1", solved=True, hinted=False, now=t0)
        self.assertAlmostEqual(s1, srs.DEFAULT_FSRS_WEIGHTS[2], places=4)
        self.assertGreaterEqual(d1, 1.0)
        self.assertLessEqual(d1, 10.0)
        ivl1 = (due1 - t0) / srs.DAY
        self.assertAlmostEqual(ivl1, 3.0)
        self.assertEqual(self.prog.state("ex1", now=t0 + 100), "later")
        self.assertEqual(self.prog.state("ex1", now=due1 + 1), "due")

        # Solving when due grows stability significantly
        s2, d2, due2 = self.prog.record("ex1", solved=True, hinted=False, now=due1)
        self.assertGreater(s2, s1 * 2.0)
        self.assertGreater((due2 - due1) / srs.DAY, ivl1)

        # Hinted solve on move 1 -> Hard (smaller initial stability & higher difficulty than Good)
        sh, dh, dueh = self.prog.record("ex2", solved=True, hinted=True, now=t0)
        self.assertLess(sh, s1)
        self.assertGreater(dh, d1)
        self.assertAlmostEqual((dueh - t0) / srs.DAY, 1.0)

    def test_graceful_lapse_on_mature_card_and_relearn(self):
        t0 = 1_700_000_000.0
        # Build up a mature card over several due solves
        t = t0
        for _ in range(4):
            s, d, due = self.prog.record("mature", solved=True, now=t)
            t = due
        self.assertGreater(s, 30.0)
        self.assertTrue(self.prog.is_mastered("mature"))

        # Lapse on a mature card: stability drops gracefully (NOT nuked to 0.4d!)
        # and returns after relearn_minutes
        s_lapse, d_lapse, due_lapse = self.prog.record("mature", solved=False, now=t)
        self.assertLess(s_lapse, s)
        self.assertGreater(s_lapse, 2.0)
        self.assertGreater(d_lapse, d)
        self.assertEqual(self.prog.lapses("mature"), 1)
        self.assertEqual(self.prog.status("mature"), "failed")
        self.assertAlmostEqual(due_lapse, t + self.prog.relearn_minutes * 60)

        # Retire / persist / unretire
        self.prog.retire("mature", now=t)
        self.assertEqual(self.prog.state("mature", now=t), "retired")
        reloaded = srs.Progress(self.prog_path, enable_fuzz=False)
        self.assertEqual(reloaded.state("mature", now=t), "retired")
        self.assertTrue(reloaded.unretire("mature"))
        self.assertEqual(reloaded.state("mature", now=due_lapse + 1), "due")

    def test_only_reviews_on_one_study_day_count_as_the_same_day(self):
        self.prog.day_hour = 4

        def at(day, hour, minute=0):
            return datetime.datetime(2026, 5, day, hour, minute).timestamp()

        def stability_after(first, then, rating=srs.GOOD):
            """Of a card found hard at `first`, and seen again at `then`."""
            self.prog.data.clear()
            self.prog.record("x", rating=srs.HARD, now=first)
            return self.prog.record("x", rating=rating, now=then)[0]
        start, difficulty = srs.init_stability(srs.HARD), srs.init_difficulty(srs.HARD)
        same_day = srs.short_term_stability(start, srs.GOOD)
        self.assertAlmostEqual(stability_after(at(1, 9), at(1, 22)), same_day, 3)
        self.assertAlmostEqual(stability_after(at(1, 9), at(2, 3, 59)), same_day, 3)   # past midnight, before 04:00

        # The next morning it is a review like any other, for the 13 hours that went by
        remembered = srs.retrievability(13 / 24, start)
        overnight = stability_after(at(1, 20), at(2, 9))
        self.assertAlmostEqual(overnight, srs.next_recall_stability(difficulty, start, remembered, srs.GOOD), 3)
        self.assertGreater(overnight, same_day)
        self.assertAlmostEqual(stability_after(at(1, 20), at(2, 9), srs.AGAIN),
                               srs.next_forget_stability(difficulty, start, remembered), 3)
        # And minutes on either side of 04:00 are worth next to nothing
        self.assertLess(stability_after(at(2, 3, 55), at(2, 4, 5)), start * 1.05)

    def test_overdue_recall_rewards_stronger_stability(self):
        t0 = 1_700_000_000.0
        _, _, due_a = self.prog.record("ontime", solved=True, now=t0)
        _, _, due_b = self.prog.record("overdue", solved=True, now=t0)

        s_ontime, _, _ = self.prog.record("ontime", solved=True, now=due_a)
        s_overdue, _, _ = self.prog.record("overdue", solved=True, now=due_b + 10 * srs.DAY)
        self.assertGreater(s_overdue, s_ontime)

    def test_retention_and_max_interval_settings(self):
        t0 = 1_700_000_000.0
        self.prog.configure(retention=0.95, max_interval=60, relearn_minutes=5)
        s_hi, _, due_hi = self.prog.record("c1", solved=True, now=t0)
        ivl_hi = (due_hi - t0) / srs.DAY

        self.prog.configure(retention=0.80, max_interval=60, relearn_minutes=5)
        s_lo, _, due_lo = self.prog.record("c2", solved=True, now=t0)
        ivl_lo = (due_lo - t0) / srs.DAY
        self.assertLess(ivl_hi, ivl_lo)

        # Verify custom relearn_minutes is used on miss
        _, _, due_miss = self.prog.record("c3", solved=False, now=t0)
        self.assertAlmostEqual(due_miss, t0 + 5 * 60)

    def test_legacy_leitner_migration(self):
        t0 = 1_700_000_000.0
        legacy = {
            "legacy_card": {
                "attempts": 3,
                "solved": 3,
                "first": t0 - 20 * srs.DAY,
                "last": "solved",
                "seen": t0 - 7 * srs.DAY,
                "level": 3,  # 14-day Leitner level
                "due": t0 + 7 * srs.DAY,
            }
        }
        with open(self.prog_path, "w", encoding="utf-8") as f:
            json.dump(legacy, f)

        migrated = srs.Progress(self.prog_path, enable_fuzz=False)
        self.assertAlmostEqual(migrated.stability("legacy_card"), 14.0)
        self.assertAlmostEqual(migrated.difficulty("legacy_card"), 5.0)
        self.assertEqual(migrated.state("legacy_card", now=t0), "later")

        # Next solve smoothly upgrades entry to FSRS-5 on disk
        s_next, _, _ = migrated.record("legacy_card", solved=True, now=t0 + 7 * srs.DAY)
        self.assertGreater(s_next, 14.0)
        self.assertEqual(migrated.data["legacy_card"]["algo"], "fsrs5")
        self.assertNotIn("level", migrated.data["legacy_card"])

    def test_snapshot_restore_backups_forecast_and_leeches(self):
        pgn = """
[Event "Ch"]
[Site "1"]
[FEN "8/8/8/8/8/4k3/4P3/4K3 w - - 0 1"]
1. Kd1 *

[Event "Ch"]
[Site "2"]
[FEN "8/8/8/8/8/3k4/3P4/3K4 w - - 0 1"]
1. Ke1 *
"""
        exs, _ = exercises.load_pgn_text(pgn, db_name="tactics")
        t0 = 1_700_000_000.0

        # Snapshot before miss on brand-new card -> restore returns it to brand-new
        snap_new = self.prog.snapshot(exs[0].id)
        self.assertIsNone(snap_new)
        self.prog.record(exs[0].id, solved=False, now=t0)
        self.assertEqual(self.prog.lapses(exs[0].id), 1)
        # Rolling daily backup created automatically inside temp backups dir
        self.assertGreaterEqual(len(self.prog.backup_files()), 1)

        self.prog.restore(exs[0].id, snap_new)
        self.assertIsNone(self.prog.status(exs[0].id))
        self.assertEqual(self.prog.lapses(exs[0].id), 0)

        # Build stats: exs[0] solved cleanly, exs[1] lapsed twice (leech!)
        self.prog.record(exs[0].id, solved=True, now=t0)
        self.prog.record(exs[1].id, solved=False, now=t0)
        self.prog.record(exs[1].id, solved=False, now=t0 + 600)
        self.assertTrue(self.prog.is_leech(exs[1].id))

        # Forecast defaults to 21 days and includes both scheduled cards
        fc = self.prog.forecast(exs, now=t0 + 700)
        self.assertEqual(len(fc), 21)
        self.assertEqual(sum(d["count"] for d in fc), 2)

        # Per-book stats reports attempts, lapses, accuracy
        bstats = self.prog.book_stats(exs, now=t0 + 700)
        self.assertEqual(len(bstats), 1)
        self.assertEqual(bstats[0]["attempts"], 3)
        self.assertEqual(bstats[0]["passed"], 1)
        self.assertEqual(bstats[0]["lapses"], 2)

    def test_review_log_undo_and_activity_streaks(self):
        t_day3 = 1_700_200_000.0
        t_day2 = t_day3 - srs.DAY
        t_day1 = t_day3 - 2 * srs.DAY

        # Record 3 consecutive days -> 3-day streak
        self.prog.record("c1", solved=True, now=t_day1)
        self.prog.record("c2", solved=True, now=t_day2)
        self.prog.record("c3", solved=False, now=t_day3)

        events = self.prog.read_review_log()
        self.assertEqual(len(events), 3)
        self.assertEqual(events[-1]["id"], "c3")
        self.assertFalse(events[-1]["passed"])

        cal = self.prog.activity_calendar(weeks=8, now=t_day3)
        self.assertEqual(cal["current_streak"], 3)
        self.assertEqual(cal["longest_streak"], 3)
        self.assertTrue(cal["studied_today"])
        self.assertEqual(cal["today_count"], 1)
        self.assertEqual(len(cal["weeks"]), 8)

        # Undoing c3 removes its trailing log line cleanly
        snap = None
        self.prog.restore("c3", snap)
        self.assertTrue(self.prog.undo_last_log("c3"))
        self.assertEqual(len(self.prog.read_review_log()), 2)
        # Streak still 2 (active up through yesterday) even with 0 reviews today
        cal2 = self.prog.activity_calendar(weeks=8, now=t_day3)
        self.assertEqual(cal2["current_streak"], 2)
        self.assertFalse(cal2["studied_today"])
        self.assertEqual(cal2["today_count"], 0)

    def test_shared_review_log_scoped_activity_and_chapter_stats(self):
        import repertoire

        shared_log = os.path.join(self.tmp.name, "shared_review_log.jsonl")
        ex_prog = srs.Progress(
            os.path.join(self.tmp.name, "ex_prog.json"),
            enable_fuzz=False,
            log_path=shared_log,
            kind="exercise",
        )
        op_prog = srs.Progress(
            os.path.join(self.tmp.name, "op_prog.json"),
            enable_fuzz=False,
            log_path=shared_log,
            kind="opening",
        )

        pgn = """
[Event "W1 Ruy"]
[Site "Rep_White"]
[Result "*"]
1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 (3... Nf6 4. d3) 4. Ba4 *
"""
        lines, _ = repertoire.load_repertoire_pgn_text(pgn, db_name="White_Repertoire")
        t_day2 = 1_700_200_000.0
        t_day1 = t_day2 - srs.DAY

        # Day 1: exercise only; Day 2: opening only -> combined streak is 2!
        ex_prog.record("ex_a", solved=True, now=t_day1)
        op_prog.record(lines[0].id, solved=True, now=t_day2)
        op_prog.record(lines[1].id, solved=False, now=t_day2 + 10)

        cal_all = ex_prog.activity_calendar(weeks=4, now=t_day2, kind=None, extra_progress=[op_prog])
        cal_ex = ex_prog.activity_calendar(weeks=4, now=t_day2, kind="exercise")
        cal_op = op_prog.activity_calendar(weeks=4, now=t_day2, kind="opening")

        self.assertEqual(cal_all["current_streak"], 2)
        self.assertEqual(cal_all["today_count"], 2)
        self.assertEqual(cal_ex["today_count"], 0)
        self.assertEqual(cal_ex["current_streak"], 1)
        self.assertEqual(cal_op["today_count"], 2)
        self.assertEqual(cal_op["current_streak"], 1)

        # Verify today's cell in combined calendar carries ex_count / op_count split
        today_cell = next(c for w in cal_all["weeks"] for c in w["days"] if c["today"])
        self.assertEqual(today_cell["ex_count"], 0)
        self.assertEqual(today_cell["op_count"], 2)

        # Finished guess-the-move games count 1 each in the All view and the Games view only, and
        # a games-only day keeps the streak going
        day3 = srs._day(t_day2 + srs.DAY)
        games_by_day = {srs._day(t_day2): 1, day3: 2}
        t_day3 = t_day2 + srs.DAY
        cal_all = ex_prog.activity_calendar(weeks=4, now=t_day3, kind=None, extra_progress=[op_prog],
                                            games_by_day=games_by_day)
        self.assertEqual(cal_all["current_streak"], 3)
        self.assertEqual((cal_all["today_count"], cal_all["today_gm"]), (2, 2))
        self.assertEqual(cal_all["recent_7d_logged"], 3)  # the pass rate counts reviews only
        day2_cell = next(c for w in cal_all["weeks"] for c in w["days"] if c["date"] == srs._day(t_day2))
        self.assertEqual((day2_cell["count"], day2_cell["gm_count"]), (3, 1))
        cal_gm = ex_prog.activity_calendar(weeks=4, now=t_day3, kind="game", games_by_day=games_by_day)
        self.assertEqual((cal_gm["total_reviews"], cal_gm["current_streak"]), (3, 2))
        cal_ex = ex_prog.activity_calendar(weeks=4, now=t_day3, kind="exercise", games_by_day=games_by_day)
        self.assertEqual(cal_ex["total_reviews"], 1)

        # Per-chapter stats groups both lines under W1 Ruy
        cstats = op_prog.chapter_stats(lines, now=t_day2 + 20)
        self.assertEqual(len(cstats), 1)
        self.assertEqual(cstats[0]["chapter"], "W1 Ruy")
        self.assertEqual(cstats[0]["side"], "White")
        self.assertEqual(cstats[0]["total"], 2)
        self.assertEqual(cstats[0]["attempts"], 2)
        self.assertEqual(cstats[0]["passed"], 1)
        self.assertEqual(cstats[0]["lapses"], 1)


class TestCorruptProgressRecovery(unittest.TestCase):
    """A damaged progress file must never be silently replaced by near-empty data."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmp.name, "drill_progress.json")
        self.log = os.path.join(self.tmp.name, "review_log.jsonl")

    def tearDown(self):
        self.tmp.cleanup()

    def _write_corrupt(self):
        with open(self.path, "w", encoding="utf-8") as f:
            f.write('{"x:1": {"last": "solved", "stability": 30, TRUNCATED')

    def _quarantined(self):
        return [f for f in os.listdir(self.tmp.name) if ".corrupt-" in f]

    def test_missing_file_is_a_clean_start(self):
        prog = srs.Progress(self.path, log_path=self.log)
        self.assertEqual(prog.data, {})
        self.assertIsNone(prog.load_warning)

    def test_corrupt_file_is_quarantined_and_newest_backup_restored(self):
        bdir = os.path.join(self.tmp.name, "backups")
        os.makedirs(bdir)
        older = {"old:1": {"last": "solved", "attempts": 1}}
        newer = {"old:1": {"last": "solved", "attempts": 2}, "old:2": {"last": "failed", "attempts": 1}}
        with open(os.path.join(bdir, "drill_progress_2026-12-01.json"), "w", encoding="utf-8") as f:
            json.dump(older, f)
        with open(os.path.join(bdir, "drill_progress_2026-12-02.json"), "w", encoding="utf-8") as f:
            json.dump(newer, f)
        # A corrupt newest backup is skipped in favour of the next valid one
        with open(os.path.join(bdir, "drill_progress_2026-12-03.json"), "w", encoding="utf-8") as f:
            f.write("{not json")
        self._write_corrupt()

        prog = srs.Progress(self.path, log_path=self.log, enable_fuzz=False)
        self.assertEqual(prog.data, newer)
        self.assertEqual(len(self._quarantined()), 1)
        self.assertIn("restored from backup drill_progress_2026-12-02.json", prog.load_warning)

        # Recording a review keeps the restored progress instead of wiping it
        prog.record("new:1", solved=True, now=1_700_000_000.0)
        with open(self.path, encoding="utf-8") as f:
            on_disk = json.load(f)
        self.assertEqual(set(on_disk), {"old:1", "old:2", "new:1"})

    def test_corrupt_file_without_backup_is_kept_aside(self):
        self._write_corrupt()
        prog = srs.Progress(self.path, log_path=self.log)
        self.assertEqual(prog.data, {})
        self.assertIn("no valid backup", prog.load_warning)
        quarantined = self._quarantined()
        self.assertEqual(len(quarantined), 1)
        with open(os.path.join(self.tmp.name, quarantined[0]), encoding="utf-8") as f:
            self.assertIn("TRUNCATED", f.read())

    def test_non_object_json_is_treated_as_corrupt(self):
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump(["not", "a", "dict"], f)
        prog = srs.Progress(self.path, log_path=self.log)
        self.assertEqual(prog.data, {})
        self.assertIn("did not contain a JSON object", prog.load_warning)
        self.assertEqual(len(self._quarantined()), 1)

    def test_summary_reviewed_today_counts_both_due_reviews_and_new_cards(self):
        prog = srs.Progress(self.path, log_path=self.log, enable_fuzz=False)
        exs = [type("Ex", (), {"id": f"e{i}"})() for i in range(4)]
        t_prev = 1_700_000_000.0
        # e0 and e1 were learned 10 days ago and are due today
        prog.record("e0", solved=True, now=t_prev)
        prog.record("e1", solved=True, now=t_prev)
        t_today = t_prev + 10 * srs.DAY

        s0 = prog.summary(exs, now=t_today, new_per_day=2)
        self.assertEqual(s0["reviewed_today"], 0)
        self.assertEqual((s0["due"], s0["new_left"]), (2, 2))

        # Solving a due card increments reviewed_today (even though new_today is still 0)
        prog.record("e0", solved=True, now=t_today)
        s1 = prog.summary(exs, now=t_today, new_per_day=2)
        self.assertEqual(s1["reviewed_today"], 1)
        self.assertEqual(prog.new_today(t_today), 0)

        # Missing a card does not count as solved today
        prog.record("e1", solved=False, now=t_today + 5)
        self.assertEqual(prog.summary(exs, now=t_today + 5, new_per_day=2)["reviewed_today"], 1)

        # Solving a brand-new card increments reviewed_today too
        prog.record("e2", solved=True, now=t_today + 10)
        self.assertEqual(prog.summary(exs, now=t_today + 10, new_per_day=2)["reviewed_today"], 2)

    def test_atomic_write_bytes_cleans_up_temp_on_failure(self):
        target = os.path.join(self.tmp.name, "atomic.json")
        # Persistent PermissionError cleans up temp and fsyncs only once (no write amplification)
        with (
            mock.patch("common.time.sleep"),
            mock.patch("common.os.fsync") as fsync_mock,
            mock.patch("common.os.replace", side_effect=PermissionError("locked")),
        ):
            with self.assertRaises(PermissionError):
                common.atomic_write_bytes(target, b'{"ok": true}')
        self.assertEqual(fsync_mock.call_count, 1)
        leftovers = [n for n in os.listdir(self.tmp.name) if n.endswith(".tmp")]
        self.assertEqual(leftovers, [])

        # Transient PermissionError on replace succeeds on retry without rewriting
        real_replace = os.replace
        calls = [0]

        def flaky_replace(src, dst):
            calls[0] += 1
            if calls[0] == 1:
                raise PermissionError("busy once")
            return real_replace(src, dst)

        with (
            mock.patch("common.time.sleep"),
            mock.patch("common.os.fsync") as fsync_mock2,
            mock.patch("common.os.replace", side_effect=flaky_replace),
        ):
            common.atomic_write_bytes(target, b'{"ok": 2}')
        self.assertEqual(fsync_mock2.call_count, 1)
        self.assertEqual(calls[0], 2)
        with open(target, "rb") as f:
            self.assertEqual(f.read(), b'{"ok": 2}')


if __name__ == "__main__":
    unittest.main()
