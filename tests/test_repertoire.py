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
        # Trunk-first: primary mainline drills from move 1 so shared intro moves are covered!
        self.assertEqual(main_line.ref, "main")
        self.assertEqual(main_line.branch_ply, 0)
        self.assertEqual(main_line.player_moves_branch, 7)  # 1.e4 through 7.Bb3

        # Sideline (3...Nf6) diverges at ply 6 -> branch_ply = 6 (White's turn for 4.d3, 5.c3)
        self.assertEqual(berlin_line.ref, "3...Nf6")
        self.assertEqual(berlin_line.branch_ply, 6)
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
        # For Black, move 1 starts at ply 1 (right after White's 1.d4)
        self.assertEqual(ln.branch_ply, 1)
        self.assertEqual(ln.player_moves_full, 7)
        self.assertEqual(ln.player_moves_branch, 7)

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
        self.assertEqual([ln.id for ln in lines1], [ln.id for ln in lines2])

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

    def test_nested_subtrunk_coverage_in_from_branch_mode(self):
        pgn = """
[Event "E6 Scotch"]
[Site "Rep_Black"]
[Result "*"]
1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Nxd4 Bc5 5. Be3 (5. Nxc6 Qf6 6. Qf3 (6. Qd2 dxc6 7. Nc3 Be6) 6... bxc6 7. Qg3 d6) 5... Qf6 6. c3 Nge7 *
"""
        lines, _ = repertoire.load_repertoire_pgn_text(pgn, db_name="Black_Repertoire")
        self.assertEqual(len(lines), 3)
        by_ref = {ln.ref: ln for ln in lines}
        # Main line starts from move 1 (ply 1, right after 1.e4)
        self.assertEqual(by_ref["main"].branch_ply, 1)
        # Sub-trunk 5.Nxc6 starts right after 5.Nxc6 (ply 9) -> covers 5...Qf6! AND 6...bxc6
        self.assertEqual(by_ref["5.Nxc6"].branch_ply, 9)
        # Nested sideline 6.Qd2 starts right after 6.Qd2 (ply 11) -> covers 6...dxc6
        self.assertEqual(by_ref["5.Nxc6 / 6.Qd2"].branch_ply, 11)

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


START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -"


def _key(moves, root=START):
    return f"{root}|{moves}"


class TestLineMigrationPlanner(unittest.TestCase):
    """plan_line_migrations: progress follows lines whose IDs change after repertoire edits."""

    def _plan(self, old, new, studied, **kw):
        return repertoire.plan_line_migrations(old, new, has_progress=lambda lid: lid in studied, **kw)

    def test_extended_line_inherits_progress(self):
        old = {"a": _key("e2e4 e7e5 g1f3")}
        new = {"b": _key("e2e4 e7e5 g1f3 b8c6 f1b5")}
        self.assertEqual(self._plan(old, new, {"a"}), [("a", "b", "extended")])

    def test_shortened_line_inherits_progress(self):
        old = {"a": _key("e2e4 e7e5 g1f3 b8c6 f1b5")}
        new = {"b": _key("e2e4 e7e5 g1f3")}
        self.assertEqual(self._plan(old, new, {"a"}), [("a", "b", "shortened")])

    def test_branching_extension_goes_to_main_branch_only(self):
        old = {"a": _key("e2e4 e7e5 g1f3")}
        new = {
            "side": _key("e2e4 e7e5 g1f3 g8f6"),
            "main": _key("e2e4 e7e5 g1f3 b8c6"),
        }
        plan = self._plan(old, new, {"a"}, new_order={"main": 0, "side": 1})
        self.assertEqual(plan, [("a", "main", "extended")])

    def test_closest_length_wins_over_order(self):
        old = {"a": _key("e2e4 e7e5 g1f3")}
        new = {
            "far": _key("e2e4 e7e5 g1f3 b8c6 f1b5 a7a6"),
            "near": _key("e2e4 e7e5 g1f3 b8c6"),
        }
        plan = self._plan(old, new, {"a"}, new_order={"far": 0, "near": 1})
        self.assertEqual(plan, [("a", "near", "extended")])

    def test_unstudied_and_unchanged_lines_do_not_move(self):
        old = {"same": _key("d2d4 d7d5"), "unstudied": _key("e2e4 e7e5")}
        new = {"same": _key("d2d4 d7d5"), "x": _key("e2e4 e7e5 g1f3")}
        # "same" is studied but unchanged; "unstudied" changed but has no progress
        self.assertEqual(self._plan(old, new, {"same"}), [])

    def test_never_overwrites_a_line_with_its_own_progress(self):
        old = {"a": _key("e2e4 e7e5")}
        new = {"b": _key("e2e4 e7e5 g1f3")}
        self.assertEqual(self._plan(old, new, {"a", "b"}), [])

    def test_unrelated_lines_and_other_roots_do_not_match(self):
        other_root = "8/8/8/8/8/8/8/K6k w - -"
        old = {"a": _key("e2e4 e7e5")}
        new = {"b": _key("d2d4 d7d5"), "c": _key("e2e4 e7e5 g1f3", root=other_root)}
        self.assertEqual(self._plan(old, new, {"a"}), [])

    def test_occurrence_renumbering_chain_keeps_each_lines_progress(self):
        # A new line with the same leaf position is inserted first, shifting X -> X#2 -> X#3
        old = {"X": _key("e2e4 e7e5 g1f3"), "X#2": _key("d2d4 d7d5 g1f3")}
        new = {
            "X": _key("c2c4 c7c5 g1f3"),
            "X#2": _key("e2e4 e7e5 g1f3"),
            "X#3": _key("d2d4 d7d5 g1f3"),
        }
        plan = sorted(self._plan(old, new, {"X", "X#2"}))
        self.assertEqual(plan, [("X", "X#2", "renumbered"), ("X#2", "X#3", "renumbered")])

    def test_each_target_receives_at_most_once(self):
        # Two studied lines both trimmed back to the same shared stem
        old = {"a": _key("e2e4 e7e5 g1f3 b8c6"), "b": _key("e2e4 e7e5 g1f3 g8f6 f3e5")}
        new = {"stem": _key("e2e4 e7e5 g1f3")}
        plan = self._plan(old, new, {"a", "b"}, priority={"a": 1, "b": 9})
        self.assertEqual(plan, [("a", "stem", "shortened")])  # closest length first

    def test_parsed_repertoire_extension_round_trip(self):
        before, _ = repertoire.load_repertoire_pgn_text(WHITE_REP_PGN, db_name="white_rep")
        extended_pgn = WHITE_REP_PGN.replace("5. c3 {Solid anti-Berlin setup.})", "5. c3 {Solid anti-Berlin setup.} O-O 6. O-O)")
        after, _ = repertoire.load_repertoire_pgn_text(extended_pgn, db_name="white_rep")
        old = {ln.id: repertoire.line_path_key(ln) for ln in before}
        new = {ln.id: repertoire.line_path_key(ln) for ln in after}
        berlin_old = next(ln.id for ln in before if "Nf6" in ln.ref)
        berlin_new = next(ln.id for ln in after if "Nf6" in ln.ref)
        self.assertNotEqual(berlin_old, berlin_new)
        plan = self._plan(old, new, set(old), new_order={ln.id: ln.order_index for ln in after})
        self.assertEqual(plan, [(berlin_old, berlin_new, "extended")])


if __name__ == "__main__":
    unittest.main()
