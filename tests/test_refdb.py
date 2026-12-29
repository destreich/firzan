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

    def test_a_database_renamed_while_it_is_updated_keeps_the_new_name(self):
        library = self.new_library()
        library.start(self.source + ".si5")
        db_id = wait(library)["id"]
        real = library._run_importer

        def renamed_meanwhile(job, command):
            library.rename(db_id, "My games")
            return real(job, command)
        with unittest.mock.patch.object(library, "_run_importer", renamed_meanwhile):
            library.start(self.source + ".si5", replace=db_id)
            self.assertEqual(wait(library)["state"], "done")
        self.assertEqual([d["name"] for d in library.databases()], ["My games"])
        library.start(self.source + ".si5", replace=db_id)
        wait(library)
        self.assertEqual([d["name"] for d in library.databases()], ["My games"])

    def import_pgn(self, text, name="games"):
        """(database, its games) for a PGN file with this text."""
        path = os.path.join(self.tmp.name, f"{name}.pgn")
        with open(path, "wb") as f:
            f.write(text if isinstance(text, bytes) else text.encode())
        library = self.new_library()
        library.start(path)
        self.assertEqual(wait(library)["error"], None)
        reader = library.reader(name)
        return library.databases()[0], [reader.game(i) for i in range(reader.game_count)]

    def test_pgn_gives_the_same_database(self):
        scid5_sample.write_pgn(self.source + ".pgn", self.games)
        library = self.new_library()
        library.start(self.source + ".pgn")
        self.assertEqual(wait(library)["error"], None)
        self.assertEqual(library.status()["unit"], "bytes")
        self.assertFalse(library.databases()[0]["source_changed"])
        a, b = (os.path.join(lib.root, "sample-games") for lib in (self.library, library))
        for name in ("games", "moves", "keys", "offsets", "tree", "players", "events", "sites", "rounds"):
            with open(os.path.join(a, f"{name}.bin"), "rb") as f, open(os.path.join(b, f"{name}.bin"), "rb") as g:
                self.assertEqual(f.read(), g.read(), name)
        with open(self.source + ".pgn", "a", encoding="utf-8") as f:
            f.write("\n")
        self.assertTrue(library.databases()[0]["source_changed"])

    TAGS = '[Event "E"]\n[White "A"]\n[Black "B"]\n[Result "1-0"]\n\n'

    def test_pgn_as_people_write_it(self):
        t = self.TAGS
        cases = {
            "Mac lines": ((t + "1. e4 {hi\r there} e5 ; note\r2. Nf3 1-0\n\n" + t + "1. d4 *").replace("\n", "\r"),
                          ["e2e4 e7e5 g1f3", "d2d4"]),
            "Windows lines": ((t + "1. e4\ne5 1-0\n\n" + t + "1. d4 1-0\n").replace("\n", "\r\n"), ["e2e4 e7e5", "d2d4"]),
            "byte order mark": ("\ufeff" + t + "1.e4 1-0", ["e2e4"]),
            "variations and signs": (t + "1. e4! $1 N e5?! += 2. Nf3 (2. f4 exf4 (2... d5 3. exd5) 3. Bc4) 2... Nc6 +/- "
                                         "3. Bb5 a6 1-0", ["e2e4 e7e5 g1f3 b8c6 f1b5 a7a6"]),
            "en passant": (t + "1. e4 a6 2. e5 d5 3. exd6e.p. h6 4. dxc7 1-0", ["e2e4 a7a6 e4e5 d7d5 e5d6 h7h6 d6c7"]),
            "zeros, long moves": (t + "1. Ng1-f3 d5 2. g3 Nc6 3. Bg2 Bg4 4. 0-0 Qd7 5. d3 0-0-0 1-0",
                                  ["g1f3 d7d5 g2g3 b8c6 f1g2 c8g4 e1g1 d8d7 d2d3 e8c8"]),
            "a null move ends the moves": (t + "1. e4 -- 2. d4 1-0", ["e2e4"]),
            "no result": ('[Event "x"]\n[White "A"]\n\n1. e4 e5\n\n' + t + "1. c4 1-0", ["e2e4 e7e5", "c2c4"]),
            "text after the games": (t + "1. e4 1-0\n\nsome notes\n% a line to skip\n", ["e2e4"]),
        }
        for name, (text, want) in cases.items():
            with self.subTest(name):
                self.assertEqual([" ".join(g["moves"]) for g in self.import_pgn(text)[1]], want)

    def test_pgn_tags(self):
        text = ('[Event "The "Big" Open"] [White "O\\"Neil"] [Black "Müller Ł"]\n[UTCDate "2020.01.02"]\n[Round ""]\n'
                '[WhiteElo "2400"]\n[BlackElo "?"]\n\n1. e4 1/2-1/2\n')
        (game,) = self.import_pgn(text)[1]
        self.assertEqual({k: game[k] for k in ("event", "white", "black", "site", "round", "result")}, {
            "event": 'The "Big" Open', "white": 'O"Neil', "black": "Müller Ł", "site": "?", "round": "", "result": "1/2-1/2"})
        self.assertEqual([game[k] for k in ("year", "month", "day", "white_elo", "black_elo")], [2020, 1, 2, 2400, 0])
        old = self.TAGS.replace('"A"', '"M\xfcller"').encode("cp1252") + b"1. e4 1-0"
        self.assertEqual(self.import_pgn(old)[1][0]["white"], "Müller")

    def test_pgn_games_left_out(self):
        t, moves = self.TAGS, "1. e4 e5 1-0\n\n"
        tag = lambda extra: t.replace("[White", extra + "\n[White") + moves  # noqa: E731
        refused = ["1. e5", "1. Nd2", "1. e4 e5 2. Bb5 a6 3. Bxd7 Ke7 4. Bc8+ Kd7", "1. O-O", "1. d4 e6 2. Nc3 Bb4 3. Nb5",
                   "1. e4 {never closed"]
        db, games = self.import_pgn(
            tag('[FEN "8/8/8/4k3/8/4K3/4P3/8 w - - 0 1"]') + tag('[Variant "Chess960"]')
            + tag('[WhiteTitle "BOT"]') + t.replace('"A"', '"Stockfish 15"') + moves
            + t + "1-0\n\n" + "".join(f"{t}{m} 1-0\n\n" for m in refused)
            + tag('[Variant "Standard"]') + tag(f'[FEN "{chess.STARTING_FEN}"]'))
        self.assertEqual(db["skipped"], {"engine": 2, "custom_start": 2, "deleted": 0, "empty": 1, "unreadable": 6})
        self.assertEqual(len(games), 2)

    def test_pgn_cut_into_blocks(self):
        """A game's first tag at each place around the end of a block of the file (8 MB)."""
        t, block = self.TAGS, 1 << 23
        for at in (-10, -8, -1, 0, 1):
            first = t + "1. e4 {"
            first += "x" * (block + at - len(first) - 8) + "} e5 1-0"[:7] + "\n"
            self.assertEqual(len(first), block + at)
            got = self.import_pgn(first + t + "1. d4 1-0\n" + t + "1. c4 1-0")[1]
            self.assertEqual([g["moves"][0] for g in got], ["e2e4", "d2d4", "c2c4"], at)

    def test_what_can_be_imported(self):
        library = self.new_library()
        for name, why in (("games.zip", "Unpack"), ("nothing.pgn", "isn't there"), ("nothing.si5", "same folder")):
            with self.assertRaisesRegex(ValueError, why):
                library.start(os.path.join(self.tmp.name, name))
        for text, why in (("", "empty"), ("just some text", "No readable games")):
            path = os.path.join(self.tmp.name, "bad.pgn")
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
            library.start(path)
            self.assertRegex(wait(library)["error"], why)
        self.assertEqual(library.databases(), [])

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


class TestSyntheticRefDBCrossPlatform(unittest.TestCase):
    """Cross-platform tests for Reader and Library using a pure-Python FORMAT=1 database."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(self.tmp.name, "databases")
        self.bin = os.path.join(self.tmp.name, "bin")
        os.makedirs(self.root)

    def _games(self, count=10):
        out = []
        for i in range(count):
            out.append({
                "moves": "e2e4 e7e5 g1f3 b8c6" if i % 2 == 0 else "d2d4 d7d5 c2c4 e7e6",
                "white": f"White{i % 3}" if i else "",  # i==0 tests sentinel 0xFFFFFFFF
                "black": f"Black{i % 3}",
                "event": "Open",
                "site": "Paris",
                "round": str(i + 1),
                "white_elo": 2400 + (i % 5) * 50,
                "black_elo": 2400 + (i % 4) * 50,
                "year": 2005 + (i % 20),
                "month": 6,
                "day": 15,
                "result": ("1-0", "0-1", "1/2-1/2")[i % 3],
            })
        return out

    def test_reader_decodes_positions_names_and_top_from_records(self):
        import refdb_sample
        folder = os.path.join(self.root, "big")
        # Build enough identical-opening games to exceed TOP_FROM (5000) so the `top` branch runs
        games = [
            {"moves": "e2e4 e7e5", "white": "Carlsen", "black": "Nakamura", "event": "World",
             "white_elo": 2700 + (i % 150), "black_elo": 2700 + (i % 120),
             "year": 2005 + (i % 21), "result": ("1-0", "0-1", "1/2-1/2")[i % 3]}
            for i in range(refdb.TOP_FROM + 5)
        ]
        refdb_sample.build_refdb(folder, games, name="Big DB")
        reader = refdb.Reader(folder)
        self.addCleanup(reader.close)
        self.assertEqual(reader.game_count, refdb.TOP_FROM + 5)
        pos = reader.position(chess.Board())
        self.assertIsNotNone(pos)
        self.assertEqual(pos["games"], refdb.TOP_FROM + 5)
        self.assertIsNotNone(pos["top"])
        self.assertEqual([len(era) for era in pos["top"]], [50, 50, 50])
        # Era 2 (2020+) top games must all be from >= 2020
        for gid in pos["top"][2]:
            self.assertGreaterEqual(reader.game(gid, moves=False)["year"], 2020)
        ids = list(reader.game_ids(pos))
        self.assertEqual(len(ids), refdb.TOP_FROM + 5)
        self.assertEqual(ids[0], 0)
        self.assertEqual(ids[-1], refdb.TOP_FROM + 4)

    def test_reader_handles_missing_name_sentinel_out_of_range_and_corrupt_open(self):
        import refdb_sample
        folder = os.path.join(self.root, "small")
        refdb_sample.build_refdb(folder, self._games(6), name="Small DB")
        reader = refdb.Reader(folder)
        self.addCleanup(reader.close)
        g0 = reader.game(0, moves=True)
        self.assertEqual(g0["white"], "")  # 0xFFFFFFFF sentinel
        self.assertEqual(g0["moves"], ["e2e4", "e7e5", "g1f3", "b8c6"])
        self.assertEqual(reader._name("players", 99999), "")
        with self.assertRaises(IndexError):
            reader.game(99)
        with self.assertRaises(IndexError):
            reader.game(-1)

        bad = os.path.join(self.root, "broken")
        os.makedirs(bad)
        with open(os.path.join(bad, "meta.json"), "w", encoding="utf-8") as f:
            f.write("{}")
        with self.assertRaises(OSError):
            refdb.Reader(bad)

    def test_library_databases_outdated_corrupt_rename_remove_and_dismiss(self):
        import refdb_sample
        refdb_sample.build_refdb(os.path.join(self.root, "good"), self._games(6), name="Master")
        refdb_sample.build_refdb(os.path.join(self.root, "old"), self._games(6), name="Old", format_version=0)
        os.makedirs(os.path.join(self.root, "corrupt"))
        with open(os.path.join(self.root, "corrupt", "meta.json"), "w", encoding="utf-8") as f:
            f.write("{bad json")

        lib = refdb.Library(self.root, self.bin)
        self.addCleanup(lib.close)
        dbs = {d["id"]: d for d in lib.databases()}
        self.assertEqual(set(dbs), {"good", "old"})
        self.assertFalse(dbs["good"]["outdated"])
        self.assertTrue(dbs["old"]["outdated"])

        lib.rename("good", "Renamed Master")
        self.assertEqual({d["id"]: d["name"] for d in lib.databases()}["good"], "Renamed Master")
        with self.assertRaises(ValueError):
            lib.rename("good", "   ")
        with self.assertRaises(ValueError):
            lib.remove("../good")
        lib.remove("old")
        self.assertEqual([d["id"] for d in lib.databases()], ["good"])
        lib.dismiss()
        self.assertIsNone(lib.status())


if __name__ == "__main__":
    unittest.main()
