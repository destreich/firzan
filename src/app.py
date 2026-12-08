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


def _default_window_size():
    """Choose a comfortable logical window size scaled to the user's display work area."""
    default_w, default_h = 1560, 1000
    if sys.platform != "win32":
        return default_w, default_h
    try:
        import ctypes
        from ctypes import wintypes

        rect = wintypes.RECT()
        # SPI_GETWORKAREA = 0x0030 (returns logical work area excluding taskbar before DPI switch)
        if ctypes.windll.user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(rect), 0):
            work_w = rect.right - rect.left
            work_h = rect.bottom - rect.top
            if work_w >= 800 and work_h >= 600:
                w = min(1600, max(1080, int(work_w * 0.86)))
                h = min(1020, max(700, int(work_h * 0.88)))
                return w, h
    except Exception:
        pass
    return default_w, default_h


def _configure_windows_shell():
    """Set explicit AppUserModelID for taskbar icon grouping/pinning.

    Note: Do NOT force SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2) here.
    pywebview's WinForms host already calls SetProcessDPIAware() itself; overriding
    it to Per-Monitor v2 before WinForms initializes causes Edge WebView2's
    DirectComposition surface to intermittently lose its swapchain and turn solid
    black on maximize, alt-tab, or display wake.
    """
    if sys.platform != "win32":
        return
    try:
        import ctypes
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("SCIDDrills.Desktop")
    except Exception:
        pass


RELAUNCH_ENV = "SCID_DRILLS_RELAUNCH"
MAX_RELAUNCHES = 2          # Then the app opens in the default browser instead
FIRST_PAGE_TIMEOUT_S = 20   # A local page loads in well under a second; nothing by now means no browser


def relaunch_command(argv, attempts):
    """What to run after the embedded browser died: the app again, or (once the retries are used up)
    the app in the default browser. Returns (command, attempts for the new process), or None when
    this process already is that last fallback."""
    args = [a for a in argv[1:] if a != "--browser"]
    if attempts < MAX_RELAUNCHES:
        return [sys.executable, argv[0], *args], attempts + 1
    if "--browser" in argv[1:]:
        return None
    return [sys.executable, argv[0], *args, "--browser"], attempts + 1


def _attach_webview2_recovery(window, url):
    """Keep the window from staying blank when WebView2 fails.

    The embedded browser has a main ("browser") process and helpers (renderer, GPU). A helper that
    dies is reloaded in place. If the browser process itself dies, or never comes up, the control
    cannot be revived: the window would show only its background colour, so the app starts again
    (twice at most, then in the default browser). Software that injects a DLL into every graphics
    program, such as an FPS overlay, is the usual cause of a browser process dying at launch.
    """
    if sys.platform != "win32":
        return
    import threading

    attached = [False]
    closing = threading.Event()
    loaded = threading.Event()
    relaunched = threading.Event()

    def _relaunch(reason):
        if closing.is_set() or relaunched.is_set():
            return
        relaunched.set()
        try:
            attempts = int(os.environ.get(RELAUNCH_ENV, "0") or 0)
        except ValueError:
            attempts = 0
        plan = relaunch_command([os.path.abspath(sys.argv[0]), *sys.argv[1:]], attempts)
        common.log_event(f"Embedded browser failed ({reason}); attempt {attempts}; next: {plan[0] if plan else 'none'}")
        if plan is None:
            return
        import subprocess
        cmd, nxt = plan
        env = dict(os.environ)
        env[RELAUNCH_ENV] = str(nxt)
        try:
            subprocess.Popen(cmd, env=env, close_fds=True)
        except OSError:
            return
        try:
            window.destroy()
        except Exception:
            os._exit(0)

    def _wire_core(form, wv, core):
        if attached[0]:
            return
        attached[0] = True

        def _on_process_failed(_sender, args):
            try:
                kind = str(getattr(args, "ProcessFailedKind", ""))
                if "BrowserProcessExited" in kind:
                    threading.Thread(target=_relaunch, args=("browser process exited",), daemon=True).start()
                    return
                wv.Reload()
            except Exception:
                try:
                    core.Navigate(url)
                except Exception:
                    pass

        def _on_activated(_sender, _args):
            try:
                wv.Invalidate()
            except Exception:
                pass

        core.ProcessFailed += _on_process_failed
        form.Activated += _on_activated

    def _attach():
        if attached[0]:
            return
        try:
            form = getattr(window, "native", None)
            browser = getattr(form, "browser", None) if form is not None else None
            wv = getattr(browser, "webview", None) if browser is not None else None
            if form is None or wv is None:
                return
            from System import Action

            def _on_init_completed(_sender, args):
                if not getattr(args, "IsSuccess", True):
                    threading.Thread(target=_relaunch, args=("could not start",), daemon=True).start()
                    return
                core = getattr(wv, "CoreWebView2", None)
                if core is not None:
                    _wire_core(form, wv, core)

            def _wire():
                core = getattr(wv, "CoreWebView2", None)
                if core is not None:
                    _wire_core(form, wv, core)
                else:
                    wv.CoreWebView2InitializationCompleted += _on_init_completed

            wv.Invoke(Action(_wire))
        except Exception:
            pass

    def _on_shown():
        _attach()

        def _watchdog():
            if not loaded.wait(FIRST_PAGE_TIMEOUT_S):
                _relaunch("no page after launch")

        threading.Thread(target=_watchdog, daemon=True).start()

    def _on_loaded():
        loaded.set()
        _attach()

    def _on_closing():
        closing.set()

    window.events.shown += _on_shown
    window.events.loaded += _on_loaded
    window.events.closing += _on_closing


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
        bg = "#111112"
        if state.cfg.get("theme") == "solarized":
            bg = "#00252f"
        elif state.cfg.get("theme") == "light":
            bg = "#f5f5f4"

        win_w, win_h = _default_window_size()
        window = webview.create_window(
            "SCID Drills",
            url,
            width=win_w,
            height=win_h,
            min_size=(820, 600),
            background_color=bg,
        )
        dialog_provider.window = window
        _attach_webview2_recovery(window, url)
        icon_arg = ICON_PATH if os.path.isfile(ICON_PATH) else None
        cache_dir = os.path.join(common.DATA_DIR, "webview_cache")
        os.makedirs(cache_dir, exist_ok=True)
        try:
            webview.start(
                gui="edgechromium" if sys.platform == "win32" else None,
                icon=icon_arg,
                private_mode=False,
                storage_path=cache_dir,
            )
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
