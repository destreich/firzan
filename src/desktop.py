"""Desktop helpers for Firzan on Windows: this PC on your Tailscale network, keeping the PC
awake while your other devices may use it, starting with Windows, and running one copy at a time.

Everything here degrades to a no-op (or "not available") off Windows or without Tailscale.
"""
import json
import os
import shutil
import subprocess
import sys
import urllib.error
import urllib.request

import common

TAILSCALE_TIMEOUT_S = 8
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_VALUE = "Firzan"
# From when the app was called SCID Drills. The mutex keeps that name, so that a copy from before the
# rename that still runs in the tray and a new one never use the same data at once.
OLD_RUN_VALUE = "SCID Drills"
MUTEX_NAME = "Local\\SCIDDrills.Instance"
INSTANCE_PATH = os.path.join(common.DATA_DIR, "instance.json")
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


# ----------------------------------------------------------------- Tailscale
def find_tailscale():
    """The Tailscale command-line program, or None when Tailscale isn't installed."""
    exe = shutil.which("tailscale")
    if exe:
        return exe
    for base in (os.environ.get("ProgramFiles"), r"C:\Program Files"):
        if base:
            p = os.path.join(base, "Tailscale", "tailscale.exe")
            if os.path.isfile(p):
                return p
    return None


def parse_tailscale_status(text):
    """This device from `tailscale status --json`: {"state": "running", "ip", "dns", "name", "user":
    the ID of the Tailscale user it's signed in as}, or {"state": "stopped", "error"} when Tailscale
    is installed but not connected."""
    try:
        data = json.loads(text or "")
    except ValueError:
        return {"state": "stopped", "error": "Tailscale didn't answer."}
    backend = str(data.get("BackendState") or "")
    me = data.get("Self") or {}
    ips = [ip for ip in (me.get("TailscaleIPs") or ()) if "." in str(ip)]
    if backend != "Running" or not ips:
        why = {
            "NeedsLogin": "Tailscale is installed but not signed in.",
            "Stopped": "Tailscale is turned off.",
            "Starting": "Tailscale is starting.",
            "NoState": "Tailscale isn't running: open the Tailscale app and sign in.",
        }.get(backend, "Tailscale isn't connected.")
        return {"state": "stopped", "error": why}
    dns = str(me.get("DNSName") or "").rstrip(".").lower()
    name = dns.split(".")[0] if dns else str(me.get("HostName") or "").lower()
    return {"state": "running", "ip": ips[0], "dns": dns, "name": name, "user": me.get("UserID")}


def tailscale_self(run=subprocess.run, find=find_tailscale):
    """This PC on your Tailscale network (see parse_tailscale_status), or {"state": "missing"}."""
    exe = find()
    if not exe:
        return {"state": "missing", "error": "Tailscale isn't installed on this PC."}
    try:
        proc = run(
            [exe, "status", "--json"], capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=TAILSCALE_TIMEOUT_S, creationflags=_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return {"state": "stopped", "error": "Tailscale didn't answer."}
    return parse_tailscale_status(proc.stdout)


def parse_tailscale_whois(text):
    """The Tailscale user a device is signed in as, from `tailscale whois --json`: {"user": ID,
    "tagged": True for a tagged device (one owned by tags, not a person)}, or None."""
    try:
        data = json.loads(text or "")
    except ValueError:
        return None
    node = data.get("Node") or {}
    profile = data.get("UserProfile") or {}
    user = profile.get("ID", node.get("User"))
    if user is None:
        return None
    return {"user": user, "tagged": bool(node.get("Tags"))}


def tailscale_whois(ip, run=subprocess.run, find=find_tailscale):
    """Who the device at a Tailscale address belongs to (parse_tailscale_whois), or None."""
    exe = find()
    if not exe:
        return None
    try:
        proc = run(
            [exe, "whois", "--json", str(ip)], capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=TAILSCALE_TIMEOUT_S, creationflags=_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return parse_tailscale_whois(proc.stdout) if proc.returncode == 0 else None


# ----------------------------------------------------------------- keeping the PC awake
ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001


def keep_awake(on):
    """Ask Windows not to sleep (the display may still turn off) until called with False.

    The request belongs to the calling thread: make both calls from the same long-lived thread.
    """
    if sys.platform != "win32":
        return
    try:
        import ctypes
        flags = ES_CONTINUOUS | (ES_SYSTEM_REQUIRED if on else 0)
        ctypes.windll.kernel32.SetThreadExecutionState(flags)
    except (OSError, AttributeError):
        pass


# ----------------------------------------------------------------- starting with Windows
def launch_command(background=True):
    """How Windows should start the app: the Firzan.exe launcher, else pythonw with the .pyw."""
    exe = os.path.join(common.PROJECT_DIR, "Firzan.exe")
    if os.path.isfile(exe):
        cmd = f'"{exe}"'
    else:
        py = sys.executable
        pyw = os.path.join(os.path.dirname(py), "pythonw.exe")
        script = os.path.join(common.PROJECT_DIR, "Firzan.pyw")
        cmd = f'"{pyw if os.path.isfile(pyw) else py}" "{script}"'
    return f"{cmd} --background" if background else cmd


class Autostart:
    """The "start with Windows" entry: a value under the user's Run key (no admin rights needed)."""

    def __init__(self, command=None):
        self.command = command or launch_command()

    @staticmethod
    def available():
        return sys.platform == "win32"

    def current(self):
        if not self.available():
            return None
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as key:
                return winreg.QueryValueEx(key, RUN_VALUE)[0]
        except OSError:
            return None

    def set(self, on):
        """Add (or update) the entry, or remove it. Returns True when it ends up as asked."""
        if not self.available():
            return False
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as key:
                if on:
                    winreg.SetValueEx(key, RUN_VALUE, 0, winreg.REG_SZ, self.command)
                for value in (OLD_RUN_VALUE,) if on else (OLD_RUN_VALUE, RUN_VALUE):
                    try:
                        winreg.DeleteValue(key, value)
                    except FileNotFoundError:
                        pass
            return True
        except OSError:
            return False


# ----------------------------------------------------------------- one copy at a time
class SingleInstance:
    """A named mutex: `first` is False when another copy of the app already runs for this user."""

    def __init__(self, name=MUTEX_NAME):
        self.handle = None
        self.first = True
        if sys.platform != "win32":
            return
        try:
            import ctypes
            kernel32 = ctypes.windll.kernel32
            self.handle = kernel32.CreateMutexW(None, False, name)
            self.first = kernel32.GetLastError() != 183  # ERROR_ALREADY_EXISTS
        except (OSError, AttributeError):
            self.first = True

    def release(self):
        if self.handle and sys.platform == "win32":
            import ctypes
            ctypes.windll.kernel32.CloseHandle(self.handle)
            self.handle = None


def write_instance(port, token, path=INSTANCE_PATH):
    """Tell a later launch where this copy runs (so it can bring this window up instead)."""
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"pid": os.getpid(), "port": port, "token": token}, f)
    except OSError:
        pass


def remove_instance(path=INSTANCE_PATH):
    try:
        with open(path, encoding="utf-8") as f:
            if json.load(f).get("pid") != os.getpid():
                return  # a newer copy's file
        os.remove(path)
    except (OSError, ValueError):
        pass


def show_running_instance(path=INSTANCE_PATH, timeout=3):
    """Ask the copy that is already running to show its window. True when it answered."""
    try:
        with open(path, encoding="utf-8") as f:
            info = json.load(f)
        port = int(info["port"])
        token = str(info["token"])
    except (OSError, ValueError, KeyError, TypeError):
        return False
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/app/show", data=b"{}", method="POST",
        headers={"X-SCID-Token": token, "Content-Type": "application/json"},
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # never through a proxy
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.status == 200
    except urllib.error.HTTPError as exc:
        exc.close()
        return False
    except OSError:
        return False
