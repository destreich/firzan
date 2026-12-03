"""Tests for repertoire.py: side detection, line expansion, branch_ply alignment,
trap sideline attachment, stable IDs, and real SCID repertoire smoke sync."""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import common
import repertoire
import scid_sync


WHITE_REP_PGN = """
[Event "W1 Ruy Lopez"]
[Site "Rep_White"]
[White "Devon"]
[Black "Opponent"]
[Result "*"]

{Main White repertoire against 1...e5.}
1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 (3... Nf6 4. d3 Bc5 5. c3 {Solid anti-Berlin setup.})
4. Ba4 Nf6 5. O-O (5. Nxe5? b5 $17 {The a4 bishop is awkwardly placed after ...b5.})
5... Be7 6. Re1 b5 7. Bb3 {Mainline Ruy Lopez.} *
"""

BLACK_REP_PGN = """
[Event "D1 QGD Tartakower"]
[Site "Rep_Black"]
[White "Opponent"]
[Black "Devon"]
[Result "*"]

{Solid Black reply to 1.d4.}
1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Bg5 Be7 5. e3 h6 6. Bh4 O-O (6... Ne4?! 7. Bxe7 Qxe7 8. cxd5 {Premature swap.})
7. Nf3 b6 {Tartakower setup achieved.} *
"""


class TestRepertoireParsing(unittest.TestCase):
    def test_white_repertoire_branching_traps_and_branch_ply(self):
        lines, game_count = repertoire.load_repertoire_pgn_text(WHITE_REP_PGN, db_name="White_Repertoire")
        self.assertEqual(game_count, 1)
        # 5.Nxe5? is a player trap sideline -> NOT expanded into a playable line!
        self.assertEqual(len(lines), 2)

        main_line, berlin_line = lines[0], lines[1]
        self.assertEqual(main_line.side, "White")
        self.assertEqual(main_line.chapter, "W1 Ruy Lopez")
        self.assertIn("3...a6", main_line.ref)
        self.assertIn("3...Nf6", berlin_line.ref)

        # Divergence is at Black's move 3 (ply 6) -> branch_ply = 6 (White's turn to play 4.Ba4 / 4.d3)
        self.assertEqual(main_line.branch_ply, 6)
        self.assertEqual(berlin_line.branch_ply, 6)
        self.assertEqual(main_line.player_moves_branch, 4)   # 4.Ba4, 5.O-O, 6.Re1, 7.Bb3
        self.assertEqual(berlin_line.player_moves_branch, 2)  # 4.d3, 5.c3
        self.assertEqual(main_line.leaf_comment, "Mainline Ruy Lopez.")
        self.assertEqual(berlin_line.leaf_comment, "Solid anti-Berlin setup.")

        # Verify trap sideline (5.Nxe5? c6 $17 {...}) is attached at ply 8 (after 4...Nf6)
        nodes = main_line.mainline_nodes()
        after_nf6 = nodes[7]  # 1.e4(0) e5(1) Nf3(2) Nc6(3) Bb5(4) a6(5) Ba4(6) Nf6(7)
        self.assertEqual(after_nf6.san, "Nf6")
        self.assertEqual(len(after_nf6.children), 2)  # 5.O-O (mainline) + 5.Nxe5? (trap)
        trap = next(c for c in after_nf6.children if not c.is_mainline)
        self.assertEqual(trap.san, "Nxe5")
        self.assertIn(2, trap.nags)
        # Trap refutation subtree preserved!
        self.assertEqual(len(trap.children), 1)
        self.assertEqual(trap.children[0].san, "b5")
        self.assertIn("awkwardly placed", trap.children[0].comment)

    def test_black_repertoire_side_detection_and_trap_exclusion(self):
        lines, game_count = repertoire.load_repertoire_pgn_text(BLACK_REP_PGN, db_name="Black_Repertoire")
        self.assertEqual(game_count, 1)
        # 6...Ne4?! is a player-side mistake -> excluded as trap sideline, leaving 1 playable line
        self.assertEqual(len(lines), 1)
        ln = lines[0]
        self.assertEqual(ln.side, "Black")
        self.assertEqual(ln.ref, "main")
        self.assertEqual(ln.branch_ply, 0)
        self.assertEqual(ln.player_moves_full, 7)

        # Verify 6...Ne4?! trap is attached after 6.Bh4 (index 10)
        nodes = ln.mainline_nodes()
        after_bh4 = nodes[10]
        self.assertEqual(after_bh4.san, "Bh4")
        traps = [c for c in after_bh4.children if not c.is_mainline]
        self.assertEqual(len(traps), 1)
        self.assertEqual(traps[0].san, "Ne4")
        self.assertIn(6, traps[0].nags)

    def test_stable_line_ids_survive_comment_edits(self):
        lines1, _ = repertoire.load_repertoire_pgn_text(WHITE_REP_PGN, db_name="White_Repertoire")
        edited = WHITE_REP_PGN.replace("Mainline Ruy Lopez.", "Updated Ruy Lopez plan!")
        lines2, _ = repertoire.load_repertoire_pgn_text(edited, db_name="White_Repertoire")
        self.assertEqual([l.id for l in lines1], [l.id for l in lines2])

    def test_side_detection_fallbacks(self):
        pgn = """
[Event "Sicilian Najdorf"]
[White "Opponent"]
[Black "Player"]
[Result "*"]

1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6 *
"""
        lines, _ = repertoire.load_repertoire_pgn_text(pgn, db_name="MyRep")
        self.assertEqual(lines[0].side, "Black")

    def test_real_scid_repertoires_readonly_sync(self):
        if not common.find_scid_exe(common.DEFAULT_SCID_DIR) or not os.path.isdir(common.DEFAULT_REPERTOIRE_DIR):
            self.skipTest("SCID 5.2 or repertoire directory not present on this machine")

        dbs = scid_sync.discover_databases(common.DEFAULT_REPERTOIRE_DIR)
        if not dbs:
            self.skipTest("No SCID repertoire databases found")

        with tempfile.TemporaryDirectory() as tmp:
            res = scid_sync.sync_repertoires(
                dbs,
                scid_dir=common.DEFAULT_SCID_DIR,
                cache_dir=os.path.join(tmp, "rep_cache"),
                sync_state_path=os.path.join(tmp, "rep_sync.json"),
                force=True,
            )
            self.assertEqual(res["errors"], [])
            self.assertGreater(len(res["lines"]), 50)
            sides = {ln.side for ln in res["lines"]}
            self.assertIn("White", sides)
            self.assertIn("Black", sides)


if __name__ == "__main__":
    unittest.main()
