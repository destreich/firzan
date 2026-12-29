"""Tests for explore.py (the Explorer page's lookups) against plain recounts of random games."""
import collections
import http.client
import json
import os
import random
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
sys.path.insert(0, os.path.dirname(__file__))

import chess
import chess.polyglot

import explore
import opening_names
import refdb
import scid5_sample
import server
from test_refdb import HAVE_COMPILER, cell_of, wait


def cells(flat):
    return dict(zip(flat[::2], flat[1::2], strict=True))


class TestOpeningNames(unittest.TestCase):
    def test_the_last_named_position_counts(self):
        def name(line):
            board, keys = chess.Board(), [chess.polyglot.zobrist_hash(chess.Board())]
            for san in line.split():
                board.push_san(san)
                keys.append(chess.polyglot.zobrist_hash(board))
            return opening_names.latest(keys)
        self.assertIsNone(name(""))
        self.assertEqual(name("e4 e5 Nf3 Nc6 Bb5"), ("C60", "Ruy Lopez"))
        self.assertEqual(name("e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 h4 h5"), ("B90", "Sicilian Defense: Najdorf Variation"))
        # The same position by another move order has the same name
        self.assertEqual(name("Nf3 d5 d4"), name("d4 d5 Nf3"))

    def test_the_whole_list_is_there(self):
        self.assertGreater(len(opening_names.names()), 3800)


@unittest.skipUnless(HAVE_COMPILER, "needs Windows' C# compiler")
class TestExplorer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.source = os.path.join(cls.tmp.name, "Sample")
        cls.games = scid5_sample.random_games(500, seed=9)
        cls.games[17].headers["Result"] = "*"      # not counted anywhere
        scid5_sample.write(cls.source, cls.games)
        cls.bin = os.path.join(cls.tmp.name, "bin")
        cls.library = refdb.Library(os.path.join(cls.tmp.name, "databases"), cls.bin, threads=3)
        cls.addClassCleanup(cls.library.close)
        cls.library.start(cls.source + ".si5")
        assert wait(cls.library)["state"] == "done"
        cls.explorer = explore.Explorer(cls.library)
        cls.addClassCleanup(cls.explorer.close)
        # Every position: how it can be reached, and what each game did there
        cls.path, cls.seen = {}, collections.defaultdict(list)
        for i, game in enumerate(cls.games):
            if game.headers["Result"] == "*":
                continue
            board, path, here = chess.Board(), [], set()
            for move in [*game.mainline_moves(), None]:
                key = chess.polyglot.zobrist_hash(board)
                if key not in here:
                    here.add(key)
                    cls.path.setdefault(key, list(path))
                    cls.seen[key].append((i, move.uci() if move else None))
                if move:
                    path.append(move.uci())
                    board.push(move)

    def check(self, key, out):
        want = collections.defaultdict(collections.Counter)
        for i, move in self.seen[key]:
            want[move][cell_of(self.games[i].headers)[0]] += 1
        got = {m["uci"]: cells(m["cells"]) for m in out["moves"]}
        if out["ended"]:
            got[None] = cells(out["ended"])
        self.assertEqual(got, want)
        board = chess.Board(out["fen"])
        self.assertEqual({m["uci"]: m["san"] for m in out["moves"]},
                         {u: board.san(chess.Move.from_uci(u)) for u in want if u})
        # The top games: the highest average ratings first, for each era
        for since, top in zip((0, 2010, 2020), out["top"], strict=True):
            ids = [i for i, _ in self.seen[key] if since == 0 or out["games"].get(i, {}).get("year", 0) >= since
                   or self.games[i].headers["Date"][:4].isdigit() and int(self.games[i].headers["Date"][:4]) >= since]
            ratings = [cell_of(self.games[i].headers)[1] for i in ids]
            self.assertEqual([cell_of(self.games[i].headers)[1] for i in top], sorted(ratings, reverse=True)[:50])
            self.assertLessEqual(set(top), set(ids))

    def test_common_positions(self):
        common = [k for k, v in self.seen.items() if len(v) >= refdb.MIN_GAMES]
        self.assertGreater(len(common), 200)
        for key in common:
            out = self.explorer.position("sample", self.path[key])
            self.assertFalse(out["search"])
            self.check(key, out)

    def test_rare_positions_are_found_by_a_search(self):
        """Including late ones, where castling rights, captures and promotions rule games out early."""
        rare = sorted(k for k, v in self.seen.items() if len(v) < refdb.MIN_GAMES)
        twice = [k for k in rare if len(self.seen[k]) == 2]
        rnd = random.Random(2)
        for key in rnd.sample(rare, 30) + rnd.sample(twice, 10):
            path = self.path[key]
            first = self.explorer.position("sample", path)
            self.assertTrue(first["search"])
            self.assertEqual(first["moves"], [])
            out = self.explorer.position("sample", path, search=True)
            self.assertFalse(out["search"])
            self.check(key, out)
            # It's remembered, so going back to it needs no second search
            self.assertFalse(self.explorer.position("sample", path)["search"])

    def test_a_position_no_game_reached(self):
        out = self.explorer.position("sample", ["a2a4", "h7h5", "a1a3", "h8h6", "a3h3", "h6a6"], search=True)
        self.assertEqual((out["moves"], out["ended"], out["top"]), ([], [], [[], [], []]))

    def test_ratings_of_rare_positions_match_the_index(self):
        """A rare position's figures are worked out here, a common one's by the importer: same rules."""
        key = next(k for k, v in self.seen.items() if len(v) == 5)
        with self.library.using("sample") as reader:
            indexed = reader.position(chess.Board(self.explorer.position("sample", self.path[key])["fen"]))
            replayed = self.explorer._replayed(reader, list(reader.game_ids(indexed)), key)
        got, want = ({m["move"]: m for m in p["moves"]} for p in (replayed, indexed))
        self.assertEqual({k: m["cells"] for k, m in got.items()}, {k: m["cells"] for k, m in want.items()})
        for k, m in want.items():
            self.assertEqual(got[k]["ratings"].keys(), m["ratings"].keys())
            for g, v in m["ratings"].items():
                self.assertAlmostEqual(got[k]["ratings"][g], v, delta=1)

    def test_tree(self):
        def results(path, band, era):
            out = {}
            position = self.explorer.position("sample", path)
            for m in [*position["moves"], {"uci": None, "cells": position["ended"]}]:
                total = [0, 0, 0]
                for cell, n in cells(m["cells"]).items():
                    if cell // 51 >= band and cell // 3 % 17 >= (0, 13, 15)[era]:
                        total[cell % 3] += n
                out[m["uci"]] = total
            return out

        for band, era in ((0, 0), (2, 0), (0, 1), (3, 2)):
            lines = self.explorer.tree("sample", [], band, era)["lines"]
            ends = 0

            def walk(nodes, path, band=band, era=era):
                nonlocal ends
                want = results(path, band, era) if nodes else {}
                self.assertLess(len(path), 5)
                for node in nodes:
                    self.assertEqual(node["result"], want[node["uci"]])
                    self.assertAlmostEqual(node["share"], node["n"] / sum(map(sum, want.values())))
                    walk(node["kids"], [*path, node["uci"]])
                ends += not nodes
            walk(lines, [])
            self.assertTrue(lines)
            self.assertLessEqual(ends, 10)
        with self.assertRaises(ValueError):
            self.explorer.tree("sample", [], band=1)

    def test_game(self):
        for i in (0, 3, 250):
            moves = [m.uci() for m in self.games[i].mainline_moves()]
            game = self.explorer.game("sample", i, moves[:4])
            self.assertEqual((game["moves"], game["white"]), (moves, self.games[i].headers["White"]))
            self.assertEqual(len(game["fens"]), len(moves) + 1)
            self.assertEqual(game["fens"][-1], self.games[i].end().board().fen())
            self.assertEqual(game["at"], min(4, len(moves)))
            self.assertEqual(len(game["san"]), len(moves))

    def test_bad_requests(self):
        for moves in (["e2e5"], ["e2e4", "0000"], ["nonsense"], ["g1f3", "g8f6", "f3g1", "f6g8"] * 200):
            with self.assertRaises(ValueError):
                self.explorer.position("sample", moves)
        with self.assertRaises(ValueError):
            self.explorer.position("../sample", [])

    def test_a_newer_search_replaces_an_older_one(self):
        rare = [self.path[k] for k, v in self.seen.items() if len(v) == 1][:200:20]
        explorer, results = explore.Explorer(self.library), []

        def look(path):
            try:
                results.append(explorer.position("sample", path, search=True)["search"])
            except explore.Superseded:
                results.append("superseded")
        threads = [threading.Thread(target=look, args=(p,)) for p in rare]
        for t in threads:
            t.start()
        for t in threads:
            t.join(30)
        self.assertEqual(len(results), len(rare))
        self.assertIn(False, results)           # the last one asked for is always answered
        self.assertIsNone(explorer._process)    # and none is left running

    def test_removing_waits_for_lookups(self):
        library = refdb.Library(os.path.join(self.tmp.name, "second"), self.bin, threads=2)
        self.addCleanup(library.close)
        library.start(self.source + ".si5")
        wait(library)
        with library.using("sample") as reader:
            thread = threading.Thread(target=library.remove, args=("sample",))
            thread.start()
            time.sleep(0.15)
            self.assertTrue(thread.is_alive())
            self.assertGreater(reader.position(chess.Board())["games"], 400)   # its files are still open
        thread.join(10)
        self.assertEqual(os.listdir(library.root), [])
        with self.assertRaises(ValueError), library.using("sample"):
            pass

    def test_over_http(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        state = server.AppState(
            settings_path=os.path.join(folder.name, "settings.json"),
            progress_path=os.path.join(folder.name, "progress.json"),
            sync_state_path=os.path.join(folder.name, "sync.json"))
        state.refdb = self.library
        state.explorer = explore.Explorer(self.library)
        srv = server.DrillsServer(app_state=state, remote_options={
            "discover": lambda: {"state": "stopped"}, "keep_awake": lambda on: None})
        url = urllib.parse.urlparse(srv.start())
        self.addCleanup(srv.stop)

        def ask(method, path, body=None, token=srv.api_token):
            conn = http.client.HTTPConnection(url.hostname, url.port, timeout=30)
            self.addCleanup(conn.close)
            conn.request(method, path, json.dumps(body) if body is not None else None,
                         {"Content-Type": "application/json", "X-SCID-Token": token})
            r = conn.getresponse()
            return r.status, json.loads(r.read())
        status, start = ask("GET", "/api/explore?db=sample&moves=")
        self.assertEqual((status, len(start["legal"]), start["opening"]), (200, 20, None))
        first = start["moves"][0]["uci"]
        self.assertEqual(ask("GET", f"/api/explore?db=sample&moves={first}")[1]["path"][0]["uci"], first)
        self.assertTrue(ask("GET", "/api/explore/tree?db=sample&moves=&band=2&era=1")[1]["lines"])
        self.assertEqual(ask("GET", "/api/explore/game?db=sample&id=2&moves=")[1]["id"], 2)
        for bad in ("/api/explore?db=none", "/api/explore?db=sample&moves=e2e5", "/api/explore/game?db=sample&id=9999",
                    "/api/explore/tree?db=sample&band=x"):
            self.assertEqual(ask("GET", bad)[0], 400, bad)
        self.assertEqual(ask("POST", "/api/explore/line", {"text": "nf3", "moves": "e2e4,e7e5", "at": 2})[1]["line"][2],
                         {"uci": "g1f3", "san": "Nf3"})
        status, typo = ask("POST", "/api/explore/line", {"text": "Nf9", "moves": "", "at": 0})
        self.assertEqual((status, list(typo)), (200, ["error"]))
        # The same position, reached by moves or set up
        rest = "/api/explore?db=sample&moves="
        there = ask("GET", rest + first)[1]
        fen = urllib.parse.quote(there["fen"])
        self.assertEqual(ask("GET", f"{rest}&start={fen}")[1]["moves"], there["moves"])
        self.assertEqual(ask("GET", f"/api/explore/tree?db=sample&start={fen}")[1],
                         ask("GET", f"/api/explore/tree?db=sample&moves={first}")[1])
        number = there["top"][0][0]
        self.assertEqual(ask("GET", f"/api/explore/game?db=sample&id={number}&start={fen}")[1]["at"], 1)
        self.assertEqual(ask("GET", f"{rest}&start=nonsense")[0], 400)
        rare = next(self.path[k] for k, v in self.seen.items() if len(v) == 1)
        body = {"db": "sample", "moves": ",".join(rare)}
        self.assertEqual(len(ask("POST", "/api/explore/search", body)[1]["games"]), 1)
        self.assertEqual(ask("POST", "/api/explore/search", body, token="wrong")[0], 403)


class TestTypedMoves(unittest.TestCase):
    LINE = "e2e4 e7e5 g1f3 b8c6 f1b5 a7a6".split()

    def read(self, text, at=6):
        line, at, start = explore.read_moves(text, self.LINE, at)
        self.assertEqual(start, "")
        return " ".join(explore.sans(line)), at

    def test_where_moves_go(self):
        ruy = "e4 e5 Nf3 Nc6 Bb5 a6"
        for text, at, want in (
                ("Ba4 Nf6", 6, (f"{ruy} Ba4 Nf6", 8)),          # on from the board
                ("Nf6", 3, ("e4 e5 Nf3 Nf6", 4)),               # replacing what followed
                ("Nc6", 3, (ruy, 4)),                           # already next: the rest stays
                ("3. Bc4 Bc5", 6, ("e4 e5 Nf3 Nc6 Bc4 Bc5", 6)),
                ("3... Nf6", 1, ("e4 e5 Nf3 Nc6 Bb5 Nf6", 6)),
                ("3…Nf6", 6, ("e4 e5 Nf3 Nc6 Bb5 Nf6", 6)),
                ("1.d4", 6, ("d4", 1)),
                ("1 d4 d5 2 c4", 0, ("d4 d5 c4", 3))):
            self.assertEqual(self.read(text, at), want, text)

    def test_forgiving(self):
        for text in ("e4 c5 Nf3", "e4 c5 nf3", "e2e4 c7c5 g1f3", "e2-e4 c7-c5 Ng1-f3", "e4! c5?! ♘f3+", "1.e4 c5 2.Nf3 *"):
            self.assertEqual(self.read(text, 0), ("e4 c5 Nf3", 3), text)
        castled = "e4 e5 Nf3 Nc6 Bb5 a6 O-O"
        for text in ("O-O", "0-0", "o-o", "e1g1"):
            self.assertEqual(self.read(text), (castled, 7), text)
        # A small b is the pawn if it can move there, and otherwise the bishop
        self.assertEqual(self.read("b4 c5 e3 d5 bc5", 0)[0], "b4 c5 e3 d5 bxc5")
        self.assertEqual(self.read("e4 e5 bc4", 0)[0], "e4 e5 Bc4")

    def test_a_whole_pgn(self):
        pgn = ('[Event "x (y"]\n[Site "z"]\n\n1. d4 {a (note)} Nf6 $1 2. c4 e6 (2... g6 3. Nc3 (3. f3)) 3. Nc3 ; more\n'
               'Bb4 1/2-1/2\n\n[Event "2"]\n\n1. e4 e5 *')
        self.assertEqual(self.read(pgn, 3), ("d4 Nf6 c4 e6 Nc3 Bb4", 6))

    def test_refusals_say_why(self):
        for text, at, why in (
                ("Nf9", 0, "isn't a move"), ("e5", 0, "isn't legal in the start position"),
                ("Nf6 Qa5", 3, "Qa5 isn't legal after 2…Nf6"), ("d4", 1, "after 1.e4"),
                ("1. d4 d5 2. Nf3 Nf6 3. Nd2", 0, "Nd2 could be Nbd2 or Nfd2"),
                ("9. e4", 2, "hasn't got as far as move 9"), ("0. e4", 0, "move 0"),
                ("", 0, "no moves"), ("1. *", 0, "no moves"), (chess.STARTING_FEN.replace("KQ", "RQ"), 0, "isn't a position"),
                ("8/8/8/8/8/8/8/8 w - - 0 1", 0, "isn't possible"),
                ("Nf3 Nf6 Ng1 Ng8 " * 160, 0, "Too many")):
            with self.assertRaisesRegex(ValueError, why, msg=text):
                explore.read_moves(text, self.LINE, at)


class TestSetUpPositions(unittest.TestCase):
    TRAP = "r1bqk1nr/pppp1ppp/8/2b5/2BpP3/8/PPPP1PPP/RNBQ1RK1 w kq - 2 6"
    FIRST = "6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1"      # a book's diagram: its own move 1

    def test_a_pasted_position_is_a_new_start(self):
        self.assertEqual(explore.read_moves(f" {self.TRAP}\n", ["e2e4"], 1), ([], 0, self.TRAP))
        self.assertEqual(explore.read_moves(chess.STARTING_FEN, ["e2e4"], 1), ([], 0, ""))
        board = self.TRAP.split()[0]
        self.assertTrue(explore.read_moves(board, [], 0)[2].startswith(board))

    def test_a_pgn_brings_its_position(self):
        pgn = f'[SetUp "1"]\n[FEN "{self.TRAP}"]\n\n6. Bxf7+ Kxf7 7. Qh5+ *'
        self.assertEqual(explore.read_moves(pgn, ["e2e4"], 1), (["c4f7", "e8f7", "d1h5"], 3, self.TRAP))

    def test_move_numbers_count_from_the_position(self):
        line = ["c4f7", "e8f7", "d1h5"]
        read = lambda text, start=self.TRAP: explore.read_moves(text, line, 3, start)  # noqa: E731
        self.assertEqual(read("g6"), ([*line, "g7g6"], 4, self.TRAP))
        self.assertEqual(read("6... Kf8"), (["c4f7", "e8f8"], 2, self.TRAP))
        with self.assertRaisesRegex(ValueError, "starts after move 3"):
            read("3. Bb5")
        with self.assertRaisesRegex(ValueError, "Ke2 isn't legal after 7.Qh5"):
            read("Ke2")
        # From move one again
        self.assertEqual(read("1. e4 e5"), (["e2e4", "e7e5"], 2, ""))

    def test_move_one_of_a_diagram(self):
        self.assertEqual(explore.read_moves("1. Ra8#", [], 0, self.FIRST), (["a1a8"], 1, self.FIRST))
        self.assertEqual(explore.read_moves("1. e4", [], 0, self.FIRST), (["e2e4"], 1, ""))

    def test_queenside_castling_promotion_draw_result_and_custom_material(self):
        # Queenside castling spellings (0-0-0, o-o-o, 000)
        fen = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1"
        for text in ("O-O-O", "0-0-0", "o-o-o", "000"):
            self.assertEqual(explore.read_moves(text, [], 0, fen), (["e1c1"], 1, fen))
        # Promotion + result token
        promo = "7k/P7/8/8/8/8/8/7K w - - 0 1"
        self.assertEqual(explore.read_moves("1. a8=Q+ 1/2-1/2", [], 0, promo), (["a7a8q"], 1, promo))
        self.assertEqual(explore.read_moves("1. a8=N ½-½", [], 0, promo), (["a7a8n"], 1, promo))
        # Custom exercise with extra pieces (STATUS_TOO_MUCH_MATERIAL) is accepted
        many_n = "k7/8/8/8/8/2NNNNNN/2NNNNNN/7K w - - 0 1"
        self.assertEqual(explore.start_board(many_n).fen(), many_n)


class TestExplorerCrossPlatform(unittest.TestCase):
    """Cross-platform Explorer tests backed by a synthetic FORMAT=1 DB (no Windows csc.exe needed)."""

    def setUp(self):
        import refdb_sample
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(self.tmp.name, "databases")
        self.bin = os.path.join(self.tmp.name, "bin")
        games = [
            {"moves": "e2e4 e7e5 g1f3 b8c6 f1b5 a7a6", "white": "Alpha", "black": "Beta",
             "event": "Cup", "white_elo": 2650, "black_elo": 2620, "year": 2023, "result": "1-0"},
            {"moves": "e2e4 e7e5 g1f3 b8c6 f1b5 g8f6", "white": "Gamma", "black": "Delta",
             "event": "Cup", "white_elo": 2500, "black_elo": 2480, "year": 2015, "result": "1/2-1/2"},
            {"moves": "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5", "white": "Eps", "black": "Zeta",
             "event": "Open", "white_elo": 2300, "black_elo": 2280, "year": 2000, "result": "0-1"},
            {"moves": "e2e4 c7c5 g1f3 d7d6", "white": "Sic1", "black": "Sic2",
             "event": "Open", "white_elo": 2450, "black_elo": 2440, "year": 2021, "result": "1-0"},
            {"moves": "e2e4 c7c5 g1f3 d7d6", "white": "Sic3", "black": "Sic4",
             "event": "Open", "white_elo": 2450, "black_elo": 2440, "year": 2021, "result": "0-1"},
            {"moves": "e2e4 c7c5 g1f3 d7d6", "white": "Sic5", "black": "Sic6",
             "event": "Open", "white_elo": 2450, "black_elo": 2440, "year": 2021, "result": "1/2-1/2"},
            # Rare line (only 1 game -> below MIN_GAMES)
            {"moves": "a2a4 h7h5", "white": "RareW", "black": "RareB",
             "event": "Rare", "white_elo": 2100, "black_elo": 2100, "year": 2022, "result": "1-0"},
        ]
        refdb_sample.build_refdb(os.path.join(self.root, "sample"), games, name="Sample")
        self.lib = refdb.Library(self.root, self.bin)
        self.addCleanup(self.lib.close)
        self.xp = explore.Explorer(self.lib)
        self.addCleanup(self.xp.close)

    def test_position_tree_and_game_playback(self):
        out = self.xp.position("sample", ["e2e4"])
        self.assertFalse(out["search"])
        self.assertEqual({m["uci"] for m in out["moves"]}, {"e7e5", "c7c5"})
        self.assertEqual(len(out["games"]), 6)
        self.assertEqual(out["top"][0][0], 0)  # highest rated game (2650+2620) first

        # Tree view returns ranked opening lines, and rejects invalid era
        tree = self.xp.tree("sample", ["e2e4"], band=0, era=0)
        self.assertTrue(tree["lines"])
        with self.assertRaises(ValueError):
            self.xp.tree("sample", ["e2e4"], band=0, era=99)

        # Rare position reports search=True until searched
        rare = self.xp.position("sample", ["a2a4"])
        self.assertTrue(rare["search"])
        self.assertEqual(rare["moves"], [])

        # Opening a game lands at the position requested
        g = self.xp.game("sample", 0, ["e2e4", "e7e5"])
        self.assertEqual((g["white"], g["at"]), ("Alpha", 2))

    def test_rare_search_caches_invalidates_and_handles_errors(self):
        calls = []

        def fake_find(_folder, _board, _key):
            calls.append(1)
            return [6]

        self.xp._find = fake_find
        first = self.xp.position("sample", ["a2a4"], search=True)
        self.assertFalse(first["search"])
        self.assertEqual(first["moves"][0]["uci"], "h7h5")
        self.assertEqual(set(first["games"]), {6})

        second = self.xp.position("sample", ["a2a4"], search=True)
        self.assertEqual(len(calls), 1)  # served from _rare cache
        self.assertEqual(set(second["games"]), {6})

        # Calling position(search=False) now finds the cached rare result
        pos = self.xp.position("sample", ["a2a4"], search=False)
        self.assertFalse(pos["search"])
        self.assertEqual(set(pos["games"]), {6})

        # Updating imported timestamp invalidates _rare cache
        self.lib.reader("sample").meta["imported"] += 1
        self.xp.position("sample", ["a2a4"], search=True)
        self.assertEqual(len(calls), 2)

        # Error from _find propagates cleanly
        def boom(_folder, _board, _key):
            raise RuntimeError("finder crashed")

        self.xp._find = boom
        self.lib.reader("sample").meta["imported"] += 1
        with self.assertRaisesRegex(RuntimeError, "finder crashed"):
            self.xp.position("sample", ["a2a4"], search=True)


class TestOptions(unittest.TestCase):
    def test_only_known_choices_are_kept(self):
        good = {"db": "x", "band": 3, "era": 1, "side": "black", "view": "tree", "chart": "rating"}
        self.assertEqual(server.explorer_options(good), good)
        self.assertEqual(server.explorer_options({"db": 4, "band": 1, "era": "2", "side": [], "more": 1}), {})
        self.assertEqual(server.explorer_options("nonsense"), {})

    def test_the_games_page_remembers_only_what_it_knows(self):
        good = {"panes": {"left": 40.5, "note": 60.0}, "game": "g1",
                "list": {"book": "mine/OTB", "sort": "date", "down": True, "columns": ["date", "white"]}}
        self.assertEqual(server.games_page_options(good), good)
        self.assertEqual(server.games_page_options({"panes": {"left": "x", "list": float("nan"), "other": 3, "note": True},
                                                    "list": {"book": "b"}, "game": None}), {"panes": {}})
        self.assertEqual(server.games_page_options([1]), {})


if __name__ == "__main__":
    unittest.main()
