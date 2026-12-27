import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import lichess
import training


class RecoveryTests(unittest.TestCase):
    def test_interrupt_and_analysis_update(self):
        with tempfile.TemporaryDirectory() as folder:
            f = lichess.Fetcher(os.path.join(folder, "games.json"))

            def broken():
                yield {"createdAt": 123, "status": "mate"}
                raise OSError()

            with patch.object(lichess, "game_from_api", return_value={"id": "g", "t": 123}):
                with self.assertRaises(OSError):
                    f._consume(broken(), "me", True)
            self.assertIsNone(f.cache.data["fetched_until"])
            f.cache.add([{"id": "g", "t": 123}])
            f.cache.add([{"id": "g", "t": 123, "analyzed": True}])
            self.assertEqual(len(f.cache.data["games"]), 1)
            self.assertTrue(f.cache.data["games"][0]["analyzed"])

    def test_commit_retry_stale_edit_and_rollback(self):
        import exercises
        import server

        with tempfile.TemporaryDirectory() as folder:

            def start():
                a = server.AppState(
                    settings_path=folder + "/settings.json",
                    progress_path=folder + "/progress.json",
                    sync_state_path=folder + "/state.json",
                )
                a.exercises = exercises.load_pgn_file(str(Path(__file__).parent / "e2e/fixtures/Endgames.pgn"))[0]
                a.exercises_by_id = {x.id: x for x in a.exercises}
                return a

            app = start()
            key = app.exercises[0].id
            req = dict(request_id="request", exercise_id=key, attempt_id="a", version="", study={"moves": 1})
            with patch.object(app.ledger, "persist", side_effect=OSError()):
                with self.assertRaises(OSError):
                    app.record_result(key, True, request=req)
            self.assertFalse(app.ledger.events)
            self.assertFalse(app.progress.attempts(key))
            app.record_result(key, True, request=req)
            app = start()
            app.record_result(key, True, request=req)
            self.assertEqual(app.progress.attempts(key), 1)
            self.assertEqual(len(app.ledger.events), 1)
            self.assertNotIn("session", app.ledger.events[0]["study"])
            self.assertNotIn("sessions", app.ledger.extra)
            with self.assertRaises(ValueError):
                app.record_result(key, True, request={**req, "request_id": "stale"})
            app.record_result(key, False)
            with self.assertRaises(ValueError):
                app.undo_last_record(key, request=dict(exercise_id=key, edit_attempt="a"))

    def test_boundary_and_forecast(self):
        import datetime
        from types import SimpleNamespace

        import srs

        with tempfile.TemporaryDirectory() as folder:
            progress = srs.Progress(os.path.join(folder, "ex.json"), enable_fuzz=False)
            progress.day_hour = 4
            now = datetime.datetime(2026, 12, 1, 23).timestamp()
            _, _, due = progress.record("test", rating=srs.HARD, now=now)
            self.assertEqual(datetime.datetime.fromtimestamp(due), datetime.datetime(2026, 12, 2, 4))
            self.assertEqual(progress.new_today(due - 1), 1)
            self.assertEqual(progress.new_today(due), 0)
            forecast = progress.forecast([SimpleNamespace(id="test")], now=now)
            self.assertEqual([x["count"] for x in forecast[:2]], [0, 1])

    def test_schedule_migration_and_hour_changes(self):
        import json
        from datetime import datetime

        import server

        def stamp(day, hour, minute=0):
            return datetime(2026, 12, day, hour, minute).timestamp()

        with tempfile.TemporaryDirectory() as folder:
            def start():
                return server.AppState(
                    settings_path=folder + "/settings.json", progress_path=folder + "/progress.json",
                    sync_state_path=folder + "/state.json",
                )

            solved = dict(last="solved", seen=stamp(1, 19), due=stamp(4, 16, 12),
                          stability=4.5, difficulty=7.3, attempts=4, lapses=1)
            retry = dict(last="failed", seen=stamp(3, 3, 55), due=stamp(3, 4, 5))
            Path(folder, "progress.json").write_text(json.dumps({"book": solved, "retry": retry}))
            Path(folder, "repertoire_progress.json").write_text(json.dumps({
                "line": {**solved, "due": stamp(5, 2)}, "new": {"retired": True},
            }))
            app = start()
            self.assertEqual(app.progress.data["book"], {**solved, "due": stamp(4, 4)})
            self.assertEqual(app.rep_progress.due("line"), stamp(4, 4))
            self.assertEqual(app.progress.data["retry"], retry)
            app._last_record_undo = {"snapshot": app.progress.snapshot("book")}
            app.update_settings({"training": {"hour": 8}})
            self.assertEqual(app._last_record_undo["snapshot"]["due"], stamp(4, 8))
            self.assertEqual(app.rep_progress.due("line"), stamp(4, 8))
            app = start()
            self.assertEqual(app.progress.due("book"), stamp(4, 8))
            self.assertEqual(app.rep_progress.data["new"], {"retired": True})
            with patch.object(app.ledger, "persist", side_effect=OSError("full")):
                with self.assertRaises(OSError):
                    app.update_settings({"training": {"hour": 1}})
            self.assertEqual(app.progress.day_hour, 8)
            self.assertEqual(app.cfg["training"]["hour"], 8)
            self.assertEqual(app.progress.due("book"), stamp(4, 8))
            app.update_settings({"training": {"hour": 0}})
            app = start()
            self.assertEqual(app.progress.due("book"), stamp(4, 0))
            self.assertEqual(app.rep_progress.due("line"), stamp(4, 0))
            self.assertEqual(app.progress.data["retry"], retry)
            self.assertEqual(app.ledger.events, [])

    def test_hardest_ranks_recent_trouble_and_leeches_rank_lapses(self):
        from types import SimpleNamespace

        import srs
        import stats

        with tempfile.TemporaryDirectory() as folder:
            p = srs.Progress(os.path.join(folder, "progress.json"))
            for key, difficulty, lapses, stability in [
                ("frequent", 6, 4, 2), ("high", 9.001, 1, 1), ("highest", 9.002, 0, 7),
                ("stable", 9.001, 2, 4), ("fragile", 9.001, 2, 1), ("single", 8.1, 1, 2),
            ]:
                p.data[key] = dict(last="solved", algo="fsrs5", difficulty=difficulty,
                                   lapses=lapses, stability=stability, due=0, seen=0)
            pairs = [(SimpleNamespace(id=key), p, None) for key in p.data]
            # An Again counts twice a Hard, the weaker memory goes first on a tie, and a card whose
            # last five reviews all went well is left out, however high its difficulty
            recent = {"frequent": [3, 2], "highest": [3, 3, 3, 3, 3], "high": [1, 2, 3],
                      "stable": [3, 1, 3], "fragile": [2, 2, 3], "single": []}
            self.assertEqual([x.id for x, _, _ in stats.hardest_cards(pairs, recent)],
                             ["high", "fragile", "stable", "frequent"])
            self.assertEqual([x.id for x, _, _ in stats.leech_cards(pairs)],
                             ["frequent", "fragile", "stable", "high"])

    def test_stats_windows_keep_personal_cards_and_delayed_attempts_distinct(self):
        from types import SimpleNamespace as NS

        import stats
        import training

        day = training.DAY
        now = 200 * day + 3600
        item = NS(id="a", db_name="__missed", db_label="Missed", event="Tactics")

        def attempt(age, **study):
            return dict(kind="exercise", id="a", ts=now-age, rating=3, elapsed_days=1,
                        study=dict(moves=2, first_clean=True, **study))

        events = [attempt(8*day), attempt(6*day, acquisition=True), attempt(6*day-10),
                  attempt(3*day, errors=[dict(ply=2)]), attempt(day, errors=[dict(ply=2)]), attempt(300)]
        ledger = NS(events=events, item_id=lambda e: e["id"])
        app = NS(progress=NS(day=lambda t: t//day), ledger=ledger, exercises=[item], openings=[])
        result = stats.review_insights(app, "exercises", now)[7]
        group = result["groups"]["Game mistakes"]
        self.assertEqual(group["previous"]["total"], 1)
        self.assertEqual(group["current"]["total"], 3)
        self.assertEqual(group["current"]["first_clean"], 3)
        self.assertEqual(group["current"]["complete"], 1)
        self.assertEqual(result["mistakes"][0]["count"], 2)
        self.assertFalse(stats.review_insights(app, "openings", now)[7]["groups"])

    def test_a_repeated_mistake_says_what_you_played_and_goes_after_two_right_reviews(self):
        from types import SimpleNamespace as NS

        import chess

        import stats
        import training

        day = training.DAY
        now = 400 * day + 3600
        start = chess.STARTING_FEN
        line = NS(id="line", db_name="w", db_label="White", side="White", chapter="Italian")

        def review(age, *errors, **study):
            errors = [dict(type="miss" if move else "hint", move=move, fen=start, ply=ply) for ply, move in errors]
            return dict(kind="opening", id="line", ts=now - age * day, rating=1 if errors else 3, elapsed_days=2,
                        study=dict(moves=3, errors=errors, **study))

        def mistakes(*events):
            app = NS(progress=NS(day=lambda t: t // day), exercises=[], openings=[line],
                     ledger=NS(events=list(events), item_id=lambda e: e["id"]))
            return stats.review_insights(app, "all", now)[30]["mistakes"]

        wrong = [review(9, (4, "d2d4"), (4, "")), review(8, (4, "d2d4"), (6, "g1f3")), review(7, (4, ""))]
        [found] = mistakes(*wrong)  # the other move went wrong only once
        self.assertEqual((found["id"], found["ply"], found["count"], found["helped"], found["since"]),
                         ("line", 4, 3, 1, 0))
        self.assertEqual(found["played"], [dict(san="d4", count=2)])
        self.assertEqual(mistakes(*wrong, review(5))[0]["since"], 1)
        # A review that started after the move says nothing about it
        self.assertEqual(mistakes(*wrong, review(5), review(3, start_ply=6))[0]["since"], 1)
        self.assertEqual(mistakes(*wrong, review(5), review(3)), [])


class PaceTests(unittest.TestCase):
    def graded(self, *gaps, kind="opening", start=0, **study):
        """Reviews with these seconds between them, after a first one."""
        found = [dict(kind=kind, id="x", ts=start, study=study)]
        for gap in gaps:
            found.append(dict(kind=kind, id="x", ts=found[-1]["ts"] + gap, study=study))
        return found

    def test_leaving_the_app_open_on_a_card_does_not_slow_the_pace(self):
        # `seconds` runs on while you're away, so it has no say in it
        self.assertEqual(training.paces(self.graded(20, 40, 5915, 30, seconds=5915)), {"opening": (30, 3)})

    def test_slow_cards_count_in_the_pace(self):
        self.assertEqual(training.paces(self.graded(10, 10, 10, 90))["opening"], (30, 4))

    def test_each_kind_of_card_has_its_pace_whatever_the_order_reviews_came_in(self):
        events = [*self.graded(10, 20), *self.graded(50, 70, kind="exercise", start=1000),
                  *self.graded(5, 7, kind="exercise", start=2000, personal=True)]
        found = training.paces(events[::-1])
        self.assertEqual(found, {"opening": (15, 2), "exercise": (60, 2), "personal": (6, 2)})
        self.assertEqual(training.paces([]), {})


class BookRuleTests(unittest.TestCase):
    def test_sideline_rule_defaults_and_validation(self):
        books = training.options({"books": {
            "a": {"grade": "strict", "alternative": "retry"},
            "b": {"alternative": "author"},
            "c": {"alternative": "accept", "sideline": "marked"},
            "d": {"sideline": "sometimes"},
            "e": {"alternative": "retry_first"},
        }})["books"]
        # A rule saved before Sidelines existed keeps its behaviour: Author only made sidelines a miss
        self.assertEqual(books["a"], {"grade": "strict", "alternative": "retry", "sideline": "retry"})
        self.assertEqual(books["b"]["sideline"], "miss")
        self.assertEqual(books["c"]["sideline"], "marked")
        self.assertNotIn("d", books)
        self.assertEqual(books["e"]["alternative"], "retry_first")
        self.assertTrue(training.options({})["stop_decisive"])
        self.assertFalse(training.options({"stop_decisive": False})["stop_decisive"])
