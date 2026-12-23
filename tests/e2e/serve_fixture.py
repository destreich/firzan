"""Serve SCID Drills on fixed sample data for the browser tests (no SCID install needed).

Usage: python tests/e2e/serve_fixture.py [port]   (default 0 = any free port)

Prints the server URL on its first line, then serves until stdin closes (the browser tests close it
to stop the server cleanly, which also removes the data folder) or Ctrl+C.

Creates a throwaway data folder with empty stand-in .si5 files and replaces the SCID export with a
copy of the matching PGN from tests/e2e/fixtures, so syncing works anywhere. The daily new-exercise
limit is 2 so the tests can reach it quickly. The games folder holds Master_Games (two short games).
Lichess is never contacted: the account "tester" has the games in LICHESS_GAMES, served by a fake API.
"""
import atexit
import json
import os
import shutil
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "src"))
sys.path.insert(0, os.path.join(HERE, ".."))

import scid5_sample  # noqa: E402
import scid_sync  # noqa: E402
import server  # noqa: E402

FIXTURES = os.path.join(HERE, "fixtures")

# (id, moves, tester's colour, days ago) for the fake Lichess account "tester"
LICHESS_GAMES = [
    ("main0001", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6", "white", 2),
    ("main0002", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 O-O", "white", 5),
    ("main0003", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6", "white", 9),
    ("berl0001", "e4 e5 Nf3 Nc6 Bb5 Nf6 d3 Bc5 c3 O-O", "white", 3),
    ("italian1", "e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6", "white", 4),
    ("sicilia1", "e4 c5 Nf3 d6 d4 cxd4", "white", 6),
]


# What Stockfish said of "blunderer"'s two blunders, as there is no engine here: the Elephant Trap
# (what 6. Nxd5 allowed) and Legal's mate (missed with 5. h3)
BLUNDER_CHECKS = {
    "blunder:trap0001:11": {
        "before": [{"cp": 40, "mate": None, "pv": ["e2e3", "f8e7"]}, {"cp": 35, "mate": None, "pv": ["g1f3"]}],
        "after": [
            {"cp": 420, "mate": None, "pv": "f6d5 g5d8 f8b4 d1d2 b4d2 e1d2 e8d8 e2e4".split()},
            {"cp": -90, "mate": None, "pv": ["f8e7", "d5e7"]},
        ],
    },
    "blunder:legal001:9": {
        "before": [
            {"cp": 99997, "mate": 3, "pv": "f3e5 g4d1 c4f7 e8e7 c3d5".split()},
            {"cp": 70, "mate": None, "pv": ["h2h3"]},
        ],
        "after": [{"cp": -40, "mate": None, "pv": ["g4f3"]}, {"cp": -60, "mate": None, "pv": ["g4e6"]}],
    },
}


def fake_lichess(username, params):
    """The export API for "tester" and "blunderer" (any other name: no games)."""
    uid = username.lower()
    now = int(time.time() * 1000)
    since = int(params.get("since", 0))
    until = int(params.get("until", now + 1))
    if uid == "blunderer":
        # Two analyzed rapid games, each with a blunder that makes a drill card (see BLUNDER_CHECKS),
        # plus one unanalyzed so the blunder bar shows both drillable & unanalyzed counts
        out = []
        for gid, days, moves, analysis in (
            ("trap0001", 3, "d4 d5 c4 e6 Nc3 Nf6 Bg5 Nbd7 cxd5 exd5 Nxd5", [{"eval": 30}] * 10 + [
                {"eval": -420, "best": "e2e3", "variation": "e3 Be7", "judgment": {"name": "Blunder"}},
            ]),
            ("legal001", 2, "e4 e5 Nf3 d6 Bc4 Bg4 Nc3 g6 h3", [{"eval": 30}] * 7 + [
                {"mate": 3},
                {"eval": 40, "best": "f3e5", "variation": "Nxe5 Bxd1", "judgment": {"name": "Blunder"}},
            ]),
        ):
            created = now - days * 86400 * 1000
            if since <= created <= until:
                out.append({
                    "id": gid, "rated": True, "variant": "standard", "speed": "rapid",
                    "createdAt": created, "status": "resign", "winner": "black",
                    "players": {
                        "white": {"user": {"name": "blunderer", "id": "blunderer"}},
                        "black": {"user": {"name": "Tactician", "id": "tactician"}},
                    },
                    "moves": moves, "analysis": analysis,
                })
        created2 = now - 1 * 86400 * 1000
        if since <= created2 <= until:
            out.append({
                "id": "unana001", "rated": True, "variant": "standard", "speed": "rapid",
                "createdAt": created2, "status": "resign", "winner": "white",
                "players": {
                    "white": {"user": {"name": "blunderer", "id": "blunderer"}},
                    "black": {"user": {"name": "ClubPlayer", "id": "clubplayer"}},
                },
                "moves": "d4 d5 c4 c6 Nf3 Nf6",
            })
        return iter(out)
    if uid != "tester":
        return iter(())
    out = []
    for gid, moves, colour, days in LICHESS_GAMES:
        created = now - days * 86400 * 1000
        if since <= created <= until:
            players = {"white": {"user": {"name": "Opponent", "id": "opponent"}},
                       "black": {"user": {"name": "Opponent", "id": "opponent"}}}
            players[colour] = {"user": {"name": "tester", "id": "tester"}}
            out.append({"id": gid, "rated": True, "variant": "standard", "speed": "blitz", "createdAt": created,
                        "status": "resign", "winner": colour, "players": players, "moves": moves})
    return iter(sorted(out, key=lambda r: r["createdAt"]))


def fake_export(si5_path, out_pgn_path, scid_dir=None, timeout=None):
    stem = os.path.splitext(os.path.basename(si5_path))[0]
    shutil.copyfile(os.path.join(FIXTURES, f"{stem}.pgn"), out_pgn_path)


class FilePicker:
    """Stands in for Windows' file dialog: always picks the sample reference database, or its PGN."""

    def __init__(self, path):
        self.path = path

    def pick_games_file(self, initial=None):
        return self.path + (".pgn" if initial == "pgn" else ".si5")


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    tmp = tempfile.mkdtemp(prefix="scid-drills-e2e-")
    atexit.register(shutil.rmtree, tmp, True)

    ex_dir = os.path.join(tmp, "exercises")
    rep_dir = os.path.join(tmp, "repertoire")
    games_dir = os.path.join(tmp, "collections")
    os.makedirs(ex_dir)
    os.makedirs(rep_dir)
    os.makedirs(games_dir)
    open(os.path.join(ex_dir, "Endgames.si5"), "wb").close()
    open(os.path.join(rep_dir, "White_Repertoire.si5"), "wb").close()
    open(os.path.join(games_dir, "Master_Games.si5"), "wb").close()

    # A small database to import as a reference database
    sample = os.path.join(tmp, "Sample_Games")
    scid5_sample.write(sample, scid5_sample.random_games(60))
    scid5_sample.write_pgn(sample + ".pgn", scid5_sample.random_games(75, seed=2))

    settings_path = os.path.join(tmp, "settings.json")
    with open(settings_path, "w", encoding="utf-8") as f:
        json.dump({
            "training": {"full": 0},
            "exercises_dir": ex_dir,
            "repertoire_dir": rep_dir,
            "games_dir": games_dir,
            "scid_dir": os.path.join(tmp, "no_scid"),
            # No engine, so results don't depend on what's installed (tests fake its verdicts)
            "engine_path": os.path.join(tmp, "no_engine"),
            "new_per_day": 2,
            "opening_new_per_day": 5,
            "opponent_delay_ms": 50,
            "sound_enabled": False,
            "auto_sync_on_startup": False,
        }, f)

    with open(os.path.join(tmp, "lichess_blunders.json"), "w", encoding="utf-8") as f:
        json.dump({"version": 1, "scanned": {}, "dismissed": [], "checks": BLUNDER_CHECKS}, f)

    scid_sync.export_scid_to_pgn = fake_export
    state = server.AppState(
        settings_path=settings_path,
        progress_path=os.path.join(tmp, "progress.json"),
        sync_state_path=os.path.join(tmp, "sync_state.json"),
        cache_dir=os.path.join(tmp, "pgn_cache"),
        dialog_provider=FilePicker(sample),
    )
    state.lichess._stream = fake_lichess
    summary = state.run_sync()
    if summary.get("errors"):
        raise SystemExit(f"fixture sync failed: {summary['errors']}")

    # Tailscale is never asked here, and the PC's sleep is never touched
    srv = server.DrillsServer(app_state=state, port=port, remote_options={
        "discover": lambda: {"state": "stopped", "error": "Tailscale isn't connected."},
        "keep_awake": lambda on: None,
    })
    print(srv.start(), flush=True)
    stdin_closed = threading.Event()
    threading.Thread(target=lambda: (sys.stdin.read(), stdin_closed.set()), daemon=True).start()
    try:
        while not stdin_closed.wait(0.5):
            pass
    except KeyboardInterrupt:
        pass
    finally:
        srv.stop()


if __name__ == "__main__":
    main()
