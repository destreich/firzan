"""The launcher's recovery plan when the embedded browser dies (see app._attach_webview2_recovery)."""
import os
import sys
import tempfile
import threading
import types
import unittest
from unittest import mock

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


class FakeWindow:
    """A pywebview window, as far as the recovery uses it."""

    def __init__(self):
        self.events = types.SimpleNamespace(shown=Handlers(), loaded=Handlers(), closing=Handlers())
        self.native = None


class Handlers(list):
    def __iadd__(self, handler):
        self.append(handler)
        return self


@unittest.skipUnless(sys.platform == "win32", "the window is WebView2 on Windows")
class TestRecovery(unittest.TestCase):
    def test_a_copy_kept_in_the_tray_quits_for_the_new_one(self):
        done, order = threading.Event(), []

        def quit_app():
            order.append("quit")
            done.set()
        window = FakeWindow()
        with mock.patch.object(app, "FIRST_PAGE_TIMEOUT_S", 0.01), \
                mock.patch.object(app.common, "log_event"), \
                mock.patch.object(app.desktop, "remove_instance", lambda: order.append("no longer found")), \
                mock.patch("subprocess.Popen", lambda *args, **kw: order.append("new copy")):
            app._attach_webview2_recovery(window, "http://127.0.0.1:1/", quit_app, keeps_running=lambda: True)
            for shown in window.events.shown:
                shown()   # no page ever loads
            self.assertTrue(done.wait(10))
        # Were it still found, the new copy would hand over to it and exit
        self.assertEqual(order, ["no longer found", "new copy", "quit"])


if __name__ == "__main__":
    unittest.main()
