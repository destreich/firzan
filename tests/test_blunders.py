"""Tests for blunders.py: Lichess server-analyzed blunder extraction, local Stockfish scanning,
BlunderStore dismissal, opening-book skipping, and Drills card generation."""
import os
import sys
import tempfile
import unittest

import chess
import chess.engine

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import blunders
import games as games_mod
import lichess
import repertoire
import server

NOW = 1_800_000_000_000
DAY = 86400 * 1000


def _score(cp_white):
    return chess.engine.PovScore(chess.engine.Cp(cp_white), chess.WHITE)


class FakeEngine:
    """Deterministic fake UCI engine keyed by board FEN (first 4 fields)."""

    def __init__(self, responses):
        self.responses = responses  # fen4 -> (cp_white, pv_ucis)
        self.closed = False
        self.limits = []

    def configure(self, _opts):
        pass

    def analyse(self, board, limit):
        self.limits.append(limit.time)
        key = " ".join(board.fen().split()[:4])
        cp, pv_ucis = self.responses.get(key, (0, [next(iter(board.legal_moves)).uci()]))
        return {
            "score": _score(cp),
            "pv": [chess.Move.from_uci(u) for u in pv_ucis],
        }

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


class TestBlunderCardsAndStore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = blunders.BlunderStore(os.path.join(self.tmp.name, "blunders.json"))

    def tearDown(self):
        self.tmp.cleanup()

    def _sample_game(self, gid="rap0001", speed="rapid", moves="d4 d5 c4 e6 Nc3 Nf6 Qa4", best="g1f3", pv=None):
        b = chess.Board()
        ucis = []
        for s in moves.split():
            mv = b.parse_san(s)
            ucis.append(mv.uci())
            b.push(mv)
        return {
            "id": gid, "t": NOW - 2 * DAY, "c": "w", "s": speed, "r": True, "res": "l",
            "opp": "Rival", "m": " ".join(ucis), "analyzed": True,
            "blunders": [{
                "ply": len(ucis),
                "played": ucis[-1],
                "best": best,
                "pv": pv or [best],
                "eb": {"cp": 40, "mate": None},
                "ea": {"cp": -350, "mate": None},
                "drop": 38.5,
            }],
        }

    def test_builds_cards_skips_blitz_skips_repertoire_and_dismisses(self):
        rapid = self._sample_game("rap0001", speed="rapid", pv=["g1f3", "f8e7", "e2e3"])
        blitz = self._sample_game("blz0001", speed="blitz")
        cards = blunders.build_blunder_cards(
            [rapid, blitz], self.store, "Me", speeds=["rapid", "classical"], months=12, now_ms=NOW,
        )
        self.assertEqual(len(cards), 1)
        c = cards[0]
        self.assertEqual(c.db_name, blunders.BLUNDER_DB)
        self.assertEqual(c.db_label, blunders.BLUNDER_LABEL)
        self.assertEqual(c.ref, "1-1")
        self.assertIn("move 4", c.prompt)
        self.assertTrue(c.single_move)

        # Multiple games in the same month number as 1-1, 2-1, 2-2
        rapid2 = self._sample_game(
            "rap0002", speed="rapid", moves="d4 d5 c4 e6 Nc3 Nf6 Qa4 c6 Bg5", best="g1f3", pv=["g1f3"],
        )
        rapid2["t"] = NOW - 3 * DAY  # older than rap0001 -> game 2 of the month
        rapid2["blunders"] = [
            {"ply": 7, "played": "d1a4", "best": "g1f3", "pv": ["g1f3"],
             "eb": {"cp": 40, "mate": None}, "ea": {"cp": -300, "mate": None}, "drop": 35.0},
            {"ply": 9, "played": "c1g5", "best": "g1f3", "pv": ["g1f3"],
             "eb": {"cp": 30, "mate": None}, "ea": {"cp": -280, "mate": None}, "drop": 32.0},
        ]
        multi = blunders.build_blunder_cards(
            [rapid, rapid2], self.store, "Me", speeds=["rapid", "classical"], months=12, now_ms=NOW,
        )
        self.assertEqual([x.ref for x in multi], ["1-1", "2-1", "2-2"])
        self.assertEqual(c.blunder_uci, "d1a4")
        self.assertEqual(c.lichess_url, "https://lichess.org/rap0001#7")
        # Mainline holds full PV, plus blunder ?? sideline under root
        self.assertEqual([n.uci for n in c.mainline_nodes()], ["g1f3", "f8e7", "e2e3"])
        sidelines = [ch for ch in c.root.children if not ch.is_mainline]
        self.assertEqual(len(sidelines), 1)
        self.assertEqual(sidelines[0].uci, "d1a4")
        self.assertIn(4, sidelines[0].nags)

        # If the blunder position is inside the opening repertoire, skip it
        rep_pgn = '[Event "W1 QGD"]\n[Site "Rep_White"]\n[Result "*"]\n\n1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Nf3 *\n'
        lines, _ = repertoire.load_repertoire_pgn_text(rep_pgn, db_name="White_Rep")
        rep_idx = games_mod.build_repertoire_index(lines)
        skipped = blunders.build_blunder_cards(
            [rapid], self.store, "Me", speeds=["rapid", "classical"], months=12, rep_index=rep_idx, now_ms=NOW,
        )
        self.assertEqual(skipped, [])

        # Dismissing persists across reloads and excludes the card permanently
        self.assertTrue(self.store.dismiss(c.id))
        reloaded = blunders.BlunderStore(self.store.path)
        self.assertTrue(reloaded.is_dismissed(c.id))
        after_dismiss = blunders.build_blunder_cards(
            [rapid], reloaded, "Me", speeds=["rapid", "classical"], months=12, now_ms=NOW,
        )
        self.assertEqual(after_dismiss, [])

    def test_skips_already_lost_positions_but_keeps_playable_worse_and_missed_mates(self):
        # White already dead lost (-6.8 -> -#17) -> filtered out
        dead_lost_w = self._sample_game("lostw1")
        dead_lost_w["blunders"][0]["eb"] = {"cp": -680, "mate": None}
        dead_lost_w["blunders"][0]["ea"] = {"cp": None, "mate": -17}

        # White already facing forced mate before the move -> filtered out
        already_mated = self._sample_game("lostw2")
        already_mated["blunders"][0]["eb"] = {"cp": None, "mate": -8}
        already_mated["blunders"][0]["ea"] = {"cp": None, "mate": -2}

        # Black already dead lost (+4.2 for White -> +#9) -> filtered out
        dead_lost_b = self._sample_game("lostb1", moves="d4 d5 c4 e6 Nc3 Nf6 Nf3 h6", best="f8e7")
        dead_lost_b["c"] = "b"
        dead_lost_b["blunders"][0]["eb"] = {"cp": 420, "mate": None}
        dead_lost_b["blunders"][0]["ea"] = {"cp": None, "mate": 9}

        # White worse but still fightable (-2.5 -> -6.0) -> kept
        sharp_worse_w = self._sample_game("keepw1")
        sharp_worse_w["blunders"][0]["eb"] = {"cp": -250, "mate": None}
        sharp_worse_w["blunders"][0]["ea"] = {"cp": -600, "mate": None}

        # Black worse but still fightable (+2.4 for White -> +5.5) -> kept
        sharp_worse_b = self._sample_game("keepb1", moves="d4 d5 c4 e6 Nc3 Nf6 Nf3 h6", best="f8e7")
        sharp_worse_b["c"] = "b"
        sharp_worse_b["blunders"][0]["eb"] = {"cp": 240, "mate": None}
        sharp_worse_b["blunders"][0]["ea"] = {"cp": 550, "mate": None}

        # Missed forced mate for White (#4 -> +1.5) -> kept
        missed_mate = self._sample_game("matew1")
        missed_mate["blunders"][0]["eb"] = {"cp": None, "mate": 4}
        missed_mate["blunders"][0]["ea"] = {"cp": 150, "mate": None}

        cards = blunders.build_blunder_cards(
            [dead_lost_w, already_mated, dead_lost_b, sharp_worse_w, sharp_worse_b, missed_mate],
            self.store, "Me", speeds=["rapid", "classical"], months=12, now_ms=NOW,
        )
        kept_gids = {c.id.split(":")[1] for c in cards}
        self.assertEqual(kept_gids, {"keepw1", "keepb1", "matew1"})

    def test_local_stockfish_scanner_records_blunders_and_marks_scanned(self):
        # 1. d4 d5 2. Qd3?? (eval drops from +30 to -380; best is c2c4)
        b = chess.Board()
        m1 = b.parse_san("d4")
        b.push(m1)
        m2 = b.parse_san("d5")
        b.push(m2)
        fen_before = " ".join(b.fen().split()[:4])
        m3 = b.parse_san("Qd3")
        b.push(m3)
        fen_after = " ".join(b.fen().split()[:4])

        g = {
            "id": "un0001", "t": NOW - DAY, "c": "w", "s": "rapid", "r": True, "res": "l",
            "opp": "Foe", "m": f"{m1.uci()} {m2.uci()} {m3.uci()}",
        }
        fake_eng = FakeEngine({
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -": (20, ["d2d4"]),
            fen_before: (30, ["c2c4", "e7e6"]),
            fen_after: (-380, ["g8f6", "b1c3", "c7c5"]),
        })
        self.assertEqual(len(blunders.unanalyzed_games([g], self.store, ["rapid", "classical"], 12, now_ms=NOW)), 1)
        scanner = blunders.BlunderScanner(self.store, open_engine=lambda _p: fake_eng)
        import engine as engine_mod
        deep = engine_mod.Options(think="deep")
        self.assertTrue(scanner.start([g], "fake-sf", options=deep))
        scanner._thread.join(5)
        self.assertTrue(fake_eng.closed)
        self.assertTrue(fake_eng.limits and all(t == deep.scan_seconds for t in fake_eng.limits))
        self.assertTrue(self.store.is_scanned("un0001"))
        self.assertEqual(len(blunders.unanalyzed_games([g], self.store, ["rapid", "classical"], 12, now_ms=NOW)), 0)
        bl = self.store.scanned_blunders("un0001")
        self.assertEqual(len(bl), 1)
        self.assertEqual((bl[0]["ply"], bl[0]["played"], bl[0]["best"]), (3, "d1d3", "c2c4"))
        self.assertEqual(bl[0]["refutation"], ["g8f6", "b1c3", "c7c5"])

        # Card attaches the refutation moves under the blunder ?? sideline
        cards = blunders.build_blunder_cards([g], self.store, "Me", speeds=["rapid"], months=12, now_ms=NOW)
        self.assertEqual(len(cards), 1)
        self.assertTrue(cards[0].blunder_has_refutation)
        bl_node = [ch for ch in cards[0].root.children if not ch.is_mainline][0]
        chain = []
        cur = bl_node
        while cur.children:
            cur = cur.children[0]
            chain.append(cur.uci)
        self.assertEqual(chain, ["g8f6", "b1c3", "c7c5"])

    def test_server_remove_blunder_card_and_settings(self):
        state = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings.json"),
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync.json"),
            cache_dir=os.path.join(self.tmp.name, "cache"),
        )
        g = self._sample_game("rap9999", speed="rapid", pv=["g1f3", "f8e7"])
        state.cfg["lichess_username"] = "Me"
        state.lichess.cache.reset("Me", ["blitz", "rapid", "classical"], True)
        state.lichess.cache.add([g])
        with state.lock:
            state._apply_blunder_cards()
        self.assertEqual(len(state.exercises), 1)
        cid = state.exercises[0].id
        st = state.lichess_status()
        self.assertEqual(st["blunders"]["cards"], 1)
        self.assertEqual(st["blunders"]["unanalyzed"], 0)
        # Disabling blunders clears them
        state.update_settings({"lichess_blunders_enabled": False})
        self.assertEqual(len(state.exercises), 0)
        # Re-enabling brings them back, then Remove permanently dismisses
        state.update_settings({"lichess_blunders_enabled": True})
        self.assertEqual(len(state.exercises), 1)
        state.exercise_action(cid, "remove")
        self.assertEqual(len(state.exercises), 0)
        with state.lock:
            state._apply_blunder_cards()
        self.assertEqual(len(state.exercises), 0)

    def test_blunder_refutation_fallback_and_on_demand_cache(self):
        # Game continues after 4. Qa4+ with 4... Nc6 5. Nf3 Bd7 (no stored engine refutation yet)
        g = self._sample_game(
            "rap7777", speed="rapid",
            moves="d4 d5 c4 e6 Nc3 Nf6 Qa4+ Nc6 Nf3 Bd7",
            best="g1f3", pv=["g1f3", "f8e7"],
        )
        g["blunders"][0]["ply"] = 7
        g["blunders"][0]["played"] = "d1a4"

        cards = blunders.build_blunder_cards([g], self.store, "Me", speeds=["rapid"], months=12, now_ms=NOW)
        self.assertEqual(len(cards), 1)
        self.assertFalse(cards[0].blunder_has_refutation)
        bl_node = [ch for ch in cards[0].root.children if not ch.is_mainline][0]
        fallback_ucis = []
        cur = bl_node
        while cur.children:
            cur = cur.children[0]
            fallback_ucis.append(cur.uci)
        self.assertEqual(fallback_ucis, ["b8c6", "g1f3", "c8d7"])

        # Server on-demand refutation upgrades the sideline, caches it in BlunderStore, and persists
        state = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings2.json"),
            progress_path=os.path.join(self.tmp.name, "progress2.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync2.json"),
            cache_dir=os.path.join(self.tmp.name, "cache2"),
        )
        state.cfg["lichess_username"] = "Me"
        state.lichess.cache.reset("Me", ["blitz", "rapid", "classical"], True)
        state.lichess.cache.add([g])
        with state.lock:
            state._apply_blunder_cards()
        cid = state.exercises[0].id
        fake_sf = os.path.join(self.tmp.name, "stockfish-fake.exe")
        with open(fake_sf, "w", encoding="utf-8") as f:
            f.write("")
        state.cfg["engine_path"] = fake_sf
        state.grader.pv = lambda *_a, **_kw: ["c8d7", "a4b3", "d5c4"]

        res = state.ensure_blunder_refutation(cid)
        self.assertTrue(res["ok"] and res["updated"])
        self.assertEqual(state.blunder_store.refutation(cid), ["c8d7", "a4b3", "d5c4"])
        # Rebuilding cards now picks up the cached engine refutation immediately
        reloaded_store = blunders.BlunderStore(state.blunder_store.path)
        cards2 = blunders.build_blunder_cards([g], reloaded_store, "Me", speeds=["rapid"], months=12, now_ms=NOW)
        self.assertTrue(cards2[0].blunder_has_refutation)
        bl_node2 = [ch for ch in cards2[0].root.children if not ch.is_mainline][0]
        cached_ucis = []
        cur = bl_node2
        while cur.children:
            cur = cur.children[0]
            cached_ucis.append(cur.uci)
        self.assertEqual(cached_ucis, ["c8d7", "a4b3", "d5c4"])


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


if __name__ == "__main__":
    unittest.main()
