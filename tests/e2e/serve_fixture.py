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


def fake_lichess(username, params):
    """The export API for "tester" and "blunderer" (any other name: no games)."""
    uid = username.lower()
    now = int(time.time() * 1000)
    since = int(params.get("since", 0))
    until = int(params.get("until", now + 1))
    if uid == "blunderer":
        # One analyzed rapid game with a clear blunder out of book (4. Qa4?? instead of 4. Nf3),
        # plus one unanalyzed rapid game so the blunder bar shows both drillable & unanalyzed counts
        out = []
        created1 = now - 2 * 86400 * 1000
        if since <= created1 <= until:
            out.append({
                "id": "blund001", "rated": True, "variant": "standard", "speed": "rapid",
                "createdAt": created1, "status": "resign", "winner": "black",
                "players": {
                    "white": {"user": {"name": "blunderer", "id": "blunderer"}},
                    "black": {"user": {"name": "Tactician", "id": "tactician"}},
                },
                "moves": "d4 d5 c4 e6 Nc3 Nf6 Qa4",
                "analysis": [
                    {"eval": 20}, {"eval": 20}, {"eval": 25}, {"eval": 25},
                    {"eval": 30}, {"eval": 30},
                    {"eval": -340, "best": "g1f3", "variation": "Nf3 Be7 e3", "judgment": {"name": "Blunder"}},
                ],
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

    settings_path = os.path.join(tmp, "settings.json")
    with open(settings_path, "w", encoding="utf-8") as f:
        json.dump({
            "training": {"home":False,"full":0},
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

    scid_sync.export_scid_to_pgn = fake_export
    state = server.AppState(
        settings_path=settings_path,
        progress_path=os.path.join(tmp, "progress.json"),
        sync_state_path=os.path.join(tmp, "sync_state.json"),
        cache_dir=os.path.join(tmp, "pgn_cache"),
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
