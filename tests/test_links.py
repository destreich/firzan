"""Tests for links.py (what your training says about a position on the Explorer page)."""
import json
import os
import random
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import chess
import chess.polyglot

import links
import repertoire
import scid5_sample
import server

WHITE = """[Event "Ruy Lopez"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 (2... d6 3. d4) 3. Bb5 a6 (3... Nf6 4. d3) 4. Ba4 *

[Event "Four Knights"]
[Result "*"]

1. e4 e5 2. Nf3 Nf6 3. Nc3 Nc6 4. Bb5 *
"""
BLACK = """[Event "Slav"]
[Result "*"]

1. d4 d5 2. c4 c6 3. Nf3 Nf6 *
"""


def lines():
    return (repertoire.load_repertoire_pgn_text(WHITE, "White_Repertoire")[0]
            + repertoire.load_repertoire_pgn_text(BLACK, "Black_Repertoire")[0])


def after(sans):
    board = chess.Board()
    for san in sans.split():
        board.push_san(san)
    return board


class TestRepertoire(unittest.TestCase):
    def setUp(self):
        self.lines = lines()
        self.book = links.Repertoire(self.lines)

    def look(self, sans):
        return links.position(after(sans), self.book)

    def test_lines_through_a_position(self):
        self.assertEqual(len(self.look("")["White"]["lines"]), 4)
        self.assertEqual(len(self.look("")["Black"]["lines"]), 1)
        self.assertEqual(len(self.look("e4 e5 Nf3 Nc6")["White"]["lines"]), 2)
        self.assertEqual(self.look("a4")["White"]["lines"], [])

    def test_a_move_has_the_lines_of_the_position_after_it(self):
        for sans in ("", "e4", "e4 e5", "e4 e5 Nf3", "e4 e5 Nf3 Nc6 Bb5", "d4 d5"):
            here = self.look(sans)
            for side in links.SIDES:
                for uci, move in here[side]["moves"].items():
                    board = after(sans)
                    board.push_uci(uci)
                    self.assertEqual(move["lines"], links.position(board, self.book)[side]["lines"])

    def test_your_move_and_your_answers(self):
        self.assertEqual([u for u, m in self.look("e4 e5")["White"]["moves"].items() if m["direct"]], ["g1f3"])
        replies = self.look("e4 e5 Nf3")["White"]["moves"]
        self.assertEqual({u for u, m in replies.items() if m["ready"]}, {"b8c6", "d7d6", "g8f6"})

    def test_another_move_order(self):
        """2.Nc3 isn't in the repertoire, but 2.Nc3 Nc6 3.Nf3 Nf6 is the Four Knights again."""
        moves = self.look("e4 e5 Nc3 Nc6 Nf3")["White"]["moves"]
        self.assertEqual(set(moves), {"g8f6"})
        self.assertFalse(moves["g8f6"]["direct"])
        self.assertTrue(moves["g8f6"]["ready"])
        self.assertEqual(self.look("e4 e5 Nc3 Nc6 Nf3")["White"]["lines"], [])

    def test_the_end_of_a_line(self):
        end = self.look("e4 e5 Nf3 d6 d4")["White"]
        self.assertEqual((len(end["lines"]), end["moves"]), (1, {}))

    def test_tree(self):
        tree = [{"uci": "e2e4", "kids": [{"uci": "e7e5", "kids": []}, {"uci": "c7c5", "kids": []}]},
                {"uci": "d2d4", "kids": []}]
        links.mark_tree(tree, chess.Board(), self.book)
        self.assertEqual([tree[0]["book"], *(k["book"] for k in tree[0]["kids"]), tree[1]["book"]],
                         [["White"], ["White"], [], ["Black"]])

    def test_one_ply_forced_and_two_ply_conditional_transpositions(self):
        # Black repertoire covers 1. d4 d5 2. c4 e6 3. Nf3 Nf6 (QGD).
        # If White plays 1. d4 d5 2. Nf3 Nf6 3. c4, Black's 3...e6 forces a 1-ply transposition!
        qgd = (
            '[Event "QGD"]\n[Result "*"]\n\n1. d4 d5 2. c4 e6 3. Nf3 Nf6 4. Nc3 Be7 *\n\n'
            '[Event "London"]\n[Result "*"]\n\n1. d4 d5 2. Nf3 Nf6 3. Bf4 e6 *\n'
        )
        pirc = '[Event "Pirc"]\n[Result "*"]\n\n1. e4 d6 2. d4 Nf6 3. Nc3 g6 4. Nf3 Bg7 5. Be2 *\n'
        rep = links.Repertoire(
            repertoire.load_repertoire_pgn_text(pirc, "White_Rep")[0]
            + repertoire.load_repertoire_pgn_text(qgd, "Black_Rep")[0]
        )
        # 1-ply forced transposition for Black after 1. d4 d5 2. Nf3 Nf6 (3. c4)
        b1 = after("d4 d5 Nf3 Nf6")
        res1 = links.position(b1, rep)
        via_c4 = res1["Black"]["via"].get("c2c4")
        self.assertIsNotNone(via_c4)
        self.assertTrue(via_c4["forced"])
        self.assertEqual(via_c4["san"], ["e6"])
        self.assertEqual(via_c4["share"], 1.0)

        # 2-ply conditional transposition for White after 1. e4 d6 2. d4 (2...g6)
        # After 2...g6, White's 3. Nc3 followed by Black's 3...Nf6 (80%) transposes into Pirc; 3...a6 (20%) does not.
        b2 = after("e4 d6 d4")
        after_g6 = chess.polyglot.zobrist_hash(after("e4 d6 d4 g6"))
        after_nc3 = chess.polyglot.zobrist_hash(after("e4 d6 d4 g6 Nc3"))
        fake_db = {
            after_g6: [("b1c3", 1000)],
            after_nc3: [("g8f6", 800), ("a7a6", 200)],
        }
        res2 = links.position(
            b2, rep, db_moves={"g7g6"}, db_moves_fn=lambda b: fake_db.get(chess.polyglot.zobrist_hash(b), []),
        )
        via_g6 = res2["White"]["via"].get("g7g6")
        self.assertIsNotNone(via_g6)
        self.assertFalse(via_g6["forced"])
        self.assertEqual(via_g6["san"], ["Nc3", "Nf6"])
        self.assertAlmostEqual(via_g6["share"], 0.8)

        # mark_tree annotates lines, ready, parent_fen, and via on tree nodes too
        tree = [{"uci": "g7g6", "kids": []}]
        links.mark_tree(tree, b2.copy(), rep, db_moves_fn=lambda b: fake_db.get(chess.polyglot.zobrist_hash(b), []))
        self.assertEqual(tree[0]["via"]["White"]["san"], ["Nc3", "Nf6"])
        self.assertAlmostEqual(tree[0]["via"]["White"]["share"], 0.8)
        self.assertEqual(tree[0]["parent_fen"], b2.fen())

    def test_transposition_edge_cases_and_ancestor_cycle_exclusion(self):
        # 1. Ancestor cycle exclusion: retreating Nf3->g1 after Nf6->g8 must NOT count as a 2-ply transposition
        # back to the starting position!
        rep = links.Repertoire(repertoire.load_repertoire_pgn_text(
            '[Event "Reti"]\n[Result "*"]\n\n1. Nf3 d5 2. c4 *\n', "White_Rep",
        )[0])
        b_nf3 = after("Nf3")
        after_nf6 = chess.polyglot.zobrist_hash(after("Nf3 Nf6"))
        after_ng1 = chess.polyglot.zobrist_hash(after("Nf3 Nf6 Ng1"))
        cycle_db = {
            after_nf6: [("f3g1", 500), ("0000", 999)],   # includes null move "0000" which must be ignored
            after_ng1: [("f6g8", 500)],                  # returns to start position (an ancestor!)
        }
        res_cycle = links.position(
            b_nf3, rep, db_moves={"g8f6"}, db_moves_fn=lambda b: cycle_db.get(chess.polyglot.zobrist_hash(b), []),
        )
        self.assertNotIn("g8f6", res_cycle["White"]["via"])

        # 2. 2-ply leaf rejection: landing at the END of a line (no prepared reply at k2) must NOT suppress a gap
        short_rep = links.Repertoire(repertoire.load_repertoire_pgn_text(
            '[Event "Leaf"]\n[Result "*"]\n\n1. e4 d6 2. d4 Nf6 3. Nc3 g6 *\n', "White_Rep",
        )[0])
        b2 = after("e4 d6 d4")
        after_g6 = chess.polyglot.zobrist_hash(after("e4 d6 d4 g6"))
        after_nc3 = chess.polyglot.zobrist_hash(after("e4 d6 d4 g6 Nc3"))
        leaf_db = {after_g6: [("b1c3", 1000)], after_nc3: [("g8f6", 1000)]}
        res_leaf = links.position(
            b2, short_rep, db_moves={"g7g6"}, db_moves_fn=lambda b: leaf_db.get(chess.polyglot.zobrist_hash(b), []),
        )
        self.assertNotIn("g7g6", res_leaf["White"]["via"])

        # 3. Checkmate / no legal moves returns None cleanly
        mate_board = chess.Board("rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3")
        self.assertIsNone(links._find_transposition(mate_board, "White", rep))

        # 4. 1-ply forced skips calling db_moves_fn when there is only 1 candidate, and restores board on error
        calls = 0

        def exploding_db(_b):
            nonlocal calls
            calls += 1
            raise RuntimeError("boom")

        qgd = (
            '[Event "QGD"]\n[Result "*"]\n\n1. d4 d5 2. c4 e6 3. Nf3 Nf6 4. Nc3 *\n\n'
            '[Event "London"]\n[Result "*"]\n\n1. d4 d5 2. Nf3 Nf6 3. Bf4 e6 *\n'
        )
        rep_qgd = links.Repertoire(repertoire.load_repertoire_pgn_text(qgd, "Black_Rep")[0])
        b1 = after("d4 d5 Nf3 Nf6")
        res_fast = links.position(b1, rep_qgd, db_moves={"c2c4"}, db_moves_fn=exploding_db)
        self.assertEqual(calls, 0)  # single 1-ply hit never called db_moves_fn!
        self.assertEqual(res_fast["Black"]["via"]["c2c4"]["san"], ["e6"])

        # 5. 2-ply conditional ignores tiny (< 5 game) sidelines so 1-game noise cannot hijack best_2
        pirc_rep = links.Repertoire(repertoire.load_repertoire_pgn_text(
            '[Event "Pirc"]\n[Result "*"]\n\n1. e4 d6 2. d4 Nf6 3. Nc3 g6 4. Nf3 Bg7 5. Be2 *\n', "White_Rep",
        )[0])
        noisy_db = {
            after_g6: [("b1c3", 2)],      # below MIN_TWO_PLY_SAMPLES (5)
            after_nc3: [("g8f6", 2)],
        }
        res_noisy = links.position(
            b2, pirc_rep, db_moves={"g7g6"}, db_moves_fn=lambda b: noisy_db.get(chess.polyglot.zobrist_hash(b), []),
        )
        self.assertNotIn("g7g6", res_noisy["White"]["via"])

        # Exception during 2-ply lookup must restore the board stack cleanly
        b2_fen = b2.fen()
        with self.assertRaises(RuntimeError):
            links.position(b2, short_rep, db_moves={"g7g6"}, db_moves_fn=exploding_db)
        self.assertEqual(b2.fen(), b2_fen)


class TestGames(unittest.TestCase):
    def test_against_a_recount(self):
        rnd = random.Random(4)
        games = [{"m": " ".join(m.uci() for m in g.mainline_moves()), "c": rnd.choice("wb"),
                  "res": rnd.choice("wdl"), "t": i} for i, g in enumerate(scid5_sample.random_games(200, seed=3))]
        games = [g for g in games if g["m"]]
        index = links.Games(games)
        want = {}
        for since in (0, 120):
            want = {}
            for g in games:
                if g["t"] < since:
                    continue
                board, seen = chess.Board(), set()
                for uci in g["m"].split():
                    if board.epd() not in seen:
                        seen.add(board.epd())
                        row = want.setdefault(board.epd(), {"White": {}, "Black": {}})
                        row = row["White" if g["c"] == "w" else "Black"].setdefault(uci, [0, 0, 0])
                        row["wdl".index(g["res"])] += 1
                    board.push_uci(uci)
            for epd, row in list(want.items())[:1500]:
                self.assertEqual(index.from_position(links._key(chess.Board(epd + " 0 1")), since), row)

    def test_your_results_sit_next_to_your_lines(self):
        games = links.Games([{"m": "e2e4 e7e5", "c": "w", "res": "w", "t": 5},
                             {"m": "a2a3", "c": "w", "res": "l", "t": 5}, {"m": "e2e4", "c": "b", "res": "d", "t": 5}])
        out = links.position(chess.Board(), links.Repertoire(lines()), games)
        self.assertEqual(out["White"]["moves"]["e2e4"]["you"], [1, 0, 0])
        self.assertEqual(out["White"]["moves"]["a2a3"], {"lines": [], "you": [0, 0, 1]})
        self.assertEqual(out["Black"]["moves"]["e2e4"]["you"], [0, 1, 0])

    def test_repeated_position_counts_once_per_game_and_links_caches_by_version(self):
        # 1. Nf3 Nf6 2. Ng1 Ng8 3. e4 returns to start position: start counts only once (with g1f3)
        rep = links.Games([{"m": "g1f3 g8f6 f3g1 f6g8 e2e4", "c": "w", "res": "w", "t": 10},
                           {"m": "e2e4", "c": "x", "res": "w", "t": 10},      # unknown color ignored
                           {"m": "d2d4", "c": "w", "res": "?", "t": 10}])     # unknown result ignored
        start = rep.from_position(links._key(chess.Board()))
        # Repeated game counts only g1f3; unknown color skipped; non-w/l result defaults to draw
        self.assertEqual(start["White"], {"g1f3": [1, 0, 0], "d2d4": [0, 1, 0]})

        # An illegal move must not be indexed before push_uci rejects it
        bad = links.Games([{"m": "e2e4 z9z9", "c": "w", "res": "w", "t": 10}])
        after_e4 = chess.Board()
        after_e4.push_uci("e2e4")
        self.assertEqual(bad.from_position(links._key(chess.Board()))["White"], {"e2e4": [1, 0, 0]})
        self.assertEqual(bad.from_position(links._key(after_e4))["White"], {})

        cache = links.Links()
        rep_lines = lines()
        b1 = cache.repertoire(1, rep_lines)
        b2 = cache.repertoire(1, rep_lines)
        self.assertIs(b1, b2)
        self.assertIsNot(cache.repertoire(2, rep_lines), b1)
        loads = 0

        def load_games():
            nonlocal loads
            loads += 1
            return []

        g1 = cache.games(1, load_games)
        g2 = cache.games(1, load_games)
        self.assertIs(g1, g2)
        self.assertEqual(loads, 1)
        self.assertIsNot(cache.games(2, load_games), g1)
        self.assertEqual(loads, 2)
        now_ms = 1_800_000_000_000
        self.assertEqual(links.since(0, now_ms), 0)
        self.assertGreater(links.since(12, now_ms), 0)
        self.assertLess(links.since(12, now_ms), now_ms)

    def test_step_cache_distinguishes_en_passant_castling_and_illegal_moves(self):
        # Same piece placement with vs without legal en passant capture (d5e6ep)
        ep_allowed = "e2e4 a7a6 e4e5 d7d5 e5d6"
        no_ep = "e2e4 d7d6 e4e5 d6d5 e5d6"  # e5d6 is illegal here (no en passant)
        # Same piece placement with vs without kingside castling rights
        can_castle = "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 e1g1"
        no_castle = "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 e1f1 g8f6 f1e1 f6g8 e1g1"  # e1g1 illegal
        # Illegal move after a cached prefix must stop cleanly without indexing the illegal move
        games = links.Games([
            {"m": ep_allowed, "c": "w", "res": "w", "t": 1},
            {"m": no_ep, "c": "w", "res": "l", "t": 2},
            {"m": can_castle, "c": "w", "res": "w", "t": 3},
            {"m": no_castle, "c": "w", "res": "l", "t": 4},
            {"m": "e2e4 e7e5 e1e8", "c": "w", "res": "l", "t": 5},
        ])
        b_ep = after("e4 a6 e5 d5")
        self.assertEqual(games.from_position(links._key(b_ep))["White"], {"e5d6": [1, 0, 0]})
        b_no_ep = after("e4 d6 e5 d5")
        self.assertEqual(games.from_position(links._key(b_no_ep))["White"], {})
        b_castle = after("e4 e5 Nf3 Nc6 Bc4 Bc5")
        self.assertEqual(games.from_position(links._key(b_castle))["White"]["e1g1"], [1, 0, 0])
        b_after_e4_e5 = after("e4 e5")
        self.assertNotIn("e1e8", games.from_position(links._key(b_after_e4_e5))["White"])


class TestApp(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name

        def path(name):
            return os.path.join(folder.name, name)
        with open(path("lichess_games.json"), "w", encoding="utf-8") as f:
            json.dump({"version": 0, "games": []}, f)
        self.state = server.AppState(settings_path=path("settings.json"),
                                     progress_path=path("progress.json"), sync_state_path=path("sync.json"))
        self.state.openings = lines()
        self.state.openings_by_id = {ln.id: ln for ln in self.state.openings}

    def test_indexes_follow_the_lines(self):
        book, games, _ = self.state._explorer_indexes()
        self.assertIsNone(games)                     # no Lichess name set
        self.assertIs(self.state._explorer_indexes()[0], book)
        version = self.state.get_state_payload()["links_version"]
        self.state.openings = self.state.openings[:1]
        self.state._openings_gen += 1
        self.assertIsNot(self.state._explorer_indexes()[0], book)
        self.assertNotEqual(self.state.get_state_payload()["links_version"], version)

    def test_a_lichess_name_changes_the_version(self):
        version = self.state.get_state_payload()["links_version"]
        self.state.cfg["lichess_username"] = "someone"
        self.assertNotEqual(self.state.get_state_payload()["links_version"], version)
        # _explorer_repertoire() must not trigger building the Games index
        self.state._explorer_repertoire()
        self.assertNotIn("games", self.state.links._built)
        self.assertIsNotNone(self.state._explorer_indexes()[1])


if __name__ == "__main__":
    unittest.main()
