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


def _attach_webview2_recovery(window, url):
    """Hook WebView2 ProcessFailed and window activation to recover from GPU/renderer drops."""
    if sys.platform != "win32":
        return
    attached = [False]

    def _on_loaded():
        if attached[0]:
            return
        try:
            form = getattr(window, "native", None)
            browser = getattr(form, "browser", None) if form is not None else None
            wv = getattr(browser, "webview", None) if browser is not None else None
            if form is None or wv is None:
                return
            from System import Action

            def _wire():
                if attached[0]:
                    return
                core = getattr(wv, "CoreWebView2", None)
                if core is None:
                    return
                attached[0] = True

                def _on_process_failed(_sender, args):
                    try:
                        kind = str(getattr(args, "ProcessFailedKind", ""))
                        if "BrowserProcessExited" in kind:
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

            wv.Invoke(Action(_wire))
        except Exception:
            pass

    window.events.loaded += _on_loaded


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
