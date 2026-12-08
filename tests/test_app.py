"""The launcher's recovery plan when the embedded browser dies (see app._attach_webview2_recovery)."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src"))

import app  # noqa: E402


class TestRelaunchPlan(unittest.TestCase):
    def test_retries_the_window_then_falls_back_to_the_browser(self):
        argv = ["SCID Drills.pyw", "--port", "0"]
        for attempts in range(app.MAX_RELAUNCHES):
            cmd, nxt = app.relaunch_command(argv, attempts)
            self.assertEqual(cmd, [sys.executable, *argv])
            self.assertEqual(nxt, attempts + 1)
        cmd, nxt = app.relaunch_command(argv, app.MAX_RELAUNCHES)
        self.assertEqual(cmd, [sys.executable, *argv, "--browser"])
        self.assertEqual(nxt, app.MAX_RELAUNCHES + 1)

    def test_the_browser_fallback_is_the_end(self):
        self.assertIsNone(app.relaunch_command(["app.py", "--browser"], app.MAX_RELAUNCHES))


if __name__ == "__main__":
    unittest.main()
