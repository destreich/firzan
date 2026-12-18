import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import lichess
import scid_sync
import training


class RecoveryTests(unittest.TestCase):
    def test_retry_after_failed_export(self):
        with tempfile.TemporaryDirectory() as folder:
            db = dict(name="sample", display_name="Sample", fingerprint="1", si5_path="sample")

            def sync():
                return scid_sync.sync_databases(
                    [db], cache_dir=folder, sync_state_path=os.path.join(folder, "state.json")
                )

            def export(_, target, **kwargs):
                shutil.copyfile(Path(__file__).parent / "e2e/fixtures/Endgames.pgn", target)

            with patch.object(scid_sync, "export_scid_to_pgn", side_effect=export):
                sync()
                db["fingerprint"] = "2"
                with patch.object(scid_sync, "export_scid_to_pgn", side_effect=OSError()):
                    self.assertTrue(sync()["db_stats"]["sample"]["stale"])
                self.assertEqual(sync()["exported_dbs"], ["sample"])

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
                    cache_dir=folder + "/cache",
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
                    sync_state_path=folder + "/state.json", cache_dir=folder + "/cache",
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

    def test_weakness_threshold_dedup_and_undo(self):
        from types import SimpleNamespace

        import repertoire
        import training

        lines = repertoire.load_repertoire_pgn_file(str(Path(__file__).parent / "e2e/fixtures/White_Repertoire.pgn"))[0]
        app = SimpleNamespace(ledger=SimpleNamespace(events=[], extra={}), exercises=[], openings=lines)
        for i in range(3):
            line = lines[i % 2]
            event = dict(
                id=line.id,
                kind="opening",
                ts=[10000, 10100, 20000][i],
                study=dict(errors=[dict(type="miss", fen=line.fen)]),
            )
            app.ledger.events.append(event)
            training.rebuild(app)
            self.assertEqual(len(app.exercises), int(i == 2))
        self.assertEqual(app.exercises[0].root.mainline_child.san, "e4")
        # Labelled by the move it tests, then the line it comes from
        self.assertRegex(app.exercises[0].ref, r"^move 1 · (main line|line .+)$")
        app.ledger.events.pop()
        training.rebuild(app)
        self.assertFalse(app.exercises)
        for event in app.ledger.events:
            event["study"]["errors"][0]["type"] = "hint"
        for ts in [20000, 30000]:
            app.ledger.events.append(dict(event, ts=ts))
        training.rebuild(app)
        self.assertEqual(len(app.exercises), 1)
        app.ledger.extra["dismissed"] = {app.exercises[0].id: True}
        training.rebuild(app)
        self.assertFalse(app.exercises)

    def test_rankings_use_full_difficulty_then_lapses_then_low_stability(self):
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
            self.assertEqual([x.id for x, _, _ in stats.ranked_cards(pairs)],
                             ["highest", "fragile", "stable", "high", "single", "frequent"])
            self.assertEqual([x.id for x, _, _ in stats.ranked_cards(pairs, leeches=True)],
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
        app = NS(progress=NS(day=lambda t: t//day), ledger=NS(events=events), exercises=[item], openings=[])
        result = stats.review_insights(app, "exercises", now)[7]
        group = result["groups"]["Personal cards"]
        self.assertEqual(group["previous"]["total"], 1)
        self.assertEqual(group["current"]["total"], 3)
        self.assertEqual(group["current"]["first_clean"], 3)
        self.assertEqual(group["current"]["complete"], 1)
        self.assertEqual(result["mistakes"][0]["count"], 2)
        self.assertFalse(stats.review_insights(app, "openings", now)[7]["groups"])

    def test_dismiss_weakness_clears_progress_and_pinned(self):
        import repertoire
        import server
        import training

        with tempfile.TemporaryDirectory() as folder:
            app = server.AppState(
                settings_path=folder + "/settings.json",
                progress_path=folder + "/progress.json",
                sync_state_path=folder + "/state.json",
                cache_dir=folder + "/cache",
            )
            lines = repertoire.load_repertoire_pgn_file(
                str(Path(__file__).parent / "e2e/fixtures/White_Repertoire.pgn")
            )[0]
            app.openings = lines
            app.openings_by_id = {ln.id: ln for ln in lines}
            line = lines[0]
            key = training.identify(line.fen)
            app.ledger.extra["pinned"] = {key: {"fen": line.fen, "source": line.id}}
            training.rebuild(app)
            self.assertIn(key, app.exercises_by_id)
            app.record_result(key, True)
            self.assertIn(key, app.progress.data)
            app.exercise_action(key, "remove")
            self.assertNotIn(key, app.exercises_by_id)
            self.assertNotIn(key, app.progress.data)
            self.assertNotIn(key, app.ledger.extra.get("pinned", {}))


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

    def test_weakness_ref_names_the_move_then_the_line(self):
        start = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
        black12 = "r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 4 12"
        self.assertEqual(training._weakness_ref(start, "main"), "move 1 · main line")
        self.assertEqual(training._weakness_ref(black12, "4.0-O"), "move 12… · line 4.0-O")
        self.assertEqual(training._weakness_ref(start, "line 2"), "move 1 · line 2")

    def test_weakness_cards_sort_by_move_within_a_chapter(self):
        from types import SimpleNamespace as NS

        def card(event, move, side):
            return NS(db_name=training.OPEN, event=event, order_index=0, fen=f"8/8/8/8/8/8/8/8 {side} - - 0 {move}")

        found = [card("Black · E5", 6, "b"), card("Black · E5", 5, "b"), card("White · E1", 10, "w"), card("White · E1", 9, "w")]
        ordered = training._in_move_order(found)
        self.assertEqual([(c.event, c.fen.split()[-1]) for c in ordered],
                         [("Black · E5", "5"), ("Black · E5", "6"), ("White · E1", "9"), ("White · E1", "10")])
        self.assertEqual([c.order_index for c in ordered], [0, 1, 2, 3])
