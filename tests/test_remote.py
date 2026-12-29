"""Tests for using the app from your other devices (remote.py, desktop.py and the server's remote
listener): Tailscale's status, the listener starting, moving and stopping, what a remote client may
do, the settings only this PC changes, and a second launch handing over to the running copy."""
import http.client
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import desktop
import remote
import server

RUNNING = json.dumps({
    "BackendState": "Running",
    "Self": {"DNSName": "Home-PC.tail1234.ts.net.", "HostName": "Home-PC", "TailscaleIPs": ["100.101.1.2", "fd7a::2"],
             "UserID": 111},
})
ME = 111       # the Tailscale user this PC is signed in as
SOMEONE = 222  # someone else's (a machine shared with you)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for(pred, timeout=5):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        time.sleep(0.02)
    return False


class TestTailscaleStatus(unittest.TestCase):
    def test_running_device(self):
        me = desktop.parse_tailscale_status(RUNNING)
        self.assertEqual(me, {"state": "running", "ip": "100.101.1.2", "dns": "home-pc.tail1234.ts.net", "name": "home-pc",
                              "user": ME})

    def test_not_connected(self):
        me = desktop.parse_tailscale_status(json.dumps({"BackendState": "NeedsLogin", "Self": {}}))
        self.assertEqual(me["state"], "stopped")
        self.assertIn("not signed in", me["error"])
        self.assertEqual(desktop.parse_tailscale_status("")["state"], "stopped")

    def test_missing_or_silent_cli(self):
        self.assertEqual(desktop.tailscale_self(find=lambda: None)["state"], "missing")

        def silent(*a, **k):
            raise OSError("no")

        self.assertEqual(desktop.tailscale_self(run=silent, find=lambda: "tailscale")["state"], "stopped")

        class Done:
            stdout = RUNNING

        self.assertEqual(desktop.tailscale_self(run=lambda *a, **k: Done(), find=lambda: "ts")["ip"], "100.101.1.2")

    def test_who_a_device_belongs_to(self):
        person = json.dumps({"Node": {"User": ME}, "UserProfile": {"ID": ME, "LoginName": "me@example.com"}})
        tagged = json.dumps({"Node": {"User": 333, "Tags": ["tag:server"]}, "UserProfile": {"ID": 333}})
        self.assertEqual(desktop.parse_tailscale_whois(person), {"user": ME, "tagged": False})
        self.assertEqual(desktop.parse_tailscale_whois(tagged), {"user": 333, "tagged": True})
        self.assertIsNone(desktop.parse_tailscale_whois("no such peer"))
        self.assertIsNone(desktop.parse_tailscale_whois("{}"))

        class Failed:
            returncode = 1
            stdout = ""

        self.assertIsNone(desktop.tailscale_whois("100.1.1.1", run=lambda *a, **k: Failed(), find=lambda: "ts"))
        self.assertIsNone(desktop.tailscale_whois("100.1.1.1", find=lambda: None))

    def test_autostart_command_starts_in_the_tray(self):
        self.assertTrue(desktop.launch_command().endswith(" --background"))
        self.assertFalse(desktop.launch_command(background=False).endswith("--background"))


class ServerCase(unittest.TestCase):
    """A DrillsServer whose "Tailscale address" is 127.0.0.1 (a fake discover)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        with open(os.path.join(self.tmp.name, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({}, f)
        self.state = server.AppState(
            settings_path=os.path.join(self.tmp.name, "settings.json"),
            progress_path=os.path.join(self.tmp.name, "progress.json"),
            sync_state_path=os.path.join(self.tmp.name, "sync_state.json"),
        )
        self.me = {"state": "running", "ip": "127.0.0.1", "dns": "home-pc.tail1234.ts.net", "name": "home-pc",
                   "user": ME}
        self.awake = []
        self.visitor = {"user": ME, "tagged": False}  # who Tailscale says the test client is
        self.lookups = []

        def whois(ip):
            self.lookups.append(ip)
            return dict(self.visitor) if self.visitor else None

        self.srv = server.DrillsServer(app_state=self.state, remote_options={
            "discover": lambda: dict(self.me), "keep_awake": self.awake.append, "whois": whois,
        })
        self.srv.start()
        self.port = free_port()

    def tearDown(self):
        self.srv.stop()
        self.state.lichess.stop()
        self.tmp.cleanup()

    def turn_on(self):
        self.state.update_settings({"remote_access": True, "remote_port": self.port})
        self.assertTrue(wait_for(lambda: self.srv.remote.status()["state"] == "on"), self.srv.remote.status())

    def request(self, method, path, body=None, host=None, token=None, port=None):
        port = port or self.port
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        headers = {"Host": host or f"home-pc.tail1234.ts.net:{port}"}
        if body is not None:
            headers["Content-Type"] = "application/json"
            headers["X-SCID-Token"] = token if token is not None else self.srv.remote_token
        conn.request(method, path, body=json.dumps(body) if body is not None else None, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        conn.close()
        return resp.status, raw


class TestRemoteListener(ServerCase):
    def test_off_by_default(self):
        st = self.state.desktop_status()
        self.assertEqual((st["remote"]["state"], st["remote"]["enabled"]), ("off", False))
        self.assertEqual(self.state.cfg["remote_port"], 8765)
        self.assertFalse(st["tray_available"])
        self.assertEqual(self.awake, [])

    def test_serves_the_app_to_your_devices(self):
        self.turn_on()
        st = self.srv.remote.status()
        self.assertEqual(st["url"], f"http://home-pc.tail1234.ts.net:{self.port}/")
        self.assertEqual(st["ip_url"], f"http://127.0.0.1:{self.port}/")
        self.assertEqual(self.awake, [True])  # the PC stays awake while it's on
        status, page = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b'name="scid-remote" content="1"', page)
        self.assertIn(self.srv.remote_token.encode(), page)
        self.assertNotIn(self.srv.api_token.encode(), page)  # its own key
        # By its short name and its address too, but not by any other name (DNS rebinding)
        self.assertEqual(self.request("GET", "/", host=f"home-pc:{self.port}")[0], 200)
        self.assertEqual(self.request("GET", "/", host=f"127.0.0.1:{self.port}")[0], 200)
        self.assertEqual(self.request("GET", "/", host=f"evil.example:{self.port}")[0], 403)
        # The window's own key doesn't work here
        self.assertEqual(self.request("POST", "/api/settings", {}, token=self.srv.api_token)[0], 403)
        # The window on this PC is still told it isn't remote
        conn = http.client.HTTPConnection("127.0.0.1", self.srv.port, timeout=5)
        conn.request("GET", "/")
        self.assertIn(b'name="scid-remote" content="0"', conn.getresponse().read())
        conn.close()

    def test_what_a_remote_client_may_do(self):
        self.turn_on()
        with mock.patch.object(server.webbrowser, "open") as opened:
            status, raw = self.request("POST", "/api/open-url", {"url": "https://lichess.org/abc"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw), {"ok": True, "url": "https://lichess.org/abc", "open_here": True})
        opened.assert_not_called()  # the laptop's browser opens it, not this PC's
        for path in ("/api/dialog/folder", "/api/dialog/file", "/api/open-cache", "/api/app/show",
                     "/api/refdb/import", "/api/refdb/remove", "/api/refdb/rename", "/api/sharing/folder"):
            self.assertEqual(self.request("POST", path, {})[0], 403, path)
        # Settings: everything but whether this PC stays reachable
        status, raw = self.request("POST", "/api/settings", {
            "remote_access": False, "run_in_background": True, "new_per_day": 7,
        })
        self.assertEqual(status, 200)
        cfg = json.loads(raw)["settings"]
        self.assertEqual((cfg["remote_access"], cfg["run_in_background"], cfg["new_per_day"]), (True, False, 7))
        self.assertEqual(self.srv.remote.status()["state"], "on")

    def test_only_your_own_devices_get_in(self):
        self.turn_on()
        self.assertEqual(self.request("GET", "/")[0], 200)
        for _ in range(5):
            self.request("GET", "/api/desktop/status")
        self.assertEqual(self.lookups, ["127.0.0.1"])  # looked up once, then remembered
        for who in ({"user": SOMEONE, "tagged": False}, {"user": ME, "tagged": True}, None):
            self.visitor = who
            self.srv.remote._visitors.clear()
            status, raw = self.request("GET", "/")
            self.assertEqual(status, 403, who)
            self.assertIn(b"isn't signed in to Tailscale as the owner", raw)
            self.assertEqual(self.request("POST", "/api/settings", {"new_per_day": 3})[0], 403, who)
        self.assertNotEqual(self.state.cfg["new_per_day"], 3)

    def test_turning_off_closes_the_port_and_lets_the_pc_sleep(self):
        self.turn_on()
        self.state.update_settings({"remote_access": False})
        self.assertTrue(wait_for(lambda: self.srv.remote.status()["state"] == "off"))
        self.assertTrue(wait_for(lambda: self.awake == [True, False]), self.awake)
        with self.assertRaises(OSError):
            self.request("GET", "/")
        # and on again
        self.turn_on()
        self.assertEqual(self.awake, [True, False, True])

    def test_waits_for_tailscale(self):
        self.me = {"state": "stopped", "error": "Tailscale is installed but not signed in."}
        self.state.update_settings({"remote_access": True, "remote_port": self.port})
        self.assertTrue(wait_for(lambda: self.srv.remote.status()["state"] == "waiting"))
        self.assertIn("not signed in", self.srv.remote.status()["error"])
        with self.assertRaises(OSError):
            self.request("GET", "/")
        # Tailscale connects: it serves at the next look
        self.me = {"state": "running", "ip": "127.0.0.1", "dns": "home-pc.tail1234.ts.net", "name": "home-pc",
                   "user": ME}
        self.srv.remote._wake.set()
        self.assertTrue(wait_for(lambda: self.srv.remote.status()["state"] == "on"))

    def test_port_in_use(self):
        with socket.socket() as busy:
            busy.bind(("127.0.0.1", self.port))
            busy.listen(1)
            self.state.update_settings({"remote_access": True, "remote_port": self.port})
            self.assertTrue(wait_for(lambda: self.srv.remote.status()["state"] == "error"))
        self.assertIn("in use", self.srv.remote.status()["error"])

    def test_stopping_the_app_stops_every_thread(self):
        self.turn_on()
        self.srv.stop()
        self.assertFalse(self.srv.remote._thread.is_alive())
        self.assertEqual(self.awake, [True, False])
        self.srv = mock.Mock()  # tearDown: already stopped


class FakeAutostart:
    command = "Firzan.exe --background"

    def __init__(self):
        self.value = None

    @staticmethod
    def available():
        return True

    def current(self):
        return self.value

    def set(self, on):
        self.value = self.command if on else None
        return True


class TestAutostartEntry(unittest.TestCase):
    def test_the_entry_from_before_the_rename_goes(self):
        entries = {"SCID Drills": "SCID Drills.exe --background", "Another": "app.exe"}

        class Registry(mock.MagicMock):
            def SetValueEx(self, key, name, _, kind, value):
                entries[name] = value

            def DeleteValue(self, key, name):
                if name not in entries:
                    raise FileNotFoundError
                del entries[name]

        auto = desktop.Autostart("Firzan.exe --background")
        with mock.patch.dict(sys.modules, {"winreg": Registry()}), mock.patch.object(auto, "available", lambda: True):
            self.assertTrue(auto.set(True))
            self.assertEqual(entries, {"Firzan": "Firzan.exe --background", "Another": "app.exe"})
            self.assertTrue(auto.set(False))
            self.assertEqual(entries, {"Another": "app.exe"})


class TestDesktopSettings(ServerCase):
    def test_start_with_windows_needs_the_tray(self):
        auto = self.state.autostart = FakeAutostart()
        changes = []
        self.state.on_desktop_change = lambda: changes.append(self.state.cfg["run_in_background"])
        cfg = self.state.update_settings({"run_in_background": True, "start_with_windows": True})["settings"]
        self.assertEqual((cfg["run_in_background"], cfg["start_with_windows"]), (True, True))
        self.assertEqual(auto.value, auto.command)
        self.assertEqual(changes, [True])
        # No tray: no starting with Windows either
        cfg = self.state.update_settings({"run_in_background": False, "start_with_windows": True})["settings"]
        self.assertEqual((cfg["run_in_background"], cfg["start_with_windows"]), (False, False))
        self.assertIsNone(auto.value)
        self.assertEqual(changes, [True, False])
        self.assertTrue(self.state.desktop_status()["autostart_available"])

    def test_port_is_checked(self):
        for bad in (80, 70000, "x"):
            self.state.update_settings({"remote_port": bad})
            self.assertEqual(self.state.cfg["remote_port"], 8765)
        self.state.update_settings({"remote_port": "9000"})
        self.assertEqual(self.state.cfg["remote_port"], 9000)


class TestSecondLaunch(ServerCase):
    def test_a_second_launch_brings_the_window_up(self):
        shown = threading.Event()
        self.state.on_show_window = shown.set
        path = os.path.join(self.tmp.name, "instance.json")
        desktop.write_instance(self.srv.port, self.srv.api_token, path=path)
        self.assertTrue(desktop.show_running_instance(path=path))
        self.assertTrue(shown.is_set())
        desktop.remove_instance(path=path)
        self.assertFalse(os.path.exists(path))
        self.assertFalse(desktop.show_running_instance(path=path))  # nothing running

    def test_a_wrong_key_is_refused(self):
        path = os.path.join(self.tmp.name, "instance.json")
        desktop.write_instance(self.srv.port, "not-the-key", path=path)
        self.assertFalse(desktop.show_running_instance(path=path))


class TestRemoteAccessUnit(unittest.TestCase):
    def test_moves_when_the_address_changes(self):
        made = []

        class FakeHTTPD:
            def __init__(self, ip, port):
                self.ip, self.port = ip, port
                self.stopped = threading.Event()
                self.closed = False

            def serve_forever(self):
                self.stopped.wait()

            def shutdown(self):
                self.stopped.set()

            def server_close(self):
                self.closed = True

        def make(ip, port, hosts):
            made.append(FakeHTTPD(ip, port))
            return made[-1]

        me = {"state": "running", "ip": "100.64.0.1", "dns": "pc.ts.net", "name": "pc", "user": ME}
        ra = remote.RemoteAccess(make, discover=lambda: dict(me), keep_awake=lambda on: None)
        ra.configure(True, 9000)
        self.assertTrue(wait_for(lambda: ra.status()["state"] == "on"))
        me["ip"] = "100.64.0.2"
        ra._wake.set()
        self.assertTrue(wait_for(lambda: len(made) == 2))
        self.assertTrue(made[0].closed)
        self.assertTrue(wait_for(lambda: ra.status()["ip_url"] == "http://100.64.0.2:9000/"))
        ra.stop()
        self.assertTrue(made[1].closed)
        self.assertEqual(ra.status()["state"], "off")


class TestVisitorLookups(unittest.TestCase):
    def test_remembered_for_a_while_and_refused_until_known(self):
        now = [0.0]
        answers = {"100.1.1.1": {"user": ME, "tagged": False}, "100.2.2.2": {"user": SOMEONE, "tagged": False}}
        asked = []

        def whois(ip):
            asked.append(ip)
            return answers.get(ip)

        ra = remote.RemoteAccess(lambda *a: None, whois=whois, clock=lambda: now[0])
        self.assertFalse(ra.allows("100.1.1.1"))  # this PC's own user isn't known yet
        self.assertEqual(asked, [])
        ra._owner = ME
        self.assertTrue(ra.allows("100.1.1.1"))
        self.assertFalse(ra.allows("100.2.2.2"))
        self.assertFalse(ra.allows("100.3.3.3"))  # unknown: refused
        self.assertTrue(ra.allows("100.1.1.1"))
        self.assertEqual(asked, ["100.1.1.1", "100.2.2.2", "100.3.3.3"])
        now[0] += remote.DENY_S + 1  # refusals are asked again soon, approvals later
        ra.allows("100.1.1.1")
        ra.allows("100.2.2.2")
        self.assertEqual(asked[3:], ["100.2.2.2"])
        now[0] += remote.ALLOW_S
        ra.allows("100.1.1.1")
        self.assertEqual(asked[-1], "100.1.1.1")

    def test_serve_updates_hosts_without_emptying_allowed_set(self):
        class DummyServer:
            def serve_forever(self):
                pass

            def shutdown(self):
                pass

            def server_close(self):
                pass

        ra = remote.RemoteAccess(lambda ip, port, hosts: DummyServer())
        me = {"ip": "100.1.1.1", "dns": "pc.ts.net", "name": "pc", "user": ME}
        ra._serve(me, 8765)
        try:
            seen_empty = []
            orig_hosts = ra._hosts

            class SpySet(set):
                def clear(self):
                    seen_empty.append(True)
                    super().clear()

            ra._hosts = SpySet(orig_hosts)
            # Updating dns hostname adds the new host and removes only the stale one without clear()
            ra._serve({**me, "dns": "pc2.ts.net"}, 8765)
            self.assertEqual(seen_empty, [])
            self.assertIn("100.1.1.1:8765", ra._hosts)
            self.assertIn("pc2.ts.net:8765", ra._hosts)
            self.assertNotIn("pc.ts.net:8765", ra._hosts)
        finally:
            ra._close()


if __name__ == "__main__":
    unittest.main()
