"""Serve SCID Drills on fixed sample data for the browser tests (no SCID install needed).

Usage: python tests/e2e/serve_fixture.py [port]   (default 0 = any free port)

Prints the server URL on its first line, then serves until stdin closes (the browser tests close it
to stop the server cleanly, which also removes the data folder) or Ctrl+C.

Creates a throwaway data folder with empty stand-in .si5 files and replaces the SCID export with a
copy of the matching PGN from tests/e2e/fixtures, so syncing works anywhere. The daily new-exercise
limit is 2 so the tests can reach it quickly. The games folder holds Master_Games (two short games).
"""
import atexit
import json
import os
import shutil
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "src"))

import scid_sync  # noqa: E402
import server  # noqa: E402

FIXTURES = os.path.join(HERE, "fixtures")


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
    summary = state.run_sync()
    if summary.get("errors"):
        raise SystemExit(f"fixture sync failed: {summary['errors']}")

    srv = server.DrillsServer(app_state=state, port=port)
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
