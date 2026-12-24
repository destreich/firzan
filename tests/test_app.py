"""The launcher's recovery plan when the embedded browser dies (see app._attach_webview2_recovery)."""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src"))

import app  # noqa: E402


class TestTaskbarId(unittest.TestCase):
    def test_the_window_has_the_name_of_a_pin_of_the_launcher(self):
        with tempfile.TemporaryDirectory() as tmp:
            exe = os.path.join(os.path.realpath(tmp), "Firzan.exe")
            self.assertEqual(app.taskbar_id(exe), "Firzan.Desktop")   # not built
            open(exe, "w").close()
            self.assertEqual(app.taskbar_id(exe), exe)
            spaced = os.path.join(tmp, "my apps", "Firzan.exe")   # Windows takes no spaces in it
            os.mkdir(os.path.dirname(spaced))
            open(spaced, "w").close()
            self.assertEqual(app.taskbar_id(spaced), "Firzan.Desktop")


class TestRelaunchPlan(unittest.TestCase):
    def test_retries_the_window_then_falls_back_to_the_browser(self):
        argv = ["Firzan.pyw", "--port", "0"]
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
