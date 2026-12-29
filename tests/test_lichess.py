"""Tests for lichess.py: reading the export, the cache and incremental fetches (with a fake API),
and matching games to repertoire lines; plus the server's Lichess settings and counts."""
import http.client
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from unittest import mock

import chess

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import lichess
import repertoire
import server

WHITE_PGN = """
[Event "W1 Ruy Lopez"]
[Site "Rep_White"]
[White "Me"]
[Black "Opponent"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 (3... Nf6 4. d3 Bc5 5. c3) 4. Ba4 Nf6 5. O-O Be7 6. Re1 *

[Event "W2 Sicilian"]
[Site "Rep_White"]
[White "Me"]
[Black "Opponent"]
[Result "*"]

1. e4 c5 2. Nf3 d6 (2... Nc6 3. d4) 3. d4 cxd4 4. Nxd4 *
"""

BLACK_PGN = """
[Event "B1 Italian"]
[Site "Rep_Black"]
[White "Opponent"]
[Black "Me"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. d3 Be7 *
"""

DAY = 86400 * 1000
NOW = 1_800_000_000_000


def ucis(san_moves):
    board = chess.Board()
    out = []
    for san in san_moves.split():
        mv = board.parse_san(san)
        out.append(mv.uci())
        board.push(mv)
    return " ".join(out)


def game(gid, san_moves, color="w", res="w", days_ago=1):
    return {"id": gid, "t": NOW - days_ago * DAY, "c": color, "s": "blitz", "r": True, "res": res, "m": ucis(san_moves)}


def api_record(gid, moves, white="me", black="other", created=NOW - DAY, winner=None, **extra):
    rec = {
        "id": gid, "rated": True, "variant": "standard", "speed": "blitz", "createdAt": created, "status": "resign",
        "players": {"white": {"user": {"name": white, "id": white.lower()}},
                    "black": {"user": {"name": black, "id": black.lower()}}},
        "moves": moves,
    }
    if winner:
        rec["winner"] = winner
    rec.update(extra)
    return rec


def load_lines():
    white, _ = repertoire.load_repertoire_pgn_text(WHITE_PGN, db_name="White_Repertoire")
    black, _ = repertoire.load_repertoire_pgn_text(BLACK_PGN, db_name="Black_Repertoire")
    return white + black


class TestReadingTheExport(unittest.TestCase):
    def test_colour_result_and_moves(self):
        g = lichess.game_from_api(api_record("abc", "e4 e5 Nf3", white="Me", winner="black"), "ME")
        self.assertEqual((g["id"], g["c"], g["res"], g["s"], g["r"]), ("abc", "w", "l", "blitz", True))
        self.assertEqual(g["m"], "e2e4 e7e5 g1f3")
        g = lichess.game_from_api(api_record("abd", "d4 d5", white="x", black="me", winner="black"), "me")
        self.assertEqual((g["c"], g["res"]), ("b", "w"))
        g = lichess.game_from_api(api_record("abe", "d4 d5", status="draw"), "me")
        self.assertEqual(g["res"], "d")

    def test_skips_other_games(self):
        self.assertIsNone(lichess.game_from_api(api_record("a", "e4", variant="chess960"), "me"))
        self.assertIsNone(lichess.game_from_api(api_record("b", "e4", initialFen="8/8/8/8/8/8/8/K6k w - - 0 1"), "me"))
        self.assertIsNone(lichess.game_from_api(api_record("c", "e4", status="aborted"), "me"))
        self.assertIsNone(lichess.game_from_api(api_record("d", "e4", white="a", black="b"), "me"))
        self.assertIsNone(lichess.game_from_api(api_record("e", ""), "me"))

    def test_keeps_only_the_opening(self):
        board = chess.Board()
        sans = []
        for _ in range(85):  # knights out and back: 340 plies (> MAX_PLIES)
            for uci in ("g1f3", "g8f6", "f3g1", "f6g8"):
                mv = chess.Move.from_uci(uci)
                sans.append(board.san(mv))
                board.push(mv)
        g = lichess.game_from_api(api_record("long", " ".join(sans)), "me")
        self.assertEqual(len(g["m"].split()), lichess.MAX_PLIES)

    def test_usernames_and_speeds(self):
        self.assertEqual(lichess.clean_username("  DrNykterstein "), "DrNykterstein")
        self.assertEqual(lichess.clean_username("a"), "")
        self.assertEqual(lichess.clean_username("bad name"), "")
        self.assertEqual(lichess.clean_username("x" * 31), "")
        self.assertEqual(lichess.clean_speeds(["rapid", "nonsense", "blitz"]), ["blitz", "rapid"])
        self.assertEqual(lichess.clean_speeds([]), list(lichess.DEFAULT_SPEEDS))


class FakeAPI:
    """Serves records by createdAt within the asked-for since/until, oldest first; records each request."""

    def __init__(self, records=(), error=None):
        self.records = list(records)
        self.calls = []
        self.error = error

    def __call__(self, username, params):
        self.calls.append(dict(params))
        if self.error is not None:
            err, self.error = self.error, None
            raise err
        since = int(params.get("since", 0))
        until = int(params.get("until", 10**15))
        rows = sorted((r for r in self.records if since <= r["createdAt"] <= until), key=lambda r: r["createdAt"])
        return iter(rows)


def held_once():
    """The first file put in place of another is refused, as when OneDrive or a virus scanner has it open."""
    real, refused = os.replace, []

    def replace(src, dst):
        if not refused:
            refused.append(dst)
            raise PermissionError(13, "Access is denied", dst)
        real(src, dst)
    return mock.patch("os.replace", replace)


class TestFetching(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmp.name, "lichess_games.json")

    def tearDown(self):
        self.tmp.cleanup()

    def fetcher(self, api):
        return lichess.Fetcher(self.path, stream=api, sleep=lambda s: None)

    def test_first_fetch_then_only_newer_games(self):
        api = FakeAPI([api_record("g1", "e4 e5", created=NOW - 5 * DAY), api_record("g2", "d4", created=NOW - 2 * DAY)])
        f = self.fetcher(api)
        f.run_now("me", ["blitz", "rapid"], True, 12, now_ms=NOW)
        self.assertEqual([g["id"] for g in f.games("me", ["blitz", "rapid"], True)], ["g1", "g2"])
        first = api.calls[0]
        self.assertEqual(first["since"], NOW - 12 * lichess.MONTH_MS)
        self.assertEqual((first["perfType"], first["rated"], first["sort"]), ("blitz,rapid", "true", "dateAsc"))
        self.assertEqual(f.status()["state"], "idle")
        v = f.version

        # Saved to disk, and the next fetch asks with a week of overlap for late analyses,
        # omitting perfType/rated (avoiding Lichess's search-index lag) and filtering locally
        api.records.extend([
            api_record("g_bullet", "e4", created=NOW + DAY - 2000, speed="bullet"),
            api_record("g_casual", "e4", created=NOW + DAY - 1000, rated=False),
            api_record("g3", "c4", created=NOW + DAY),
        ])
        f2 = self.fetcher(api)
        f2.run_now("me", ["rapid", "blitz"], True, 12, now_ms=NOW + 2 * DAY)
        inc = api.calls[-1]
        self.assertEqual(inc["since"], NOW - 9 * DAY)
        self.assertNotIn("perfType", inc)
        self.assertNotIn("rated", inc)
        self.assertEqual([g["id"] for g in f2.games("me", ["blitz", "rapid"], True)], ["g1", "g2", "g3"])
        self.assertEqual(f2.status()["fetched"], 1)
        self.assertGreater(f.version + f2.version, v)

    def test_longer_period_fetches_the_older_games(self):
        api = FakeAPI([api_record("old", "e4", created=NOW - 300 * DAY), api_record("new", "d4", created=NOW - DAY)])
        f = self.fetcher(api)
        f.run_now("me", ["blitz"], True, 3, now_ms=NOW)
        self.assertEqual([g["id"] for g in f.games("me", ["blitz"], True)], ["new"])
        f.run_now("me", ["blitz"], True, 12, now_ms=NOW)
        self.assertEqual([g["id"] for g in f.games("me", ["blitz"], True)], ["old", "new"])
        self.assertEqual(f.cache.data["fetched_from"], NOW - 12 * lichess.MONTH_MS)
        self.assertEqual(api.calls[-1]["until"], NOW - 3 * lichess.MONTH_MS - 1)

    def test_older_games_a_stopped_fetch_did_not_reach_are_asked_for_again(self):
        api = FakeAPI([api_record("old", "e4", created=NOW - 300 * DAY), api_record("new", "d4", created=NOW - DAY)])
        f = self.fetcher(api)
        f.run_now("me", ["blitz"], True, 3, now_ms=NOW)

        def closing(username, params):   # the app is closed while Lichess sends the older games
            if "until" in params:
                f._stop.set()
            return api(username, params)
        f._stream = closing
        f.run_now("me", ["blitz"], True, 12, now_ms=NOW)
        self.assertEqual([g["id"] for g in f.games("me", ["blitz"], True)], ["new"])
        again = self.fetcher(api)
        again.run_now("me", ["blitz"], True, 12, now_ms=NOW)
        self.assertEqual([g["id"] for g in again.games("me", ["blitz"], True)], ["old", "new"])

    def test_no_games_are_skipped_after_a_break_longer_than_the_period(self):
        api = FakeAPI([api_record("g1", "e4", created=NOW - DAY)])
        f = self.fetcher(api)
        f.run_now("me", ["blitz"], True, 3, now_ms=NOW)
        api.records += [api_record("g2", "d4", created=NOW + 30 * DAY), api_record("g3", "c4", created=NOW + 190 * DAY)]
        later = NOW + 200 * DAY
        f.run_now("me", ["blitz"], True, 3, now_ms=later)
        f.run_now("me", ["blitz"], True, 12, now_ms=later)
        self.assertEqual([g["id"] for g in f.games("me", ["blitz"], True)], ["g1", "g2", "g3"])

    def test_a_connection_that_is_cut_off_is_an_error(self):
        def cut(username, params):
            yield api_record("g1", "e4", created=NOW - DAY)
            raise http.client.IncompleteRead(b"")
        f = self.fetcher(cut)
        f.run_now("me", ["blitz"], True, 12, now_ms=NOW)
        self.assertEqual(f.status()["state"], "error")
        with mock.patch("urllib.request.urlopen", side_effect=http.client.IncompleteRead(b"")), \
                self.assertRaises(lichess.LichessError):
            lichess.fetch_pgn("abcdefgh")

    def test_a_file_that_another_program_holds_for_a_moment_is_saved_after_it(self):
        f = self.fetcher(FakeAPI([api_record("g1", "e4", created=NOW - DAY)]))
        with held_once(), mock.patch("time.sleep"):
            f.run_now("me", ["blitz"], True, 12, now_ms=NOW)
        self.assertEqual(f.status()["state"], "idle")
        self.assertEqual(len(self.fetcher(FakeAPI()).games("me", ["blitz"], True)), 1)

    def test_another_account_or_choice_of_games_starts_over(self):
        api = FakeAPI([api_record("g1", "e4", created=NOW - DAY)])
        f = self.fetcher(api)
        f.run_now("me", ["blitz"], True, 12, now_ms=NOW)
        self.assertEqual(len(f.games("me", ["blitz"], True)), 1)
        self.assertEqual(f.games("someone", ["blitz"], True), [])
        self.assertEqual(f.games("me", ["blitz", "rapid"], True), [])
        api.records = [api_record("h1", "e4", white="someone", created=NOW - DAY)]
        f.run_now("someone", ["blitz"], True, 12, now_ms=NOW)
        self.assertEqual([g["id"] for g in f.games("someone", ["blitz"], True)], ["h1"])
        self.assertNotIn("until", api.calls[-1])  # a fresh first fetch, not "since the last one"

    def test_unknown_account_and_rate_limit(self):
        err404 = urllib.error.HTTPError("u", 404, "Not Found", {}, None)
        self.addCleanup(err404.close)
        f = self.fetcher(FakeAPI(error=err404))
        f.run_now("nobody", ["blitz"], True, 12, now_ms=NOW)
        st = f.status()
        self.assertEqual(st["state"], "error")
        self.assertIn("nobody", st["error"])

        # One 429: wait, then try again
        err429 = urllib.error.HTTPError("u", 429, "Too Many Requests", {}, None)
        self.addCleanup(err429.close)
        api = FakeAPI([api_record("g1", "e4", created=NOW - DAY)], error=err429)
        f = self.fetcher(api)
        f.run_now("me", ["blitz"], True, 12, now_ms=NOW)
        self.assertEqual(f.status()["state"], "idle")
        self.assertEqual(len(api.calls), 2)
        self.assertEqual(len(f.games("me", ["blitz"], True)), 1)

    def test_background_fetch_finishes_and_one_at_a_time(self):
        api = FakeAPI([api_record("g1", "e4", created=NOW - DAY)])
        f = self.fetcher(api)
        self.assertFalse(f.start("", ["blitz"], True, 12))
        self.assertTrue(f.start("me", ["blitz"], True, 12, now_ms=NOW))
        f._thread.join(5)
        self.assertFalse(f.busy())
        self.assertEqual(f.status()["state"], "idle")
        self.assertEqual(f.status()["cached"], 1)


class TestMatching(unittest.TestCase):
    def setUp(self):
        self.lines = load_lines()
        self.by_ref = {(ln.chapter, ln.ref): ln.id for ln in self.lines}

    def analyze(self, games, months=12):
        return lichess.analyze(games, self.lines, months=months, now_ms=NOW)

    def test_book_moves_in_studied_and_unstudied_positions(self):
        studied = {self.by_ref["W1 Ruy Lopez", "main"]: NOW / 1000 - 5 * 86400}
        res = lichess.analyze([
            game("a", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5"),    # the studied line to its end
            game("b", "e4 c5 Bc4"),                                      # 1.e4 studied, then you leave book
            game("c", "e4 e5 Nf3 Nc6 Bc4", days_ago=10),                 # before you studied it
            game("d", "e4 e5 Nf3 Nc6 Bc4 Nf6 d3 Be7", color="b"),
            game("e", "e4 c5 Nf3 a6", days_ago=40),                      # they leave book: not your miss
            game("f", "e4 c5 Bc4", days_ago=61),                         # too long ago
        ], self.lines, months=1, now_ms=NOW, studied=studied)["book_moves"]

        def row(side, when, kind):
            r = res[side][when][kind]
            return r["ok"], r["n"], r["late_ok"], r["late_n"]

        self.assertEqual(row("all", "now", "studied"), (7, 7, 3, 3))
        self.assertEqual(row("White", "now", "new"), (2, 4, 0, 0))
        self.assertEqual(row("Black", "now", "new"), (4, 4, 1, 1))
        self.assertEqual(row("all", "now", "new"), (6, 8, 1, 1))
        # The 30 days before count even when the page covers a shorter period
        self.assertEqual(row("all", "before", "new"), (2, 2, 0, 0))
        self.assertEqual(row("all", "before", "studied"), (0, 0, 0, 0))

    def test_lines_and_chapters_reached(self):
        res = self.analyze([
            game("a", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5"),       # main line to its end
            game("b", "e4 e5 Nf3 Nc6 Bb5 Nf6 d3 Bc5 c3 O-O", res="d"),      # the 3...Nf6 line to its end
            game("c", "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6", res="l"),           # Sicilian main
            game("d", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 d6"),                       # 4...d6: not covered
        ])
        self.assertEqual((res["games"], res["covered"]), (4, 4))
        t = res["totals"]["all"]
        self.assertEqual((t["games"], t["covered"], t["w"], t["d"], t["l"]), (4, 4, 2, 1, 1))
        self.assertEqual((t["end"], t["opp"], t["you"], t["short"]), (3, 1, 0, 0))
        self.assertEqual(t["score"], round(100 * 2.5 / 4))
        self.assertEqual(t["avg_your_moves"], round((6 + 5 + 4 + 4) / 4, 1))
        self.assertEqual(res["totals"]["White"]["games"], 4)
        self.assertEqual(res["totals"]["Black"]["games"], 0)
        self.assertIsNone(res["totals"]["Black"]["score"])
        self.assertEqual(t["no_chapter"]["games"], 0)
        lines = res["lines"]
        self.assertEqual(lines[self.by_ref[("W1 Ruy Lopez", "main")]]["n"], 2)  # a, and d left book on it
        self.assertEqual(lines[self.by_ref[("W1 Ruy Lopez", "3...Nf6")]]["n"], 1)
        self.assertEqual(lines[self.by_ref[("W2 Sicilian", "main")]]["n"], 1)
        chapters = {c["chapter"]: c for c in res["chapters"]}
        self.assertEqual(chapters["W1 Ruy Lopez"]["games"], 3)
        self.assertEqual(chapters["W1 Ruy Lopez"]["score"], round(100 * 2.5 / 3))
        self.assertEqual(chapters["W2 Sicilian"]["games"], 1)
        self.assertEqual(chapters["W2 Sicilian"]["l"], 1)
        self.assertEqual(res["chapters"][0]["chapter"], "W1 Ruy Lopez")  # most played first
        # Your moves from book: 6 + 5 + 4 (+ 4 in game d)
        self.assertEqual(chapters["W1 Ruy Lopez"]["avg_your_moves"], round((6 + 5 + 4) / 3, 1))

    def test_where_you_and_your_opponents_left_book(self):
        res = self.analyze([
            game("y1", "e4 e5 Nf3 Nc6 Bc4 Bc5", days_ago=3),   # you: 3.Bc4 instead of 3.Bb5
            game("y2", "e4 e5 Nf3 Nc6 Bc4 Nf6", days_ago=1),
            game("o1", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 d6"),          # opponent: 4...d6
            game("o2", "e4 e6 d4 d5", color="w"),               # opponent: 1...e6, no French chapter
            game("b1", "c4 e5", color="b"),                     # opponent: 1.c4 against your 1.e4 e5
        ])
        chapter = next(c for c in res["chapters"] if c["chapter"] == "W1 Ruy Lopez")
        self.assertEqual((chapter["you"], chapter["opp"]), (2, 1))
        you = res["you"]
        self.assertEqual(len(you), 1)
        self.assertEqual((you[0]["count"], you[0]["move"], you[0]["book_moves"]), (2, "3.Bc4", ["3.Bb5"]))
        self.assertEqual(you[0]["path"], "1.e4 e5 2.Nf3 Nc6")
        self.assertEqual(you[0]["chapter"], "W1 Ruy Lopez")  # the only chapter after 1...e5
        self.assertIn(you[0]["line_id"], {ln.id for ln in self.lines})
        self.assertEqual([g["id"] for g in you[0]["games"]], ["y2", "y1"])  # newest first
        self.assertEqual(you[0]["games"][0]["url"], "https://lichess.org/y2#4")
        # 1...e6 and 1.c4 left book before any chapter: one game for each side
        for side in ("White", "Black"):
            none = res["totals"][side]["no_chapter"]
            self.assertEqual((none["games"], none["w"], none["score"]), (1, 1, 100))
        self.assertEqual(res["totals"]["all"]["no_chapter"]["games"], 2)
        opp = {r["move"]: r for r in res["opp"]}
        self.assertEqual(set(opp), {"4...d6", "1...e6", "1.c4"})
        self.assertEqual(opp["4...d6"]["chapter"], "W1 Ruy Lopez")
        self.assertEqual(opp["1...e6"]["book_moves"], ["1...c5", "1...e5"])
        self.assertEqual(opp["1.c4"]["side"], "Black")
        self.assertEqual(opp["1.c4"]["path"], "")
        self.assertEqual(opp["1.c4"]["games"][0]["url"], "https://lichess.org/b1/black#0")

    def test_in_book_counts_only_games_that_reach_the_repertoire(self):
        # Every game here has a White repertoire ("covered"); 1.d4 never reaches a chapter
        res = self.analyze([
            game("a", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5"),
            game("z", "d4 d5 c4 e6 Nc3 Nf6"),
        ])
        self.assertEqual((res["games"], res["covered"], res["in_book"]), (2, 2, 1))

    def test_transpositions_stay_in_book(self):
        # 2.Bc4 Nc6 3.Nf3 reaches the Italian position by another move order
        res = self.analyze([game("t", "e4 e5 Bc4 Nc6 Nf3 Nf6 d3 Be7", color="b")])
        self.assertEqual(res["you"], [])
        self.assertEqual(res["opp"], [])
        self.assertEqual(res["chapters"][0]["chapter"], "B1 Italian")
        self.assertEqual(list(res["lines"].values())[0]["n"], 1)

    def test_period_and_missing_repertoire(self):
        res = self.analyze([game("old", "e4 e5", days_ago=200), game("new", "e4 e5", days_ago=10)], months=3)
        self.assertEqual(res["games"], 1)
        res = lichess.analyze([game("x", "e4 e5", color="b")], [ln for ln in self.lines if ln.side == "White"],
                              months=12, now_ms=NOW)
        self.assertEqual((res["games"], res["covered"]), (1, 0))

    def test_a_chapter_counts_only_once_the_game_reaches_its_own_moves(self):
        pirc_pgn = WHITE_PGN + """
[Event "W3 Pirc & Modern"]
[Site "Rep_White"]
[White "Me"]
[Black "Opponent"]
[Result "*"]

1. e4 d6 (1... g6 2. d4 Bg7) 2. d4 Nf6 *
"""
        lines, _ = repertoire.load_repertoire_pgn_text(pirc_pgn, db_name="White_Repertoire")
        res = lichess.analyze([game("a6", "e4 a6 d4"), game("g6", "e4 g6 d4 Bg7 Nc3")], lines, now_ms=NOW)
        self.assertEqual([(c["chapter"], c["games"]) for c in res["chapters"]], [("W3 Pirc & Modern", 1)])
        self.assertEqual(res["opp"][0]["chapter"], "")  # 1...a6 reached no chapter

        # With one chapter, it starts where all its lines part, not at move 1
        ruy, _ = repertoire.load_repertoire_pgn_text(WHITE_PGN.split("[Event \"W2")[0], db_name="White_Repertoire")
        res = lichess.analyze([game("c5", "e4 c5 Nf3"), game("bb5", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6")], ruy, now_ms=NOW)
        self.assertEqual([(c["chapter"], c["games"]) for c in res["chapters"]], [("W1 Ruy Lopez", 1)])

    def test_a_transposition_past_a_chapters_start_still_counts_for_it(self):
        pgn = WHITE_PGN + """
[Event "W4 Philidor"]
[Site "Rep_White"]
[White "Me"]
[Black "Opponent"]
[Result "*"]

1. e4 e5 2. Nf3 d6 3. d4 Nf6 4. Nc3 Nbd7 5. Bc4 *
"""
        lines, _ = repertoire.load_repertoire_pgn_text(pgn, db_name="White_Repertoire")
        # 1...d6 is off book, but 1.e4 d6 2.d4 Nf6 3.Nc3 e5 4.Nf3 reaches the Philidor after 4.Nc3
        res = lichess.analyze([game("p", "e4 d6 d4 Nf6 Nc3 e5 Nf3 Nbd7 Bc4 Be7")], lines, now_ms=NOW)
        self.assertEqual([(c["chapter"], c["games"]) for c in res["chapters"]], [("W4 Philidor", 1)])

    def test_moves_through_a_transposition_count_as_yours(self):
        # After 2.Bc4 (off book), 2...Nc6 3.Nf3 is back in book: your 2...Nc6 counts with your book moves
        res = lichess.analyze([game("t", "e4 e5 Bc4 Nc6 Nf3 Nf6 d3 Be7", color="b")], self.lines, now_ms=NOW)
        self.assertEqual(res["chapters"][0]["avg_your_moves"], 4.0)  # 1...e5 2...Nc6 3...Nf6 4...Be7

    def test_short_game_counts_its_chapter(self):
        res = self.analyze([game("s", "e4 c5 Nf3 d6", res="w")])
        self.assertEqual(res["chapters"][0]["chapter"], "W2 Sicilian")
        self.assertEqual((res["you"], res["opp"]), ([], []))

    def test_a_line_that_ends_where_another_chapter_goes_on(self):
        # B2's line ends in the Scotch position (by 2.d4 exd4 3.Nf3 Nc6); B3 goes on from there
        pgn = BLACK_PGN + """
[Event "B2 Centre Game"]
[Site "Rep_Black"]
[White "Opponent"]
[Black "Me"]
[Result "*"]

1. e4 e5 2. d4 exd4 3. Nf3 Nc6 *

[Event "B3 Scotch"]
[Site "Rep_Black"]
[White "Opponent"]
[Black "Me"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Nxd4 Bc5 5. Nb3 Bb6 *
"""
        lines, _ = repertoire.load_repertoire_pgn_text(pgn, db_name="Black_Repertoire")
        scotch = next(ln.id for ln in lines if ln.chapter == "B3 Scotch")
        res = lichess.analyze([
            game("s", "e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Bc5 Nb3 Bb6 Nc3", color="b"),
            game("c", "e4 e5 d4 exd4 Nf3 Nc6 Nxd4 Bc5 Nb3 Bb6 Nc3", color="b"),  # 2.d4 move order
        ], lines, now_ms=NOW)
        self.assertEqual([(c["chapter"], c["games"]) for c in res["chapters"]], [("B3 Scotch", 2)])
        self.assertEqual(res["lines"], {scotch: {"n": 2, "last": NOW - DAY}})
        self.assertEqual(res["totals"]["Black"]["end"], 2)
        self.assertEqual(res["totals"]["Black"]["avg_your_moves"], 5.0)  # e5 Nc6 exd4 Bc5 Bb6

    def test_games_that_reach_an_opening_before_any_of_its_chapters(self):
        self.assertEqual(lichess.family_of("E1 Ruy Lopez - Main Line (3...a6)"), "Ruy Lopez")
        self.assertEqual(lichess.family_of("E8 Four Knights (3.Nc3 Nf6)"), "E8 Four Knights (3.Nc3 Nf6)")
        pgn = """
[Event "W1 Ruy Lopez - Main"]
[Site "Rep_White"]
[White "Me"]
[Black "Opponent"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O *

[Event "W2 Ruy Lopez - Berlin"]
[Site "Rep_White"]
[White "Me"]
[Black "Opponent"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 Nf6 4. d3 *

[Event "W3 Sicilian"]
[Site "Rep_White"]
[White "Me"]
[Black "Opponent"]
[Result "*"]

1. e4 c5 2. Nf3 *
"""
        lines, _ = repertoire.load_repertoire_pgn_text(pgn, db_name="White_Repertoire")
        res = lichess.analyze([
            game("d6", "e4 e5 Nf3 Nc6 Bb5 d6 O-O", res="d"),  # a Ruy Lopez, but neither chapter
            game("bc4", "e4 e5 Nf3 Nc6 Bc4 Bc5"),             # you played 3.Bc4: no Ruy Lopez
            game("nf3d6", "e4 e5 Nf3 d6 d4"),                 # nor is 2...d6
            game("main", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7"),
        ], lines, now_ms=NOW)
        self.assertEqual([(c["chapter"], c["games"]) for c in res["chapters"]], [("W1 Ruy Lopez - Main", 1)])
        self.assertEqual(len(res["families"]), 1)
        fam = res["families"][0]
        self.assertEqual((fam["family"], fam["side"], fam["games"], fam["d"], fam["score"]),
                         ("Ruy Lopez", "White", 1, 1, 50))
        self.assertEqual(fam["avg_your_moves"], 3.0)  # e4 Nf3 Bb5
        t = res["totals"]["White"]
        self.assertEqual(t["no_chapter"]["games"], 2)
        self.assertEqual(t["covered"], 1 + 1 + 2)

    def test_recent_games_list_orders_newest_first_and_flags_offbook(self):
        g_old = game("old_ruy", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5", days_ago=3, res="w")
        g_mid = game("mid_you", "e4 e5 Nf3 Nc6 Bc4 Bc5", days_ago=2, res="l")
        g_new = game("new_scandi", "e4 d5 exd5 Qxd5", days_ago=1, res="d")
        res = self.analyze([g_old, g_mid, g_new])
        recent = res["recent"]
        self.assertEqual([r["id"] for r in recent], ["new_scandi", "mid_you", "old_ruy"])

        scandi, italian, ruy = recent
        self.assertFalse(scandi["in_book"])
        self.assertEqual(scandi["outcome"], "opp")
        self.assertEqual(scandi["div_move"], "1...d5")
        self.assertEqual(scandi["opening_moves"], "1.e4 d5")
        self.assertEqual(scandi["res"], "d")
        self.assertEqual(scandi["url"], "https://lichess.org/new_scandi#1")

        self.assertTrue(italian["in_book"])
        self.assertEqual(italian["chapter"], "W1 Ruy Lopez")
        self.assertEqual(italian["outcome"], "you")
        self.assertEqual(italian["div_move"], "3.Bc4")
        self.assertEqual(italian["book_moves"], ["3.Bb5"])
        self.assertTrue(italian["line_id"])
        self.assertEqual(italian["url"], "https://lichess.org/mid_you#4")

        self.assertTrue(ruy["in_book"])
        self.assertEqual(ruy["chapter"], "W1 Ruy Lopez")
        self.assertEqual(ruy["outcome"], "end")
        self.assertEqual(ruy["your_moves"], 6)


class TestServerLichess(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        with open(os.path.join(self.tmp.name, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({}, f)
        self.state = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings.json"),
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
        )
        self.api = FakeAPI([api_record("g1", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 d6", white="Me", created=NOW)])
        self.state.lichess._stream = self.api  # never the real Lichess

    def tearDown(self):
        self.state.lichess.stop()
        self.tmp.cleanup()

    def test_settings_are_checked(self):
        cfg = self.state.cfg
        self.assertEqual((cfg["lichess_username"], cfg["lichess_months"], cfg["lichess_rated_only"]), ("", 12, True))
        self.assertEqual(cfg["lichess_speeds"], ["blitz", "rapid", "classical"])
        st = self.state.update_settings({
            "lichess_username": "bad name!", "lichess_months": 7, "lichess_speeds": ["bullet", "hyper"],
            "lichess_rated_only": 0,
        })
        s = st["settings"]
        self.assertEqual((s["lichess_username"], s["lichess_months"], s["lichess_speeds"], s["lichess_rated_only"]),
                         ("", 12, ["bullet"], False))
        self.assertFalse(st["lichess"]["enabled"])
        self.assertEqual(self.api.calls, [])  # no username, no fetch

    def test_username_fetches_and_lines_get_counts(self):
        self.state.openings = load_lines()
        self.state._openings_gen += 1
        st = self.state.update_settings({"lichess_username": "Me", "lichess_months": 0})
        self.assertTrue(st["lichess"]["enabled"])
        self.state.lichess._thread.join(5)
        self.assertEqual(len(self.api.calls), 1)
        st = self.state.get_state_payload()
        self.assertEqual((st["lichess"]["games"], st["lichess"]["covered"]), (1, 1))
        self.assertEqual(st["lichess"]["chapters"][0]["chapter"], "W1 Ruy Lopez")
        played = {r["ref"]: r["played"] for r in st["openings"] if r["chapter"] == "W1 Ruy Lopez"}
        self.assertEqual(played, {"main": 1, "3...Nf6": 0})
        stats = self.state.get_stats_payload("lichess")
        self.assertEqual(stats["scope"], "lichess")
        self.assertEqual(stats["lichess"]["analysis"]["opp"][0]["move"], "4...d6")
        self.assertNotIn("lichess", self.state.get_stats_payload("openings"))
        self.assertEqual(self.state.lichess_status()["state"], "idle")

    def test_no_counts_without_a_username(self):
        self.state.openings = load_lines()
        st = self.state.get_state_payload()
        self.assertNotIn("played", st["openings"][0])
        self.assertFalse(st["lichess"]["enabled"])


if __name__ == "__main__":
    unittest.main()
