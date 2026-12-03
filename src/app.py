"""Desktop entry point for SCID Drills.

Starts the local Python server and opens the modern Web UI in a native Edge WebView2
window (via pywebview). Pass `--browser` to open in your default web browser instead.
"""
import argparse
import os
import sys
import time
import webbrowser

import common
import server

ICON_PATH = os.path.join(common.PROJECT_DIR, "assets", "scid-drills.ico")


def _configure_windows_shell():
    """Set explicit AppUserModelID (for taskbar icon grouping/pinning) and Per-Monitor DPI v2."""
    if sys.platform != "win32":
        return
    try:
        import ctypes
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("SCIDDrills.Desktop")
    except Exception:
        pass
    try:
        import ctypes
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    except Exception:
        try:
            import ctypes
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
        except Exception:
            pass


class _WebviewDialogProvider:
    """Uses pywebview's native OS file/folder pickers when running inside the desktop window."""

    def __init__(self):
        self.window = None

    def pick_folder(self, initial=None):
        if self.window is None:
            return server._tk_pick_folder(initial)
        import webview
        directory = initial if initial and os.path.isdir(initial) else ""
        res = self.window.create_file_dialog(webview.FileDialog.FOLDER, directory=directory)
        return os.path.normpath(res[0]) if res else None

    def pick_si5_file(self, initial=None):
        if self.window is None:
            return server._tk_pick_si5_file(initial)
        import webview
        directory = initial if initial and os.path.isdir(initial) else ""
        res = self.window.create_file_dialog(
            webview.FileDialog.OPEN,
            directory=directory,
            file_types=("SCID 5 Database (*.si5)", "All files (*.*)"),
        )
        return os.path.normpath(res[0]) if res else None


def main(argv=None):
    _configure_windows_shell()
    parser = argparse.ArgumentParser(description="SCID Drills — Spaced-repetition SCID chess exercise trainer")
    parser.add_argument("--browser", action="store_true", help="Open in default web browser instead of native window")
    parser.add_argument("--port", type=int, default=0, help="Local port (default: ephemeral)")
    args = parser.parse_args(argv)

    dialog_provider = _WebviewDialogProvider()
    state = server.AppState(dialog_provider=dialog_provider)
    srv = server.DrillsServer(app_state=state, port=args.port)
    url = srv.start()

    use_webview = not args.browser
    if use_webview:
        try:
            import webview
        except ImportError:
            use_webview = False

    if use_webview:
        bg = "#141821"
        if state.cfg.get("theme") == "solarized":
            bg = "#00252f"
        elif state.cfg.get("theme") == "light":
            bg = "#f7f5f0"

        window = webview.create_window(
            "SCID Drills",
            url,
            width=1360,
            height=890,
            min_size=(760, 560),
            background_color=bg,
        )
        dialog_provider.window = window
        icon_arg = ICON_PATH if os.path.isfile(ICON_PATH) else None
        try:
            webview.start(gui="edgechromium" if sys.platform == "win32" else None, icon=icon_arg)
        finally:
            srv.stop()
    else:
        print(f"SCID Drills running at {url} (Ctrl+C to quit)")
        webbrowser.open(url)
        try:
            while True:
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
        finally:
            srv.stop()


if __name__ == "__main__":
    main()
