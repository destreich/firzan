"""Tests for refdb.py and importer.cs: every count in an imported database against a plain recount."""
import collections
import glob
import json
import os
import sys
import tempfile
import time
import unittest
import unittest.mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
sys.path.insert(0, os.path.dirname(__file__))

import chess
import chess.polyglot

import refdb
import scid5_sample

HAVE_COMPILER = any(os.path.isfile(c) for c in refdb.COMPILERS)


def wait(library, timeout=90):
    end = time.time() + timeout
    while library.status()["state"] == "running" and time.time() < end:
        time.sleep(0.02)
    return library.status()


def cell_of(headers):
    we, be, year = int(headers["WhiteElo"]), int(headers["BlackElo"]), headers["Date"][:4]
    rating = (we + be) / 2 if we and be else 0
    band = 0 if not rating else 1 if rating < 2200 else 2 if rating < 2400 else 3 if rating < 2600 else 4
    period = 0 if year == "????" else 1 if int(year) < 1955 else min(16, (int(year) - 1955) // 5 + 2)
    return (band * 17 + period) * 3 + ["1-0", "0-1", "1/2-1/2"].index(headers["Result"]), rating


@unittest.skipUnless(HAVE_COMPILER, "needs Windows' C# compiler")
class TestImport(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.bin = os.path.join(cls.tmp.name, "bin")
        cls.source = os.path.join(cls.tmp.name, "Sample_Games")
        cls.games = scid5_sample.random_games(700)
        scid5_sample.write(cls.source, cls.games)
        cls.library = refdb.Library(os.path.join(cls.tmp.name, "databases"), cls.bin, threads=3)
        cls.addClassCleanup(cls.library.close)
        cls.library.start(cls.source + ".si5")
        cls.result = wait(cls.library)

    def new_library(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        library = refdb.Library(os.path.join(folder.name, "databases"), self.bin, threads=2)
        self.addCleanup(library.close)
        return library

    def test_import_finishes_and_is_listed(self):
        self.assertEqual((self.result["state"], self.result["error"]), ("done", None))
        self.assertEqual(self.result["fraction"], 1.0)
        (db,) = self.library.databases()
        self.assertEqual((db["id"], db["name"], db["games"]), ("sample-games", "Sample Games", len(self.games)))
        self.assertFalse(db["source_changed"] or db["outdated"])
        self.assertEqual(sum(db["skipped"].values()), 0)

    def test_games_keep_their_moves_and_details(self):
        """Every move of every game: castling, en passant, promotions, captures, and past variations."""
        reader = self.library.reader("sample-games")
        self.assertEqual(reader.game_count, len(self.games))
        kinds = collections.Counter()
        for i, game in enumerate(self.games):
            got, h = reader.game(i), game.headers
            self.assertEqual(got["moves"], [m.uci() for m in game.mainline_moves()], i)
            self.assertEqual(
                (got["white"], got["black"], got["event"], got["site"], got["round"], got["result"]),
                (h["White"], h["Black"], h["Event"], h["Site"], h["Round"], h["Result"]))
            self.assertEqual((got["white_elo"], got["black_elo"]), (int(h["WhiteElo"]), int(h["BlackElo"])))
            self.assertEqual(got["year"], 0 if h["Date"].startswith("?") else int(h["Date"][:4]))
            board = game.board()
            for m in game.mainline_moves():
                kinds.update({"castle": board.is_castling(m), "ep": board.is_en_passant(m), "promo": bool(m.promotion)})
                board.push(m)
        self.assertTrue(all(kinds[k] > 5 for k in ("castle", "ep", "promo")), kinds)

    def test_every_position_matches_a_recount(self):
        want = collections.defaultdict(list)    # position -> [(game, move played or None)]
        for i, game in enumerate(self.games):
            board, seen = game.board(), set()
            for move in [*game.mainline_moves(), None]:
                key = chess.polyglot.zobrist_hash(board)
                if key not in seen:
                    seen.add(key)
                    want[key].append((i, move.uci() if move else None, board.fen()))
                if move:
                    board.push(move)
        want = {k: v for k, v in want.items() if len(v) >= refdb.MIN_GAMES}
        reader = self.library.reader("sample-games")
        self.assertEqual(reader.position_count, len(want))
        self.assertGreater(len(want), 300)
        for entries in want.values():
            position = reader.position(chess.Board(entries[0][2]))
            self.assertEqual(list(reader.game_ids(position)), [g for g, _, _ in entries])
            cells, ratings = collections.defaultdict(collections.Counter), collections.defaultdict(list)
            for g, move, _ in entries:
                cell, rating = cell_of(self.games[g].headers)
                cells[move][cell] += 1
                if rating:
                    period = cell // 3 % 17
                    ratings[move, cell // 51 * 3 + (period >= 13) + (period >= 15)].append(rating)
            self.assertEqual({m["move"]: m["cells"] for m in position["moves"]}, cells)
            got = {(m["move"], k): v for m in position["moves"] for k, v in m["ratings"].items()}
            self.assertEqual(got.keys(), ratings.keys())
            for k, v in got.items():
                self.assertAlmostEqual(v, sum(ratings[k]) / len(ratings[k]), delta=0.51)
            played = [sum(m["cells"].values()) for m in position["moves"] if m["move"]]
            self.assertEqual(played, sorted(played, reverse=True))

    def test_rare_and_unknown_positions(self):
        reader = self.library.reader("sample-games")
        self.assertIsNone(reader.position(chess.Board("8/8/8/4k3/8/4K3/8/8 w - - 0 1")))
        with self.assertRaises(IndexError):
            reader.game(len(self.games))

    def test_low_memory_gives_the_same_files(self):
        """More passes over the games must not change anything."""
        library = self.new_library()
        with unittest.mock.patch.object(refdb, "MEMORY_MB", 0), unittest.mock.patch.object(library, "threads", 1):
            library.start(self.source + ".si5")
            self.assertEqual(wait(library)["state"], "done")
        a, b = (os.path.join(lib.root, "sample-games") for lib in (self.library, library))
        for name in ("games.bin", "moves.bin", "keys.bin", "offsets.bin", "tree.bin", "players.bin"):
            with open(os.path.join(a, name), "rb") as f, open(os.path.join(b, name), "rb") as g:
                self.assertEqual(f.read(), g.read(), name)

    def test_engine_deleted_and_custom_games_are_left_out(self):
        games = scid5_sample.random_games(12, seed=4)
        for i, (white, date) in enumerate([("Hannibal 1.3 x64 4CPU", "2013.01.01"), ("Comp Fritz", "1995.01.01"),
                                           ("Fritz", "2001.01.01"), ("Fritz", "1890.01.01"),
                                           ("Fritz, Manfred", "2001.01.01"), ("NN", "2001.01.01")]):
            games[i].headers["White"], games[i].headers["Date"] = white, date
        games[6].headers["Deleted"] = "1"
        games[7] = chess.pgn.Game.without_tag_roster()
        games[7].headers.update(games[8].headers)
        games[7].setup(chess.Board("8/8/8/4k3/8/4K3/4P3/8 w - - 0 1"))
        games[8].headers["Result"] = "*"
        base = os.path.join(self.tmp.name, "mixed")
        scid5_sample.write(base, games)
        library = self.new_library()
        library.start(base + ".si5")
        self.assertEqual(wait(library)["error"], None)
        (db,) = library.databases()
        self.assertEqual(db["skipped"], {"engine": 3, "custom_start": 1, "deleted": 1, "empty": 0, "unreadable": 0})
        reader = library.reader("mixed")
        self.assertEqual([reader.game(i, moves=False)["white"] for i in range(3)], ["Fritz", "Fritz, Manfred", "NN"])
        # A game without a result is kept, but not counted
        self.assertEqual((reader.game_count, reader.position(chess.Board())["games"]), (7, 6))

    def test_update_replaces_only_when_complete(self):
        library = self.new_library()
        base = os.path.join(self.tmp.name, "growing")
        scid5_sample.write(base, self.games[:50])
        library.start(base + ".si5")
        wait(library)
        self.assertEqual(library.reader("growing").game_count, 50)   # its files are open during the update
        scid5_sample.write(base, self.games[:80])
        self.assertTrue(library.databases()[0]["source_changed"])
        library.start(base + ".si5", replace="growing")
        self.assertEqual(wait(library)["state"], "done")
        self.assertEqual(library.reader("growing").game_count, 80)
        # A damaged new version leaves the old one alone
        with open(base + ".sn5", "ab") as f:
            f.write(b"\xff\xff")
        library.start(base + ".si5", replace="growing")
        status = wait(library)
        self.assertEqual((status["state"], status["error"]), ("failed", "The names file is damaged"))
        self.assertEqual(library.reader("growing").game_count, 80)
        self.assertEqual(os.listdir(library.root), ["growing"])

    def test_damaged_games_are_skipped_not_fatal(self):
        base = os.path.join(self.tmp.name, "damaged")
        scid5_sample.write(base, self.games[:200])
        with open(base + ".sg5", "r+b") as f:
            data = bytearray(f.read())
            for i in range(500, len(data), 97):
                data[i] ^= 0x5A
            f.seek(0)
            f.write(data)
        library = self.new_library()
        library.start(base + ".si5")
        self.assertEqual(wait(library)["error"], None)
        self.assertGreater(library.databases()[0]["skipped"]["unreadable"], 20)

    def test_cancel_leaves_nothing_behind(self):
        library = self.new_library()
        with self.assertRaises(ValueError):
            library.start(os.path.join(self.tmp.name, "nothing.si5"))
        library.start(self.source + ".si5")
        with self.assertRaises(ValueError):
            library.start(self.source + ".si5")   # one at a time
        self.assertTrue(library.cancel(wait=20))
        self.assertEqual(library.status()["state"], "cancelled")
        self.assertEqual(os.listdir(library.root), [])
        self.assertFalse(library.cancel())

    def test_remove_and_ids(self):
        library = self.new_library()
        for _ in range(2):
            library.start(self.source + ".si5")
            wait(library)
        self.assertEqual([d["id"] for d in library.databases()], ["sample-games", "sample-games-2"])
        library.reader("sample-games")
        for bad in ("..", "", None, "../sample-games", "missing"):
            with self.assertRaises(ValueError):
                library.remove(bad)
        library.remove("sample-games")
        self.assertEqual(os.listdir(library.root), ["sample-games-2"])

    def test_interrupted_imports_are_cleaned_up(self):
        library = self.new_library()
        library.start(self.source + ".si5")
        wait(library)
        library.close()
        root = library.root
        os.makedirs(os.path.join(root, "half.importing"))
        os.rename(os.path.join(root, "sample-games"), os.path.join(root, "sample-games.old"))   # stopped mid-swap
        os.makedirs(os.path.join(root, "removed.old"))
        refdb.Library(root, self.bin)
        self.assertEqual(os.listdir(root), ["sample-games"])

    def test_importer_is_built_once_per_version(self):
        exe = refdb.importer_exe(self.bin)
        self.assertEqual(glob.glob(os.path.join(self.bin, "importer-*")), [exe])
        self.assertEqual(refdb.importer_exe(self.bin), exe)

    def test_status_is_json(self):
        json.dumps({"databases": self.library.databases(), "import": self.library.status()})


if __name__ == "__main__":
    unittest.main()
