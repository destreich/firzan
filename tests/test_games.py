"""Tests for games.py (master game parsing and guess history) and the Games API endpoints."""
import json
import os
import shutil
import sys
import tempfile
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src"))

import games  # noqa: E402
import repertoire  # noqa: E402
import scid_sync  # noqa: E402
import server  # noqa: E402

FIXTURE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "e2e", "fixtures", "Master_Games.pgn")
REP_FIXTURE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "e2e", "fixtures", "White_Repertoire.pgn")


def _mainline(root):
    out = []
    cur = root.mainline_child
    while cur is not None:
        out.append(cur)
        cur = cur.mainline_child
    return out


class TestParseGames(unittest.TestCase):
    def setUp(self):
        self.issues = []
        self.games, self.count = games.load_games_pgn_file(FIXTURE, issues=self.issues)

    def test_headers_and_counts(self):
        self.assertEqual(self.count, 2)
        self.assertEqual(len(self.games), 2)
        self.assertEqual(self.issues, [])
        opera, short = self.games
        self.assertEqual(opera.db_name, "Master_Games")
        self.assertEqual(opera.db_label, "Master Games")
        self.assertEqual(opera.white, "Morphy, Paul")
        self.assertEqual(opera.players, "Morphy, Paul – Duke Karl and Count Isouard")
        self.assertEqual(opera.year, "1858")
        self.assertEqual(opera.result, "1-0")
        self.assertEqual(opera.eco, "C41")
        self.assertEqual(opera.mainline_plies, 33)
        self.assertEqual(opera.sideline_count, 2)
        self.assertEqual(opera.comment_count, 5)  # main-line comments only
        self.assertTrue(opera.intro_comment.startswith("Test fixture"))
        self.assertEqual(short.result, "0-1")
        self.assertEqual(short.mainline_plies, 4)
        self.assertEqual(short.sideline_count, 0)

    def test_tree_marks_only_the_main_line(self):
        opera = self.games[0]
        main = _mainline(opera.root)
        self.assertTrue(all(n.is_mainline for n in main))
        self.assertEqual([n.san for n in main[-3:]], ["Qb8+", "Nxb8", "Rd8#"])
        # 4.d5 Nf6 branches off 4.dxe5; both of its moves are side-line nodes
        after_bg4 = main[5]
        self.assertEqual([c.san for c in after_bg4.children], ["dxe5", "d5"])
        d5 = after_bg4.children[1]
        self.assertFalse(d5.is_mainline)
        self.assertFalse(d5.children[0].is_mainline)
        self.assertEqual(d5.ply_from_start, 7)

    def test_embedded_commands_are_removed_from_comments(self):
        main = _mainline(self.games[0].root)
        self.assertEqual(main[0].comment, "King's pawn.")
        qb8 = next(n for n in main if n.san == "Qb8+")
        self.assertEqual(qb8.comment, "The queen sacrifice.")
        self.assertEqual(games.clean_comment("[%cal Ra1a8,Gb1c3] Look [%csl Rd4]here"), "Look here")

    def test_ids_are_stable_and_duplicates_get_distinct_ids(self):
        with open(FIXTURE, encoding="utf-8") as f:
            text = f.read()
        again, _ = games.load_games_pgn_text(text, "Master_Games")
        self.assertEqual([g.id for g in again], [g.id for g in self.games])
        self.assertTrue(all(g.id.startswith("game:") for g in again))
        # Another collection with the same game is a different game
        other, _ = games.load_games_pgn_text(text, "Other")
        self.assertNotEqual(other[0].id, self.games[0].id)
        # The same game twice in one collection
        twice, _ = games.load_games_pgn_text(text + "\n" + text, "Master_Games")
        ids = [g.id for g in twice]
        self.assertEqual(len(set(ids)), 4)
        self.assertEqual(ids[2], ids[0] + "~2")

    def test_unreadable_moves_are_reported(self):
        issues = []
        bad = '[Event "Bad"]\n[White "A"]\n[Black "B"]\n[Result "*"]\n\n1. e4 e5 2. Ke3 Nc6 *\n'
        with self.assertLogs("chess.pgn", level="ERROR"):
            found, count = games.load_games_pgn_text(bad, "Bad", issues=issues)
        self.assertEqual(count, 1)
        self.assertEqual(len(issues), 1)
        self.assertEqual(found[0].mainline_plies, 2)

    def test_game_without_moves_is_skipped(self):
        found, count = games.load_games_pgn_text('[Event "Empty"]\n[Result "*"]\n\n*\n', "Empty")
        self.assertEqual(count, 1)
        self.assertEqual(found, [])


class TestGuessHistory(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmp.name, "guess_history.json")

    def tearDown(self):
        self.tmp.cleanup()

    def test_summary_of_results(self):
        s = games.summarize_results([
            {"ply": 1, "result": "first"},
            {"ply": 3, "result": "second"},
            {"ply": 5, "result": "missed"},
            {"ply": 7, "result": "first"},
        ])
        self.assertEqual((s["guessed"], s["first"], s["second"], s["missed"]), (4, 2, 1, 1))
        self.assertEqual(s["match_pct"], 50.0)
        self.assertEqual(s["score_pct"], 62.5)  # (1 + 0.5 + 0 + 1) / 4
        self.assertEqual(games.summarize_results([])["match_pct"], 0.0)

    def test_engine_graded_results_score_points(self):
        s = games.summarize_results([
            {"ply": 1, "result": "equal", "try": 1},   # as good as the game move: 1
            {"ply": 3, "result": "decent", "try": 1},  # a decent alternative: 0.5
            {"ply": 5, "result": "equal", "try": 2},   # on the second try: half, 0.5
            {"ply": 7, "result": "decent", "try": 2},  # 0.25
            {"ply": 9, "result": "first"},             # 1
            {"ply": 11, "result": "better", "try": 1}, # the engine prefers it: 1, no bonus
            {"ply": 13, "result": "better", "try": 2}, # 0.5
        ])
        self.assertEqual((s["guessed"], s["better"], s["equal"], s["decent"], s["first"]), (7, 2, 2, 2, 1))
        self.assertEqual(s["match_pct"], 14.3)
        self.assertEqual(s["score_pct"], 67.9)  # 4.75 / 7

    def test_record_keeps_what_you_played_for_alternatives(self):
        hist = games.GuessHistory(self.path)
        attempt = hist.record("g1", "White", 0, [
            {"ply": 0, "result": "equal", "try": 1, "played": "Nf3", "loss": 1.23},
            {"ply": 2, "result": "decent", "try": 7, "played": 5, "loss": "x"},
        ])
        self.assertEqual(attempt["results"], [
            {"ply": 0, "result": "equal", "try": 1, "played": "Nf3", "loss": 1.2},
            {"ply": 2, "result": "decent", "try": 1},
        ])
        self.assertEqual(attempt["score_pct"], 75.0)

    def test_record_cleans_input_and_persists(self):
        hist = games.GuessHistory(self.path)
        self.assertEqual(hist.summary("g1")["attempts"], 0)
        attempt = hist.record("g1", "Black", "x", [
            {"ply": 2, "result": "first"},
            {"ply": "4", "result": "missed"},
            {"ply": 6, "result": "bogus"},
            {"result": "first"},
            "junk",
        ], now=100.0)
        self.assertEqual(attempt["side"], "Black")
        self.assertEqual(attempt["start_ply"], 0)
        self.assertEqual(attempt["results"], [{"ply": 2, "result": "first"}, {"ply": 4, "result": "missed"}])
        self.assertEqual(attempt["match_pct"], 50.0)

        hist.record("g1", "White", 10, [{"ply": 10, "result": "first"}], now=200.0)
        hist.record("g1", "White", 0, [{"ply": 0, "result": "missed"}], now=300.0)
        reloaded = games.GuessHistory(self.path)
        s = reloaded.summary("g1")
        self.assertEqual(s["attempts"], 3)
        self.assertEqual(s["best_pct"], 100.0)
        self.assertEqual(s["best_side"], "White")
        self.assertEqual(s["last_pct"], 0.0)
        self.assertEqual(s["last_played"], 300.0)

    def test_keeps_a_limited_number_of_attempts(self):
        hist = games.GuessHistory(self.path)
        for i in range(games.GuessHistory.MAX_ATTEMPTS_PER_GAME + 5):
            hist.record("g1", "White", 0, [], now=float(i))
        self.assertEqual(len(hist.data["g1"]), games.GuessHistory.MAX_ATTEMPTS_PER_GAME)
        self.assertEqual(hist.data["g1"][0]["ts"], 5.0)

    def test_unreadable_file_starts_empty(self):
        with open(self.path, "w", encoding="utf-8") as f:
            f.write("{not json")
        self.assertEqual(games.GuessHistory(self.path).data, {})


class TestRepertoireExitAndPhases(unittest.TestCase):
    def setUp(self):
        self.games, _ = games.load_games_pgn_file(FIXTURE)
        lines, _ = repertoire.load_repertoire_pgn_file(REP_FIXTURE)
        self.index = games.build_repertoire_index(lines)

    def test_where_each_side_leaves_the_repertoire(self):
        opera, short = self.games
        # 1.e4 e5 2.Nf3 are in the White repertoire; 2...d6 isn't, so guessing starts at move 3
        self.assertEqual(games.repertoire_exit(opera.root, self.index["White"], "White"), {"ply": 4, "covered": 2})
        # 1.f3 leaves it at once
        self.assertEqual(games.repertoire_exit(short.root, self.index["White"], "White"), {"ply": 0, "covered": 0})
        # No Black repertoire
        self.assertIsNone(games.repertoire_exit(opera.root, self.index["Black"], "Black"))

    def test_a_game_that_never_leaves_the_repertoire(self):
        lines, _ = repertoire.load_repertoire_pgn_text(
            '[Event "W"]\n[Site "Rep_White"]\n[Result "*"]\n\n1. f3 e5 2. g4 Qh4# *\n', db_name="Rep_White")
        index = games.build_repertoire_index(lines)
        short = self.games[1]
        self.assertEqual(games.repertoire_exit(short.root, index["White"], "White"), {"ply": None, "covered": 2})

    def test_position_phase(self):
        start = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
        self.assertEqual(games.position_phase(start, 0), "opening")
        self.assertEqual(games.position_phase(start, games.OPENING_PLIES), "middlegame")
        # Rook and bishop each (16 points): an endgame, whatever the move number
        self.assertEqual(games.position_phase("4k3/r7/8/5b2/8/8/R7/2B1K3 w - - 0 5", 8), "endgame")
        fens = games.mainline_fens(self.games[0].root)
        self.assertEqual(len(fens), 34)
        self.assertEqual(fens[0], start)


class TestMissedMoves(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.games, _ = games.load_games_pgn_file(FIXTURE)
        self.opera = self.games[0]
        self.by_id = {g.id: g for g in self.games}
        self.path = os.path.join(self.tmp.name, "missed_moves.json")

    def tearDown(self):
        self.tmp.cleanup()

    def test_only_misses_become_cards_once_each(self):
        mm = games.MissedMoves(self.path)
        results = [
            {"ply": 29, "result": "missed"},
            {"ply": 31, "result": "equal", "try": 1, "loss": 1.0},
            {"ply": 33, "result": "decent", "try": 1, "loss": 8.0},
        ]
        added = mm.add_attempt(self.opera.id, results, now=100)
        self.assertEqual(added, [games.missed_card_id(self.opera.id, 29)])
        # The same miss in a later attempt doesn't add a second card
        self.assertEqual(mm.add_attempt(self.opera.id, results, now=200), [])
        # Saved, and read back by a new store
        self.assertEqual(list(games.MissedMoves(self.path).data), added)
        # Ids depend only on the game and the move, so they survive a re-sync
        self.assertEqual(games.missed_card_id(self.opera.id, 29), added[0])
        self.assertNotEqual(games.missed_card_id(self.opera.id, 31), added[0])

    def test_card_is_the_position_before_the_game_move(self):
        mm = games.MissedMoves(self.path)
        mm.add_attempt(self.opera.id, [{"ply": 29, "result": "missed"}])
        (card,) = mm.build_cards(self.by_id, new_ids=set(mm.data))
        self.assertEqual((card.db_name, card.db_label), ("__game_mistakes__", "Game mistakes"))
        self.assertEqual(card.game_id, self.opera.id)
        self.assertEqual(card.side, "White")
        self.assertEqual(card.ref, "move 15")
        self.assertEqual(card.event, "Master games")
        self.assertTrue(card.players.startswith("Morphy, Paul"))
        self.assertIn("Find the move Morphy played", card.prompt)
        self.assertEqual(card.last_move, "e7e6")   # 14...e6, highlighted
        self.assertTrue(card.is_new)
        self.assertEqual((card.solver_moves, card.mainline_plies), (1, 1))
        # The game move is the whole main line; the annotator's side line comes along
        answer, side_line = card.root.children
        self.assertEqual((answer.san, answer.is_mainline, answer.children), ("Bxd7+", True, []))
        self.assertEqual((side_line.san, side_line.is_mainline), ("Bxf6", False))
        self.assertEqual(side_line.children[0].comment, "Taking the knight gives the black king air.")
        self.assertFalse(side_line.children[0].is_mainline)
        # Copies: the game's own tree is unchanged
        game_pos = games.mainline_fens(self.opera.root)
        self.assertEqual(card.fen, game_pos[28])
        self.assertIs(side_line.parent, card.root)

    def test_no_card_where_your_repertoire_has_a_move(self):
        mm = games.MissedMoves(self.path)
        mm.add_attempt(self.opera.id, [{"ply": 29, "result": "missed"}, {"ply": 31, "result": "missed"}])
        cards = mm.build_cards(self.by_id)
        self.assertEqual([c.ref for c in cards], ["move 15", "move 16"])
        index = {"White": {cards[0].fen4: {"a1a1"}}, "Black": {cards[1].fen4: {"a1a1"}}}
        # Only your repertoire for the same side counts
        self.assertEqual([c.ref for c in mm.build_cards(self.by_id, rep_index=index)], ["move 16"])

    def test_cards_without_their_game_are_hidden_but_kept(self):
        mm = games.MissedMoves(self.path)
        mm.add_attempt(self.opera.id, [{"ply": 29, "result": "missed"}])
        mm.add_attempt("game:gone", [{"ply": 3, "result": "missed"}])
        # A ply past the end of the game
        mm.add_attempt(self.opera.id, [{"ply": 99, "result": "missed"}])
        self.assertEqual(len(mm.build_cards(self.by_id)), 1)
        self.assertEqual(len(games.MissedMoves(self.path).data), 3)

    def test_filled_from_earlier_attempts_the_first_time(self):
        hist = games.GuessHistory(os.path.join(self.tmp.name, "guess_history.json"))
        hist.record(self.opera.id, "White", 28, [{"ply": 29, "result": "missed"}, {"ply": 31, "result": "first"}])
        mm = games.MissedMoves(self.path, history=hist)
        self.assertEqual(list(mm.data), [games.missed_card_id(self.opera.id, 29)])
        self.assertTrue(os.path.exists(self.path))
        # Only the first time: a card retired by deleting it from the file isn't brought back
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump({}, f)
        self.assertEqual(games.MissedMoves(self.path, history=hist).data, {})


class TestGamesApi(unittest.TestCase):
    """A live server whose games folder holds the fixture collection (export faked by a copy)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        games_dir = os.path.join(self.tmp.name, "collections")
        os.makedirs(games_dir)
        open(os.path.join(games_dir, "Master_Games.si5"), "wb").close()
        settings_path = os.path.join(self.tmp.name, "settings.json")
        with open(settings_path, "w", encoding="utf-8") as f:
            json.dump({
                "exercises_dir": os.path.join(self.tmp.name, "no_exercises"),
                "repertoire_dir": os.path.join(self.tmp.name, "no_repertoire"),
                "games_dir": games_dir,
                "scid_dir": os.path.join(self.tmp.name, "no_scid"),
            }, f)

        self._real_export = scid_sync.export_scid_to_pgn
        scid_sync.export_scid_to_pgn = lambda si5, out, scid_dir=None, timeout=None: shutil.copyfile(FIXTURE, out)
        self.state = server.AppState(
            settings_path=settings_path,
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
            cache_dir=os.path.join(self.tmp.name, "pgn_cache"),
        )
        self.summary = self.state.run_sync()
        self.srv = server.DrillsServer(app_state=self.state, port=0)
        self.url = self.srv.start().rstrip("/")

    def tearDown(self):
        scid_sync.export_scid_to_pgn = self._real_export
        self.srv.stop()
        self.tmp.cleanup()

    def _get(self, path):
        with urlopen(self.url + path) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _post(self, path, payload):
        req = Request(self.url + path, data=json.dumps(payload).encode("utf-8"), method="POST",
                      headers={"Content-Type": "application/json", "X-SCID-Token": self.srv.api_token})
        with urlopen(req) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def test_state_detail_and_record(self):
        self.assertEqual(self.summary["game_count"], 2)
        st = self._get("/api/state")
        self.assertEqual(len(st["games"]), 2)
        row = st["games"][0]
        self.assertEqual(row["kind"], "game")
        self.assertEqual(row["moves"], 17)
        self.assertEqual(row["attempts"], 0)
        self.assertIsNone(row["best_pct"])
        col = st["game_collections"][0]
        self.assertEqual((col["name"], col["game_count"], col["played"], col["annotated"]), ("Master_Games", 2, 0, 1))
        self.assertIn("games_dir", st["path_defaults"])

        detail = self._get(f"/api/game/{row['id']}")
        self.assertEqual(detail["tree"]["children"][0]["san"], "e4")
        self.assertEqual(detail["tree"]["children"][0]["comment"], "King's pawn.")
        self.assertIn("Bxf6", detail["pgn"])
        self.assertIsNone(detail["last_attempt"])  # not played yet

        # No repertoire synced here: nothing to skip for either side
        self.assertEqual(detail["repertoire_exit"], {"White": None, "Black": None})

        res = self._post("/api/game/record", {
            "game_id": row["id"],
            "side": "White",
            "start_ply": 28,
            "results": [
                {"ply": 29, "result": "second"},
                {"ply": 31, "result": "missed"},
                {"ply": 33, "result": "first"},
            ],
        })
        self.assertAlmostEqual(res["attempt"]["match_pct"], 33.3)
        # The game's details now carry it, for "Review last attempt"
        last = self._get(f"/api/game/{row['id']}")["last_attempt"]
        self.assertEqual((last["side"], last["start_ply"]), ("White", 28))
        self.assertEqual([r["result"] for r in last["results"]], ["second", "missed", "first"])
        self.assertEqual(res["game"]["attempts"], 1)
        # "Best" is the score: points per move (second try 0.5, first try 1)
        self.assertAlmostEqual(res["game"]["best_pct"], 50.0)
        self.assertAlmostEqual(res["game"]["best_match_pct"], 33.3)
        self.assertEqual(res["game_collections"][0]["played"], 1)

        # The Stats page: a Games view, and the game counts once on the All view's heatmap
        gst = self._get("/api/stats?scope=games")
        gm = gst["games"]
        self.assertEqual((gm["games_played"], gm["games_total"], gm["attempts"], gm["moves_guessed"]), (1, 2, 1, 3))
        self.assertEqual(gm["score_pct"], 50.0)
        self.assertEqual(gm["by_game"][0]["best_pct"], 50.0)
        self.assertEqual(gm["recent"][0]["game"], row["players"])
        # Moves 15-17 of the Opera Game come after move 12 with most pieces still on: middlegame
        phases = {p["phase"]: p for p in gm["phases"]}
        self.assertEqual(phases["middlegame"]["moves"], 3)
        self.assertEqual(gst["activity"]["today_count"], 1)
        self.assertEqual(self._get("/api/stats?scope=all")["activity"]["today_gm"], 1)
        self.assertEqual(self._get("/api/stats?scope=exercises")["activity"]["today_count"], 0)

        # Kept in its own file; spaced repetition and the review log are untouched
        with open(os.path.join(self.tmp.name, "guess_history.json"), encoding="utf-8") as f:
            self.assertIn(row["id"], json.load(f))
        self.assertFalse(os.path.exists(os.path.join(self.tmp.name, "review_log.jsonl")))

        # The missed move (16. Qb8+) became an exercise card in its own book
        (card,) = res["missed_cards"]
        self.assertEqual((card["db_label"], card["ref"], card["game_id"]), ("Game mistakes", "move 16", row["id"]))
        self.assertEqual(card["event"], "Master games")
        self.assertEqual(card["state"], "new")
        self.assertEqual(res["summary"]["new"], 1)
        st = self._get("/api/state")
        self.assertEqual([e["id"] for e in st["exercises"]], [card["id"]])
        # Not a SCID database
        self.assertNotIn("Game mistakes", [d["display_name"] for d in st["databases"]])
        ex = self._get(f"/api/exercise/{card['id']}")
        self.assertEqual(ex["tree"]["children"][0]["san"], "Qb8+")
        self.assertEqual(ex["tree"]["children"][0]["children"], [])
        # Drilled like any exercise
        rec = self._post("/api/record", {"exercise_id": card["id"], "solved": True})
        self.assertNotEqual(rec["exercise"]["state"], "new")
        self.assertTrue(os.path.exists(os.path.join(self.tmp.name, "review_log.jsonl")))

        # Missing it again adds nothing; the card survives a re-sync and a restart
        res2 = self._post("/api/game/record", {
            "game_id": row["id"], "side": "White", "start_ply": 30, "results": [{"ply": 31, "result": "missed"}],
        })
        self.assertEqual(res2["missed_cards"], [])
        self.state.run_sync(force=True)
        self.assertIn(card["id"], self.state.exercises_by_id)
        restarted = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings.json"),
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
            cache_dir=os.path.join(self.tmp.name, "pgn_cache"),
        )
        restarted.run_sync()
        self.assertIn(card["id"], restarted.exercises_by_id)
        self.assertEqual(restarted.progress.attempts(card["id"]), 1)

    def test_grade_endpoint(self):
        start = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
        # No engine here, whatever is installed on this machine (CI has none)
        self.state.cfg["engine_path"] = os.path.join(self.tmp.name, "no-such-engine")
        # An illegal guess is refused, engine or not
        with self.assertRaises(HTTPError) as ctx:
            self._post("/api/game/grade", {"fen": start, "move": "e2e5", "game_move": "e2e4"})
        self.assertEqual(ctx.exception.code, 400)
        ctx.exception.close()
        # Without an engine the page is told so, and grades by the game move alone
        res = self._post("/api/game/grade", {"fen": start, "move": "d2d4", "game_move": "e2e4"})
        self.assertFalse(res["available"])
        self.assertIsNone(self._get("/api/state")["engine"]["path"])

    def test_analysis_endpoint(self):
        import time

        import chess.engine

        import engine

        class Fake:
            def configure(self, options):
                pass

            def analyse(self, board, limit):
                return {"score": chess.engine.PovScore(chess.engine.Cp(20), chess.WHITE)}

            def quit(self):
                pass

            def close(self):
                pass

        fake_sf = os.path.join(self.tmp.name, "stockfish.exe")
        open(fake_sf, "wb").close()
        self.state.cfg["engine_path"] = fake_sf
        self.state.analyzer = engine.GameAnalyzer(os.path.join(self.tmp.name, "analysis.json"),
                                                  open_engine=lambda path: Fake())
        row = self._get("/api/state")["games"][0]
        plies = self._get(f"/api/game/{row['id']}")["mainline_plies"]
        res = self._post("/api/game/analysis", {"game_id": row["id"]})
        self.assertTrue(res["available"])
        self.assertEqual(res["total"], plies + 1)  # the start, then after every move
        deadline = time.monotonic() + 5
        while not res["done"] and time.monotonic() < deadline:
            time.sleep(0.02)
            res = self._post("/api/game/analysis", {"game_id": row["id"]})
        self.assertTrue(res["done"])
        self.assertEqual(len(res["evals"]), plies + 1)
        self.assertEqual(res["evals"][0]["cp"], 20)
        # Nothing running now; an unknown game is refused
        self.assertEqual(self._post("/api/game/analysis/stop", {"game_id": row["id"]}), {"stopped": False})
        with self.assertRaises(HTTPError) as ctx:
            self._post("/api/game/analysis", {"game_id": "game:nope"})
        self.assertEqual(ctx.exception.code, 404)
        ctx.exception.close()

    def test_unknown_game(self):
        with self.assertRaises(HTTPError) as ctx:
            self._get("/api/game/game:nope")
        self.assertEqual(ctx.exception.code, 404)
        with self.assertRaises(HTTPError) as ctx:
            self._post("/api/game/record", {"game_id": "game:nope", "results": []})
        self.assertEqual(ctx.exception.code, 404)


if __name__ == "__main__":
    unittest.main()
