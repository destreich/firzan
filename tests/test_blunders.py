"""Tests for blunders.py: Lichess server-analyzed blunder extraction, local Stockfish scanning,
BlunderStore dismissal, opening-book skipping, and Drills card generation."""
import os
import sys
import tempfile
import threading
import unittest

import chess
import chess.engine

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import blunders
import engine as engine_mod
import games as games_mod
import lichess
import repertoire
import server
from test_engine import Done

NOW = 1_800_000_000_000
DAY = 86400 * 1000


def _score(cp_white):
    return chess.engine.PovScore(chess.engine.Cp(cp_white), chess.WHITE)


class FakeEngine:
    """Deterministic fake UCI engine keyed by board FEN (first 4 fields)."""

    def __init__(self, responses, lines=None):
        self.responses = responses  # fen4 -> (cp_white, pv_ucis)
        self.lines = lines or {}
        self.checked = []
        self.closed = False
        self.limits = []

    def configure(self, _opts):
        pass

    def analysis(self, board, limit, multipv=None):
        self.limits.append(limit)
        key = " ".join(board.fen().split()[:4])
        if multipv:  # check_blunder: [(cp for the side to move, mate, pv), ...]
            self.checked.append(key)
            return Done([
                {
                    "score": chess.engine.PovScore(chess.engine.Mate(mate) if mate else chess.engine.Cp(cp), board.turn),
                    "pv": [chess.Move.from_uci(u) for u in pv],
                }
                for cp, mate, pv in self.lines[key]
            ])
        cp, pv_ucis = self.responses.get(key, (0, [next(iter(board.legal_moves)).uci()]))
        return Done([{
            "score": _score(cp),
            "pv": [chess.Move.from_uci(u) for u in pv_ucis],
        }])

    def quit(self):
        self.closed = True

    def close(self):
        self.closed = True


class TestLichessApiBlunders(unittest.TestCase):
    def test_extracts_only_your_blunders_from_api_analysis(self):
        # 1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Bg5 Be7 5. Nf3 h6 6. Bh4 O-O 7. Qa4?? (blunder)
        moves = "d4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 Nf3 h6 Bh4 O-O Qa4"
        analysis = [
            {"eval": 20}, {"eval": 20}, {"eval": 25}, {"eval": 25},
            {"eval": 30}, {"eval": 25}, {"eval": 30}, {"eval": 25},
            {"eval": 30}, {"eval": 35, "best": "b8d7", "judgment": {"name": "Blunder"}},  # opponent's blunder -> skip
            {"eval": 40, "best": "g5f6", "judgment": {"name": "Mistake"}},                # Mistake, not Blunder -> skip
            {"eval": 45},
            {"eval": -320, "best": "e2e3", "variation": "e3 Nbd7 Rc1", "judgment": {"name": "Blunder"}},
        ]
        rec = {
            "id": "game0001", "rated": True, "variant": "standard", "speed": "rapid",
            "createdAt": NOW - 2 * DAY, "status": "resign", "winner": "black",
            "players": {
                "white": {"user": {"name": "Me", "id": "me"}},
                "black": {"user": {"name": "Rival", "id": "rival"}},
            },
            "moves": moves,
            "analysis": analysis,
        }
        g = lichess.game_from_api(rec, "me")
        self.assertTrue(g["analyzed"])
        self.assertEqual(g["opp"], "Rival")
        self.assertEqual(len(g["blunders"]), 1)
        bl = g["blunders"][0]
        self.assertEqual(bl["ply"], 13)
        self.assertEqual(bl["played"], "d1a4")
        self.assertEqual(bl["best"], "e2e3")
        self.assertEqual(bl["pv"], ["e2e3", "b8d7", "a1c1"])
        self.assertGreater(bl["drop"], 20.0)


# The Elephant Trap: 6. Nxd5?? loses a piece to 6... Nxd5! 7. Bxd8 Bb4+
TRAP = "d2d4 d7d5 c2c4 e7e6 b1c3 g8f6 c1g5 b8d7 c4d5 e6d5 c3d5"
TRAP_LINE = "f6d5 g5d8 f8b4 d1d2 b4d2 e1d2 e8d8 e2e4".split()
# Legal's mate, missed: 5. h3 instead of 5. Nxe5! Bxd1 6. Bxf7+ Ke7 7. Nd5#
LEGAL = "e2e4 e7e5 g1f3 d7d6 f1c4 c8g4 b1c3 g7g6 h2h3"
LEGAL_LINE = "f3e5 g4d1 c4f7 e8e7 c3d5".split()


def _line(cp, pv, mate=None):
    return {"cp": engine_mod.MATE_CP - mate if mate else cp, "mate": mate, "pv": list(pv)}


TRAP_CHECK = {
    "before": [_line(40, ["e2e3", "f8e7"]), _line(35, ["g1f3"])],
    "after": [_line(420, TRAP_LINE), _line(-90, ["f8e7", "d5e7"])],
}
LEGAL_CHECK = {
    "before": [_line(0, LEGAL_LINE, mate=3), _line(70, ["h2h3"])],
    "after": [_line(-40, ["g4f3", "d1f3"]), _line(-60, ["g4e6"])],
}


def _game(gid="trap0001", moves=TRAP, best="e2e3", eb=None, ea=None, colour="w", speed="rapid", days=2, ply=None):
    ucis = moves.split()
    ply = ply or len(ucis)
    return {
        "id": gid, "t": NOW - days * DAY, "c": colour, "s": speed, "r": True, "res": "l",
        "opp": "Rival", "m": moves, "analyzed": True,
        "blunders": [{
            "ply": ply, "played": ucis[ply - 1], "best": best, "pv": [best],
            "eb": eb or {"cp": 40, "mate": None}, "ea": ea or {"cp": -420, "mate": None}, "drop": 38.5,
        }],
    }


def _legal(gid="legal001", **kw):
    return _game(gid, LEGAL, "f3e5", eb={"cp": None, "mate": 3}, ea={"cp": 40, "mate": None}, **kw)


class TestLesson(unittest.TestCase):
    """Which blunders make a card, and of what kind."""

    def _lesson(self, moves, check):
        *before, played = moves.split()
        board = chess.Board()
        for u in before:
            board.push_uci(u)
        return blunders.lesson(board, played, check)

    def test_punish_when_the_move_loses_material(self):
        # The line stops once the piece is won for good: 9... Kxd8, not the queens coming off before
        self.assertEqual(self._lesson(TRAP, TRAP_CHECK), ("punish", TRAP_LINE[:7]))

    def test_find_when_you_missed_a_win(self):
        self.assertEqual(self._lesson(LEGAL, LEGAL_CHECK), ("find", LEGAL_LINE))

    def test_no_lesson_without_one_clearly_best_move(self):
        close = {**TRAP_CHECK, "after": [_line(420, TRAP_LINE), _line(380, ["f8e7"])]}
        self.assertIsNone(self._lesson(TRAP, close))

    def test_no_lesson_when_nothing_concrete_is_won(self):
        # A big swing, but the line only shuffles pieces
        quiet = {**TRAP_CHECK, "after": [_line(420, ["f8e7", "d5e7", "d8e7", "g1f3", "e8g8"]), _line(-90, ["h7h6"])]}
        self.assertIsNone(self._lesson(TRAP, quiet))
        # A mate too far off to find
        far = {**LEGAL_CHECK, "before": [_line(0, LEGAL_LINE[:3], mate=9), _line(70, ["h2h3"])]}
        self.assertIsNone(self._lesson(LEGAL, far))

    def test_no_lesson_when_the_material_comes_straight_back_or_the_line_stops_too_soon(self):
        # 7. Bxd8 takes the queen: up to there Black has lost material, whatever the engine says
        self.assertIsNone(self._lesson(TRAP, {**TRAP_CHECK, "after": [_line(420, TRAP_LINE[:3]), _line(-90, ["f8e7"])]}))
        self.assertIsNone(self._lesson(TRAP, {**TRAP_CHECK, "after": [_line(420, TRAP_LINE[:1]), _line(-90, ["f8e7"])]}))

    def test_a_slow_win_is_no_lesson(self):
        # Wins the knight only on move four, after quiet moves; the trap's own four are all forcing
        slow = "h7h6 g5h4 a7a6 h4g3 a6a5 g3f4 f6d5 e2e3".split()
        self.assertIsNone(self._lesson(TRAP, {**TRAP_CHECK, "after": [_line(420, slow), _line(-90, ["f8e7"])]}))
        quicker = [*slow[:2], *slow[6:]]
        self.assertEqual(self._lesson(TRAP, {**TRAP_CHECK, "after": [_line(420, quicker), _line(-90, ["f8e7"])]}),
                         ("punish", quicker[:3]))

    def test_no_lesson_after_a_move_that_ends_the_game(self):
        self.assertIsNone(self._lesson(TRAP, {**TRAP_CHECK, "after": []}))

    def test_single_legal_line_low_win_chance_find_precedence_and_bad_pv(self):
        # Single-line response (no second line) still qualifies if win% >= 60% and material is won
        one_line = {"before": TRAP_CHECK["before"], "after": [_line(420, TRAP_LINE)]}
        self.assertEqual(self._lesson(TRAP, one_line), ("punish", TRAP_LINE[:7]))

        # Best move below CARD_MIN_WIN (60% ≈ +110 cp) makes no card even with a big gap
        low_win = {"before": TRAP_CHECK["before"], "after": [_line(60, TRAP_LINE), _line(-300, ["f8e7"])]}
        self.assertIsNone(self._lesson(TRAP, low_win))

        # When both "find" and "punish" qualify, "find" takes precedence
        both = {"before": LEGAL_CHECK["before"], "after": [_line(420, ["g4f3", "g2f3", "d8h4"]), _line(-90, ["g4e6"])]}
        self.assertEqual(self._lesson(LEGAL, both), ("find", LEGAL_LINE))

        # When played move IS before[0], "find" is skipped and "punish" can still apply
        same_best = {
            "before": [_line(420, ["c3d5", "f6d5"]), _line(-90, ["e2e3"])],
            "after": TRAP_CHECK["after"],
        }
        self.assertEqual(self._lesson(TRAP, same_best), ("punish", TRAP_LINE[:7]))

        # Malformed UCI in PV stops cleanly without raising
        bad_pv = {"before": [], "after": [_line(420, ["notamove"]), _line(-90, ["f8e7"])]}
        self.assertIsNone(self._lesson(TRAP, bad_pv))


class TestBlunderCardsAndStore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = blunders.BlunderStore(os.path.join(self.tmp.name, "blunders.json"))

    def tearDown(self):
        self.tmp.cleanup()

    def _find(self, games, store=None, **kw):
        kw = {"speeds": ["rapid", "classical"], "months": 12, "now_ms": NOW, **kw}
        return blunders.find_blunders(games, store or self.store, **kw)

    def _cards(self, games, store=None, scheduled=(), attempts=lambda _id: 0, **kw):
        found = self._find(games, store, **kw)
        return blunders.build_blunder_cards(found, store or self.store, "Me", scheduled=scheduled, attempts=attempts)

    def test_punish_card_shows_the_board_after_your_move(self):
        self.store.record_check("blunder:trap0001:11", TRAP_CHECK)
        (c,) = self._cards([_game()])
        self.assertEqual((c.db_name, c.db_label, c.event, c.ref), ("__game_mistakes__", "Game mistakes", "Opening", "1-1"))
        self.assertEqual((c.id, c.blunder_kind), ("blunder:trap0001:11:punish", "punish"))
        self.assertEqual((c.side, c.last_move), ("Black", "c3d5"))
        self.assertEqual((c.white, c.black), ("Me", "Rival"))
        self.assertTrue(c.prompt.startswith("You played 6. Nxd5 in your rapid game vs Rival ("))
        self.assertTrue(c.prompt.endswith("Find what it allowed."))
        self.assertTrue(c.single_move)
        self.assertEqual([n.uci for n in c.mainline_nodes()], TRAP_LINE[:7])
        self.assertEqual(c.root.children[0].comment, "What 6. Nxd5?? allowed (+0.4 → -4.2). e3 was better.")
        self.assertEqual(c.lichess_url, "https://lichess.org/trap0001#11")

    def test_find_card_shows_the_board_before_your_move(self):
        self.store.record_check("blunder:legal001:9", LEGAL_CHECK)
        (c,) = self._cards([_legal()])
        self.assertEqual((c.id, c.blunder_kind, c.side), ("blunder:legal001:9", "find", "White"))
        self.assertEqual(c.last_move, "g7g6")
        self.assertTrue(c.prompt.startswith("You missed a win on move 5 of your rapid game vs Rival ("))
        self.assertEqual([n.uci for n in c.mainline_nodes()], LEGAL_LINE)
        self.assertEqual(c.root.children[0].comment, "The win you missed: #3 for you.")
        # What you played, with just the best reply, as nothing concrete was lost
        (played,) = [n for n in c.root.children if not n.is_mainline]
        self.assertEqual((played.uci, played.nags), ("h2h3", (4,)))
        self.assertEqual([n.uci for n in played.children], ["g4f3"])
        self.assertEqual(played.children[0].children, [])

    def test_only_checked_blunders_with_a_lesson_become_cards(self):
        games = [_game(), _legal(days=3), _game("quiet001", days=4)]
        found = self._find(games)
        self.assertEqual([b.id for b in found], ["blunder:trap0001:11", "blunder:legal001:9", "blunder:quiet001:11"])
        self.assertEqual(self._cards(games), [])
        self.assertEqual(len(blunders.unchecked(found, self.store)), 3)
        self.store.record_check("blunder:trap0001:11", TRAP_CHECK)
        self.store.record_check("blunder:quiet001:11", {"before": TRAP_CHECK["before"], "after": []})
        found = self._find(games)
        self.assertEqual([b.id for b in blunders.unchecked(found, self.store)], ["blunder:legal001:9"])
        cards = blunders.build_blunder_cards(found, self.store, "Me")
        self.assertEqual([b.card for b in found], [cards[0], None, None])

    def test_speeds_repertoire_threshold_and_dismissing(self):
        for gid in ("trap0001", "blitz001"):
            self.store.record_check(f"blunder:{gid}:11", TRAP_CHECK)
        self.assertEqual(len(self._cards([_game(), _game("blitz001", speed="blitz")])), 1)
        self.assertEqual(self._find([_game()], threshold=40), [])
        # A position in your repertoire is left to its line
        rep_pgn = (
            '[Event "W1 QGD"]\n[Site "Rep_White"]\n[Result "*"]\n\n'
            "1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Bg5 Nbd7 5. cxd5 exd5 6. e3 *\n"
        )
        lines, _ = repertoire.load_repertoire_pgn_text(rep_pgn, db_name="White_Rep")
        self.assertEqual(self._find([_game()], rep_index=games_mod.build_repertoire_index(lines)), [])
        # Removing the card lasts, and the blunder isn't checked again
        (card,) = self._cards([_game()])
        self.assertTrue(self.store.dismiss(blunders.card_blunder_id(card.id)))
        reloaded = blunders.BlunderStore(self.store.path)
        self.assertEqual(self._cards([_game()], store=reloaded), [])
        self.assertEqual(blunders.unchecked(self._find([_game()], store=reloaded), reloaded), [])
        self.assertEqual(reloaded.check("blunder:trap0001:11"), TRAP_CHECK)

    def test_one_card_per_position_numbered_by_game(self):
        for gid in ("trap0001", "trap0002"):
            self.store.record_check(f"blunder:{gid}:11", TRAP_CHECK)
        self.store.record_check("blunder:legal001:9", LEGAL_CHECK)
        games = [_game(), _game("trap0002", days=5), _legal(days=9)]
        cards = self._cards(games)
        self.assertEqual([(c.id, c.ref) for c in cards],
                         [("blunder:trap0001:11:punish", "1-1"), ("blunder:legal001:9", "2-1")])
        # The one you've studied stays
        studied = self._cards(games, attempts=lambda card_id: int("trap0002" in card_id))
        self.assertEqual([c.id for c in studied], ["blunder:trap0002:11:punish", "blunder:legal001:9"])
        # Nor a second card where a book exercise has the position
        self.assertEqual([c.ref for c in self._cards(games, scheduled={cards[0].fen4})], ["1-1"])

    def test_skips_already_lost_positions(self):
        def ids(**evals):
            return [b.id for b in self._find([_game(**evals)])]

        self.assertEqual(ids(eb={"cp": -680, "mate": None}, ea={"cp": None, "mate": -17}), [])
        self.assertEqual(ids(eb={"cp": None, "mate": -8}, ea={"cp": None, "mate": -2}), [])
        self.assertEqual(len(ids(eb={"cp": -250, "mate": None}, ea={"cp": -600, "mate": None})), 1)
        # As Black the evals read the other way round
        black = dict(moves="d2d4 d7d5 c2c4 e7e6 b1c3 g8f6 g1f3 h7h6", best="f8e7", colour="b")
        self.assertEqual(ids(eb={"cp": 420, "mate": None}, ea={"cp": None, "mate": 9}, **black), [])
        self.assertEqual(len(ids(eb={"cp": 240, "mate": None}, ea={"cp": 550, "mate": None}, **black)), 1)

    def test_scanner_finds_blunders_then_checks_them_and_closes_the_engine(self):
        def fen_after(n):
            b = chess.Board()
            for u in TRAP.split()[:n]:
                b.push_uci(u)
            return " ".join(b.fen().split()[:4])

        g = {k: v for k, v in _game("scan0001").items() if k not in ("analyzed", "blunders")}
        eng = FakeEngine(
            {fen_after(10): (40, ["e2e3", "f8e7"]), fen_after(11): (-420, TRAP_LINE)},
            {key: [(ln["cp"], ln["mate"], ln["pv"]) for ln in TRAP_CHECK[part]]
             for key, part in ((fen_after(10), "before"), (fen_after(11), "after"))},
        )
        changes = []
        scanner = blunders.BlunderScanner(self.store, open_engine=lambda _p: eng, on_change=lambda: changes.append(1))
        self.assertEqual(len(blunders.unanalyzed_games([g], self.store, ["rapid"], 12, now_ms=NOW)), 1)
        deep = engine_mod.Options(depth=20)

        def pending():
            return blunders.unchecked(self._find([g]), self.store)

        self.assertTrue(scanner.start([g], "fake-sf", options=deep, pending=pending))
        scanner._thread.join(5)
        self.assertTrue(eng.closed)
        self.assertTrue(eng.limits and all(x == chess.engine.Limit(depth=20) for x in eng.limits))
        self.assertEqual(eng.checked, [fen_after(10), fen_after(11)])
        self.assertEqual(blunders.unanalyzed_games([g], self.store, ["rapid"], 12, now_ms=NOW), [])
        self.assertEqual([(b["ply"], b["played"], b["best"]) for b in self.store.scanned_blunders("scan0001")],
                         [(11, "c3d5", "e2e3")])
        self.assertEqual(self.store.check("blunder:scan0001:11"), TRAP_CHECK)
        self.assertTrue(changes)
        self.assertEqual(scanner.status()["state"], "idle")
        self.assertEqual([c.blunder_kind for c in self._cards([g])], ["punish"])
        # Nothing left to do: no engine is started
        self.assertFalse(scanner.start([], "fake-sf", pending=pending))
        # Its results came from another computer after the list was made: not done again
        eng.checked.clear()
        scanner._check(eng, lambda: self._find([g]), 20)
        self.assertEqual(eng.checked, [])

    def _state(self):
        state = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings.json"),
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync.json"),
        )
        state.cfg["engine_path"] = os.path.join(self.tmp.name, "no_engine")
        state.cfg["lichess_username"] = "Me"
        state.cfg["lichess_months"] = 0
        state.lichess.cache.reset("Me", ["blitz", "rapid", "classical"], True)
        state.lichess.cache.add([_game("trap9999"), _legal("legal999", days=3)])
        return state

    def test_server_cards_settings_and_removing(self):
        state = self._state()
        state._on_blunders_changed()
        self.assertEqual(state.exercises, [])
        st = state.lichess_status()["blunders"]
        self.assertEqual((st["cards"], st["unchecked"], st["unanalyzed"], st["engine_available"]), (0, 2, 0, False))
        # Without Stockfish nothing is started, and nothing is reported as an error
        self.assertFalse(state.start_blunder_checks())
        self.assertEqual(state.blunder_status()["state"], "idle")

        state.blunder_store.record_check("blunder:trap9999:11", TRAP_CHECK)
        state.blunder_store.record_check("blunder:legal999:9", LEGAL_CHECK)
        state._on_blunders_changed()
        ids = ["blunder:trap9999:11:punish", "blunder:legal999:9"]
        self.assertEqual([e.id for e in state.exercises], ids)
        self.assertEqual([e.order_index for e in state.exercises], [0, 1])
        # Stats count every blunder by the colour you had, cards or not
        import stats
        phases = stats.build_stats_payload(state, "lichess")["lichess"]["blunder_phases"]
        self.assertEqual((phases["all"]["total"], phases["White"]["cards"], phases["Black"]["total"]), (2, 2, 0))

        state.update_settings({"lichess_blunders_enabled": False})
        self.assertEqual(state.exercises, [])
        state.update_settings({"lichess_blunders_enabled": True})
        self.assertEqual(len(state.exercises), 2)
        state.exercise_action(ids[0], "remove")
        self.assertEqual([e.id for e in state.exercises], ids[1:])
        state._on_blunders_changed()
        self.assertEqual([e.id for e in state.exercises], ids[1:])


class TestBlunderPhaseAndSituation(unittest.TestCase):
    def test_phase_and_subphase_boundaries(self):
        cases = [
            # Opening: development vs early queen trade
            ("r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3",
             "Opening", "Development and early tactics"),
            ("rnb3nr/ppk3pp/2p2p2/4p3/2B1P3/2B2N2/PPP2PPP/R3K2R w KQ - 1 10",
             "Opening", "Early queen trade"),
            # Developed move 12 -> Middlegame (standard)
            ("r2q1rk1/pp1b1pp1/2pp1nnp/2b1p3/4P3/P2P1N1P/BPPBNPP1/R2Q1RK1 b - - 3 12",
             "Middlegame", "Standard middlegame"),
            # Opposite-side castling middlegame
            ("r2q1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/2KR3R w - - 0 15",
             "Middlegame", "Opposite-side castling"),
            # QRR v QRR (6 pcs, 38 pts) -> Heavy-piece middlegame (NOT endgame!)
            ("3rr1k1/1pp2pp1/p2pq2p/8/4P3/2PQR3/P1P2PPP/3R2K1 w - - 1 20",
             "Middlegame", "Heavy-piece middlegame"),
            # Queenless 8 pcs (RRBN v RRBB) -> Queenless middlegame
            ("2r3k1/1b4pp/1bp1r3/1p2Pp2/p2P1P2/2R1B3/1P2NKPP/2R5 b - - 6 29",
             "Middlegame", "Queenless middlegame"),
            # QRN v QR (5 pcs, 31 pts) -> Heavy-piece endgame
            ("6rk/1Q3ppp/8/1pp5/5N2/7P/4RP1K/3q4 b - - 0 29",
             "Endgame", "Heavy-piece"),
            # QR v QR (4 pcs, 28 pts) -> Heavy-piece endgame
            ("2k2r2/pp4p1/2ppp2q/8/4P1Q1/3P3P/PPP3P1/R5K1 w - - 0 21",
             "Endgame", "Heavy-piece"),
            # RRN v RRN (6 pcs, 26 pts) -> Double-rook + minor endgame
            ("4r2k/p1p2p2/5npp/2r5/8/1P2N3/PK3PRP/6R1 b - - 5 30",
             "Endgame", "Double-rook + minor"),
            # RB v RN (4 pcs, 16 pts) -> Rook + minor endgame
            ("3r2k1/5ppp/8/3n4/8/2B5/5PPP/3R2K1 w - - 0 33",
             "Endgame", "Rook + minor"),
            # BN v BN -> Minor-piece endgame
            ("6k1/5ppp/3b4/3n4/8/2N2B2/5PPP/6K1 w - - 0 35",
             "Endgame", "Minor-piece"),
            # R v R -> Rook endgame
            ("6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 40",
             "Endgame", "Rook endgame"),
            # Q v Q -> Queen endgame
            ("6k1/5ppp/3q4/8/8/3Q4/5PPP/6K1 w - - 0 42",
             "Endgame", "Queen endgame"),
            # K+P -> Pawn endgame
            ("8/5pk1/8/4P3/8/8/5P2/6K1 w - - 0 48",
             "Endgame", "Pawn endgame"),
        ]
        for fen, exp_phase, exp_sub in cases:
            with self.subTest(fen=fen):
                ph, sub = blunders.classify_phase(chess.Board(fen))
                self.assertEqual((ph, sub), (exp_phase, exp_sub))

    def test_situation_classification(self):
        self.assertEqual(
            blunders.classify_situation({"cp": None, "mate": 3}, {"cp": 120, "mate": None}, "White"),
            "Missed mate",
        )
        self.assertEqual(
            blunders.classify_situation({"cp": 50, "mate": None}, {"cp": None, "mate": -2}, "White"),
            "Allowed mate",
        )
        self.assertEqual(
            blunders.classify_situation({"cp": -320, "mate": None}, {"cp": -10, "mate": None}, "Black"),
            "Conversion (+2+)",
        )
        self.assertEqual(
            blunders.classify_situation({"cp": -150, "mate": None}, {"cp": -520, "mate": None}, "White"),
            "Defense",
        )
        self.assertEqual(
            blunders.classify_situation({"cp": 40, "mate": None}, {"cp": -280, "mate": None}, "White"),
            "Equal / sharp",
        )


class TestScannerAndStoreEdgeCases(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = blunders.BlunderStore(os.path.join(self.tmp.name, "blunders.json"))

    def _fen_after(self, moves_str, n):
        b = chess.Board()
        for u in moves_str.split()[:n]:
            b.push_uci(u)
        return " ".join(b.fen().split()[:4])

    def test_scan_game_blunders_handles_black_repertoire_already_lost_and_stop(self):
        # Black plays 2... g5?? allowing 3. Qh5# (or big drop); 1... e5 is in repertoire and skipped
        moves = "e2e4 e7e5 d2d4 g7g5"
        rep_pgn = '[Event "B1"]\n[Site "Rep_Black"]\n[Result "*"]\n\n1. e4 e5 *\n'
        lines, _ = repertoire.load_repertoire_pgn_text(rep_pgn, db_name="Black_Rep")
        rep_idx = games_mod.build_repertoire_index(lines)

        eng = FakeEngine({
            self._fen_after(moves, 3): (20, ["e5d4", "d1d4"]),   # before Black's 2... g5
            self._fen_after(moves, 4): (450, ["d1h5", "g7g6"]),  # after 2... g5: White +4.5
        })
        game = {"id": "blk1", "c": "b", "m": moves}
        found = blunders.scan_game_blunders(eng, game, rep_index=rep_idx, depth=14, threshold=5)
        self.assertEqual(len(found), 1)
        self.assertEqual((found[0]["ply"], found[0]["played"], found[0]["best"]), (4, "g7g5", "e5d4"))

        # Already lost before Black's move (White +400 => Black -400 < -300): skipped
        eng_lost = FakeEngine({
            self._fen_after(moves, 3): (400, ["e5d4"]),
            self._fen_after(moves, 4): (900, ["d1h5"]),
        })
        self.assertEqual(blunders.scan_game_blunders(eng_lost, game, depth=14, threshold=5), [])

        # Best move played (uci == best_uci): skipped without evaluating after-position
        eng_best = FakeEngine({self._fen_after(moves, 3): (20, ["g7g5"])})
        self.assertEqual(blunders.scan_game_blunders(eng_best, game, depth=14, threshold=5), [])

        # Empty or illegal UCI exits gracefully
        self.assertEqual(blunders.scan_game_blunders(eng, {"id": "e", "c": "w", "m": ""}), [])
        self.assertEqual(blunders.scan_game_blunders(eng, {"id": "bad", "c": "w", "m": "e2e4 z9z9"}), [])

        # Pre-set stop_event aborts and returns None
        stop = threading.Event()
        stop.set()
        self.assertIsNone(blunders.scan_game_blunders(eng, game, stop_event=stop))

    def test_check_blunder_truncates_pv_handles_mate_and_game_over_after(self):
        # Fool's mate: 1. f3 e5 2. g4 Qh4# -> after Black's Qh4#, board is checkmate so after=[]
        board = chess.Board()
        for u in ("f2f3", "e7e5", "g2g4"):
            board.push_uci(u)
        long_pv = ["d8h4"]
        before_key = " ".join(board.fen().split()[:4])
        eng = FakeEngine({}, {before_key: [(0, 1, long_pv), (0, None, [])]})
        res = blunders.check_blunder(eng, board, "d8h4", depth=14)
        self.assertEqual(res["after"], [])
        self.assertEqual(len(res["before"]), 1)  # empty PV line filtered out
        self.assertEqual(res["before"][0]["mate"], 1)

        # Long PV is truncated to CHECK_PLIES
        b = chess.Board()
        pv_moves = []
        tmp = b.copy(stack=False)
        for _ in range(blunders.CHECK_PLIES + 4):
            mv = next(iter(tmp.legal_moves))
            pv_moves.append(mv.uci())
            tmp.push(mv)
        after_b = b.copy(stack=False)
        after_b.push_uci("e2e4")
        eng2 = FakeEngine({}, {
            " ".join(b.fen().split()[:4]): [(30, None, pv_moves)],
            " ".join(after_b.fen().split()[:4]): [(-30, None, [next(iter(after_b.legal_moves)).uci()])],
        })
        res2 = blunders.check_blunder(eng2, b, "e2e4", depth=14)
        self.assertEqual(len(res2["before"][0]["pv"]), blunders.CHECK_PLIES)

    def test_scanner_error_busy_stop_mid_scan_and_crash_paths(self):
        # No engine configured sets error state and returns False
        scanner = blunders.BlunderScanner(self.store)
        self.assertFalse(scanner.start([_game()], None))
        self.assertEqual(scanner.status()["state"], "error")

        # Engine crash transitions to error state cleanly
        def crashing(_path):
            raise chess.engine.EngineTerminatedError("boom")

        scanner_err = blunders.BlunderScanner(self.store, open_engine=crashing)
        g = {k: v for k, v in _game("crash1").items() if k not in ("analyzed", "blunders")}
        self.assertTrue(scanner_err.start([g], "fake-sf"))
        scanner_err._thread.join(5)
        self.assertEqual(scanner_err.status()["state"], "error")
        self.assertIn("boom", scanner_err.status()["error"])

        # Stop mid-scan records NO partial scan for the interrupted game and refuses concurrent start
        entered = threading.Event()
        release = threading.Event()

        class BlockingScanEngine:
            def __init__(self):
                self.closed = False

            def configure(self, _opts):
                pass

            def analysis(self, board, limit, multipv=None):
                from test_engine import BlockingAnalysis
                return BlockingAnalysis(entered=entered, release=release)

            def quit(self):
                pass

            def close(self):
                self.closed = True

        eng = BlockingScanEngine()
        scanner_stop = blunders.BlunderScanner(self.store, open_engine=lambda _p: eng)
        self.assertTrue(scanner_stop.start([g], "fake-sf"))
        self.assertTrue(entered.wait(5))
        self.assertFalse(scanner_stop.start([g], "fake-sf"))  # busy
        scanner_stop.stop(timeout=5)
        self.assertTrue(eng.closed)
        self.assertFalse(self.store.is_scanned("crash1"))
        self.assertEqual(scanner_stop.status()["state"], "idle")

    def test_blunder_store_corrupt_load_merge_and_idempotent_dismiss(self):
        bad_path = os.path.join(self.tmp.name, "bad.json")
        with open(bad_path, "w", encoding="utf-8") as f:
            f.write("{corrupt")
        self.assertEqual(blunders.BlunderStore(bad_path).known(), ([], []))

        wrong_ver = os.path.join(self.tmp.name, "old.json")
        with open(wrong_ver, "w", encoding="utf-8") as f:
            f.write('{"version": 999, "scanned": {"g1": []}, "dismissed": ["a"], "checks": {}}')
        self.assertEqual(blunders.BlunderStore(wrong_ver).known(), ([], []))

        self.store.record_scan("g1", [{"ply": 1}])
        self.store.record_check("c1", {"before": [], "after": []})
        self.store.merge({
            "scanned": {"g1": [{"ply": 99}], "g2": [{"ply": 2}]},
            "checks": {"c1": {"before": [1], "after": []}, "c2": {"before": [], "after": []}},
        })
        # Local entries win; remote-only entries are added
        self.assertEqual(self.store.scanned_blunders("g1"), [{"ply": 1}])
        self.assertEqual(self.store.scanned_blunders("g2"), [{"ply": 2}])
        self.assertEqual(self.store.known(), (["g1", "g2"], ["c1", "c2"]))
        self.assertTrue(self.store.dismiss("c1"))
        self.assertFalse(self.store.dismiss("c1"))  # idempotent
        self.store.set_dismissed(["c2"])
        self.assertEqual(self.store.dismissed_set(), {"c2"})

    def test_black_blunder_card_formatting_and_locate_rejections(self):
        # Black hangs the queen: 1. e4 e5 2. Nf3 f5 3. exf5 Qh4?? 4. Nxh4 d6
        moves = "e2e4 e7e5 g1f3 f7f5 e4f5 d8h4"
        punish_line = "f3h4 d7d6 d2d3".split()
        check = {
            "before": [_line(10, ["e5e4", "f3e5"]), _line(0, ["b8c6"])],
            "after": [_line(800, punish_line), _line(20, ["f1c4"])],
        }
        g = _game("blkcard1", moves=moves, best="e5e4", eb={"cp": -10, "mate": None},
                  ea={"cp": 800, "mate": None}, colour="b")
        self.store.record_check("blunder:blkcard1:6", check)
        found = blunders.find_blunders([g], self.store, ["rapid"], 12, now_ms=NOW)
        (card,) = blunders.build_blunder_cards(found, self.store, "Me")
        self.assertEqual((card.side, card.blunder_kind), ("White", "punish"))
        self.assertIn("3... Qh4", card.prompt)
        self.assertEqual((card.white, card.black), ("Rival", "Me"))
        self.assertEqual(blunders.format_eval_short({"cp": None, "mate": 2}, "Black"), "-#2")
        self.assertEqual(blunders.eval_change_text({"cp": -10, "mate": None}, {"cp": 800, "mate": None}, "Black"),
                         "+0.1 → -8.0")

        # _locate rejects invalid ply, wrong color, missing best, or illegal move
        for bad_rec in (
            {"ply": 0, "played": "e2e4", "best": "d2d4"},
            {"ply": 99, "played": "e2e4", "best": "d2d4"},
            {"ply": 5, "played": "e4f5", "best": "d2d4"},   # White's ply in a Black game
            {"ply": 6, "played": "d8h4", "best": ""},       # missing best
            {"ply": 6, "played": "d8h4", "best": "a1h8"},   # illegal best
        ):
            bad_game = {**g, "blunders": [bad_rec]}
            self.assertEqual(blunders.find_blunders([bad_game], self.store, ["rapid"], 12, now_ms=NOW), [])

    def test_scan_handles_terminal_after_position_and_scanner_unwedges_on_unexpected_error(self):
        # Fool's mate: 1. f3 e5 2. g4 Qh4# -> Black plays Qh4# (terminal checkmate) while engine prefers d5
        moves = "f2f3 e7e5 g2g4 d8h4"
        queried = []

        class StrictTerminalEngine(FakeEngine):
            def analysis(self, board, limit, multipv=None):
                if engine_mod.ended(board):
                    raise AssertionError("Engine must not be queried on terminal positions")
                queried.append(board.fen())
                return super().analysis(board, limit, multipv=multipv)

        eng = StrictTerminalEngine({self._fen_after(moves, 3): (0, ["d7d5"])})
        found = blunders.scan_game_blunders(eng, {"id": "mate1", "c": "b", "m": moves}, depth=14, threshold=5)
        self.assertEqual(found, [])  # checkmating the opponent is a win, not a blunder
        self.assertTrue(queried)     # StrictTerminalEngine proved terminal checkmate board was never queried

        # Unexpected exception inside scanner must transition state to "error", never stay wedged in "scanning"
        class WeirdEngine(FakeEngine):
            def analysis(self, board, limit, multipv=None):
                raise KeyError("missing score")

        scanner = blunders.BlunderScanner(self.store, open_engine=lambda _p: WeirdEngine({}))
        g = {k: v for k, v in _game("weird1").items() if k not in ("analyzed", "blunders")}
        self.assertTrue(scanner.start([g], "fake-sf"))
        scanner._thread.join(5)
        self.assertEqual(scanner.status()["state"], "error")
        self.assertIn("missing score", scanner.status()["error"])


class TestBatchOptimizations(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = blunders.BlunderStore(os.path.join(self.tmp.name, "blunders.json"))

    def _fen_after(self, moves_str, n):
        b = chess.Board()
        for u in moves_str.split()[:n]:
            b.push_uci(u)
        return " ".join(b.fen().split()[:4])

    def test_scan_reuses_eval_store_across_games_and_prunes_non_winning_multipv(self):
        evals = engine_mod.EvalStore(None)
        calls = []

        class CountingFakeEngine(FakeEngine):
            def analysis(self, board, limit, multipv=None):
                calls.append((" ".join(board.fen().split()[:4]), multipv))
                return super().analysis(board, limit, multipv=multipv)

        g1 = {k: v for k, v in _game("shared1").items() if k not in ("analyzed", "blunders")}
        g2 = {k: v for k, v in _game("shared2").items() if k not in ("analyzed", "blunders")}
        eng = CountingFakeEngine(
            {self._fen_after(TRAP, 10): (40, ["e2e3", "f8e7"]), self._fen_after(TRAP, 11): (-420, TRAP_LINE)},
            {self._fen_after(TRAP, 10): [(ln["cp"], ln["mate"], ln["pv"]) for ln in TRAP_CHECK["before"]],
             self._fen_after(TRAP, 11): [(ln["cp"], ln["mate"], ln["pv"]) for ln in TRAP_CHECK["after"]]},
        )

        b1 = blunders.scan_game_blunders(eng, g1, depth=18, threshold=5, evals=evals)
        first_calls = len(calls)
        self.assertEqual(len(b1), 1)
        # Scanning a second game with identical moves hits EvalStore on every ply -> 0 new engine calls
        b2 = blunders.scan_game_blunders(eng, g2, depth=18, threshold=5, evals=evals)
        self.assertEqual(b2, b1)
        self.assertEqual(len(calls), first_calls)

        # check_blunder on TRAP: `before` is +40cp (< 60% win chance) and already in EvalStore at depth 18,
        # so `before` is pruned (0 searches) while `after` (+420cp >= 60%) still runs multipv=2!
        calls.clear()
        board = chess.Board()
        for u in TRAP.split()[:-1]:
            board.push_uci(u)
        checked = blunders.check_blunder(eng, board, "c3d5", depth=18, evals=evals)
        self.assertEqual(calls, [(self._fen_after(TRAP, 11), 2)])
        # Lesson output is 100% identical to full unpruned check
        self.assertEqual(blunders.lesson(board, "c3d5", checked), ("punish", TRAP_LINE[:7]))

    def test_parallel_blunder_scanner_uses_multiple_workers_and_closes_all_engines(self):
        evals = engine_mod.EvalStore(None)
        made = []

        def open_engine(_p):
            eng = FakeEngine(
                {self._fen_after(TRAP, 10): (40, ["e2e3", "f8e7"]), self._fen_after(TRAP, 11): (-420, TRAP_LINE)},
                {self._fen_after(TRAP, 10): [(ln["cp"], ln["mate"], ln["pv"]) for ln in TRAP_CHECK["before"]],
                 self._fen_after(TRAP, 11): [(ln["cp"], ln["mate"], ln["pv"]) for ln in TRAP_CHECK["after"]]},
            )
            made.append(eng)
            return eng

        g1 = {k: v for k, v in _game("par1").items() if k not in ("analyzed", "blunders")}
        g2 = {k: v for k, v in _game("par2").items() if k not in ("analyzed", "blunders")}
        scanner = blunders.BlunderScanner(self.store, open_engine=open_engine, evals=evals)
        opts = engine_mod.Options(depth=18, batch_workers=2)

        def pending():
            found = blunders.find_blunders([g1, g2], self.store, ["rapid"], 12, now_ms=NOW)
            return blunders.unchecked(found, self.store)

        self.assertTrue(scanner.start([g1, g2], "fake-sf", options=opts, pending=pending))
        scanner._thread.join(5)
        self.assertEqual(scanner.status()["state"], "idle")
        self.assertTrue(len(made) >= 2)
        self.assertTrue(all(e.closed for e in made))
        self.assertTrue(self.store.is_scanned("par1") and self.store.is_scanned("par2"))
        self.assertIsNotNone(self.store.check("blunder:par1:11"))
        self.assertIsNotNone(self.store.check("blunder:par2:11"))

    def test_black_to_move_pruning_sign_flip_and_forced_reuse(self):
        evals = engine_mod.EvalStore(None)
        # Black to move after 1. e4: White is +120cp -> for Black that is -120cp (< 60% win%) -> PRUNED
        b_black = chess.Board()
        b_black.push_uci("e2e4")
        evals.put(b_black.fen(), {"cp": 120, "mate": None, "depth": 18, "pv": [{"uci": "e7e5", "san": "e5"}]})
        pruned = blunders._stored_single_line(evals, b_black, 18)
        self.assertEqual(pruned, [{"cp": -120, "mate": None, "pv": ["e7e5"]}])

        # White is -300cp -> for Black that is +300cp (>= 60% win%) -> NOT pruned unless forced=True
        evals.put(b_black.fen(), {"cp": -300, "mate": None, "depth": 20, "pv": [{"uci": "e7e5", "san": "e5"}]})
        self.assertIsNone(blunders._stored_single_line(evals, b_black, 18, forced=False))
        self.assertEqual(
            blunders._stored_single_line(evals, b_black, 18, forced=True),
            [{"cp": 300, "mate": None, "pv": ["e7e5"]}],
        )

    def test_scan_short_circuits_terminal_blunder_with_clean_schema(self):
        # 10-move Sam Loyd stalemate where White's final move Qe6 immediately stalemates Black
        loyd = "e2e3 a7a5 d1h5 a8a6 h5a5 h7h5 h2h4 a6h6 a5c7 f7f6 c7d7 e8f7 d7b7 d8d3 b7b8 d3h7 b8c8 f7g6 c8e6"
        g = {"id": "loyd1", "c": "w", "m": loyd, "s": "rapid", "t": NOW}
        before_stalemate = self._fen_after(loyd, 18)
        calls = []

        class RecordingEngine(FakeEngine):
            def analysis(self, board, limit, multipv=None):
                calls.append(" ".join(board.fen().split()[:4]))
                return super().analysis(board, limit, multipv=multipv)

        eng = RecordingEngine({before_stalemate: (500, ["c8e8"])})
        found = blunders.scan_game_blunders(eng, g, depth=18, threshold=5)
        self.assertEqual(len(found), 1)
        # Terminal stalemate position must NOT be searched and must store clean {cp, mate} without 'over'
        self.assertNotIn(self._fen_after(loyd, 19), calls)
        self.assertEqual(found[0]["ea"], {"cp": 0, "mate": None})

    def test_parallel_blunder_scanner_propagates_worker_error_and_closes_engines(self):
        made = []

        class CrashingEngine(FakeEngine):
            def analysis(self, board, limit, multipv=None):
                raise chess.engine.EngineTerminatedError("boom")

        def open_engine(_p):
            eng = CrashingEngine({})
            made.append(eng)
            return eng

        g1 = {k: v for k, v in _game("err1").items() if k not in ("analyzed", "blunders")}
        g2 = {k: v for k, v in _game("err2").items() if k not in ("analyzed", "blunders")}
        scanner = blunders.BlunderScanner(self.store, open_engine=open_engine)
        scanner.start([g1, g2], "fake-sf", options=engine_mod.Options(depth=18, batch_workers=2))
        scanner._thread.join(5)
        self.assertEqual(scanner.status()["state"], "error")
        self.assertIn("boom", scanner.status()["error"])
        self.assertTrue(all(e.closed for e in made))
        self.assertFalse(self.store.is_scanned("err1"))


if __name__ == "__main__":
    unittest.main()
