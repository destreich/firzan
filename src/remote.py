"""Using SCID Drills from your other devices, over Tailscale.

While the setting is on, a second listener serves the app on this PC's Tailscale address (and
nowhere else: not on your home or school network). Only devices signed in to your Tailscale
network can reach it, and Tailscale encrypts the traffic. One long-lived thread watches
Tailscale: it binds when Tailscale connects, moves when the address changes, and keeps the PC
from sleeping while the setting is on.
"""
import threading

import desktop

WAIT_S = 15    # Tailscale not connected yet: look again this often
CHECK_S = 60   # serving: check the address this often


class RemoteAccess:
    def __init__(self, make_server, discover=desktop.tailscale_self, keep_awake=desktop.keep_awake):
        """make_server(ip, port, allowed_hosts) -> an HTTP server for remote clients (not yet serving)."""
        self._make_server = make_server
        self._discover = discover
        self._keep_awake = keep_awake
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread = None
        self._want = (False, 0)
        self._httpd = None
        self._serve_thread = None
        self._bound = None
        self._hosts = set()
        self._status = {"state": "off", "url": "", "ip_url": "", "error": ""}

    # -- control
    def configure(self, enabled, port):
        with self._lock:
            self._want = (bool(enabled), int(port))
            if enabled and (self._thread is None or not self._thread.is_alive()):
                self._stop.clear()
                self._status = {"state": "starting", "url": "", "ip_url": "", "error": ""}
                self._thread = threading.Thread(target=self._run, name="remote-access", daemon=True)
                self._thread.start()
        self._wake.set()

    def stop(self, timeout=5):
        self._stop.set()
        self._wake.set()
        t = self._thread
        if t is not None:
            t.join(timeout)

    def status(self):
        with self._lock:
            out = dict(self._status)
            out["enabled"], out["port"] = self._want
            return out

    # -- the watcher thread
    def _set(self, **status):
        with self._lock:
            self._status = {"state": "off", "url": "", "ip_url": "", "error": "", **status}

    def _run(self):
        awake = False
        try:
            while not self._stop.is_set():
                with self._lock:
                    enabled, port = self._want
                if not enabled:
                    self._close()
                    if awake:
                        self._keep_awake(False)
                        awake = False
                    self._set(state="off")
                    self._wake.wait()
                    self._wake.clear()
                    continue
                if not awake:
                    self._keep_awake(True)
                    awake = True
                me = self._discover()
                if me.get("state") != "running":
                    self._close()
                    self._set(state="waiting", error=me.get("error") or "Tailscale isn't connected.")
                    wait = WAIT_S
                else:
                    self._serve(me, port)
                    wait = CHECK_S if self._httpd is not None else WAIT_S
                self._wake.wait(wait)
                self._wake.clear()
        finally:
            self._close()
            if awake:
                self._keep_awake(False)
            self._set(state="off")

    def _serve(self, me, port):
        ip = me["ip"]
        hosts = {f"{h}:{port}" for h in (ip, me.get("dns"), me.get("name")) if h}
        url = f"http://{me.get('dns') or ip}:{port}/"
        ip_url = f"http://{ip}:{port}/"
        if self._bound == (ip, port) and self._httpd is not None:
            self._hosts.clear()
            self._hosts.update(hosts)
            self._set(state="on", url=url, ip_url=ip_url)
            return
        self._close()
        self._hosts = set(hosts)
        try:
            httpd = self._make_server(ip, port, self._hosts)
        except OSError as exc:
            # 10048/98: in use; 10013: held exclusively by another program, or reserved by Windows
            in_use = getattr(exc, "winerror", None) in (10013, 10048) or getattr(exc, "errno", None) in (98, 10048)
            why = (f"Port {port} is in use (or reserved by Windows): pick another." if in_use
                   else f"Could not listen on {ip}:{port}: {exc}")
            self._set(state="error", error=why)
            return
        self._httpd = httpd
        self._bound = (ip, port)
        self._serve_thread = threading.Thread(target=httpd.serve_forever, name="remote-http", daemon=True)
        self._serve_thread.start()
        self._set(state="on", url=url, ip_url=ip_url)

    def _close(self):
        httpd, self._httpd, self._bound = self._httpd, None, None
        if httpd is None:
            return
        httpd.shutdown()
        httpd.server_close()
        if self._serve_thread is not None:
            self._serve_thread.join(5)
            self._serve_thread = None
