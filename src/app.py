"""Desktop entry point for Firzan.

Starts the local Python server and opens the modern Web UI in a native Edge WebView2
window (via pywebview). Pass `--browser` to open in your default web browser instead, or
`--background` to start in the tray (when "Keep running in the background" is on).

One copy runs at a time: launching the app again brings the running copy's window up.
"""
import argparse
import ctypes
import os
import sys
import threading
import time
import webbrowser

import common
import desktop
import dialogs
import server
import updates

ICON_PATH = os.path.join(common.PROJECT_DIR, "assets", "firzan.ico")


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


def taskbar_id(launcher=None):
    """The name Windows knows the app by. The window is Python's, and a taskbar pin starts Firzan.exe:
    they share one icon only if both have the same name, and a pin's name is the path of what it starts."""
    path = os.path.realpath(launcher or os.path.join(common.PROJECT_DIR, "Firzan.exe"))
    # Windows takes at most 128 characters without spaces
    return path if os.path.isfile(path) and len(path) <= 128 and " " not in path else "Firzan.Desktop"


def _configure_windows_shell():
    """Tell Windows which app the window belongs to (see `taskbar_id`).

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
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(ctypes.c_wchar_p(taskbar_id()))
    except Exception:
        pass


RELAUNCH_ENV = "FIRZAN_RELAUNCH"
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


def _attach_webview2_recovery(window, url, quit_app, keeps_running=lambda: False):
    """Keep the window from staying blank when WebView2 fails.

    The embedded browser has a main ("browser") process and helpers (renderer, GPU). A helper that
    dies is reloaded in place. If the browser process itself dies, or never comes up, the control
    cannot be revived: the window would show only its background colour, so the app starts again
    (twice at most, then in the default browser). Software that injects a DLL into every graphics
    program, such as an FPS overlay, is the usual cause of a browser process dying at launch.

    `quit_app` ends this copy for the new one: closing the window may only hide it.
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
        common.log_event(f"Embedded browser failed ({reason}); attempt {attempts}; next: {plan[0] if plan else 'none'}",
                         common.DATA_DIR)
        if plan is None:
            return
        import subprocess
        cmd, nxt = plan
        env = dict(os.environ)
        env[RELAUNCH_ENV] = str(nxt)
        desktop.remove_instance()   # or the new copy would find this one, show it and exit
        try:
            subprocess.Popen(cmd, env=env, close_fds=True)
        except OSError:
            return
        try:
            quit_app()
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
        if not keeps_running():  # closing to the tray is no reason to stop recovering
            closing.set()

    window.events.shown += _on_shown
    window.events.loaded += _on_loaded
    window.events.closing += _on_closing


class TrayIcon:
    """The tray icon of a copy that keeps running after its window closes (Windows Forms NotifyIcon,
    made on the window's UI thread): click to open the window; the menu also copies the address
    for your other devices and quits."""

    def __init__(self, on_open, on_quit, remote_url):
        self.on_open = on_open
        self.on_quit = on_quit
        self.remote_url = remote_url  # () -> the Tailscale address, or ""
        self._form = None
        self._icon = None
        self._visible = False
        self._told = False

    def attach(self, window):
        """Make the icon once the window's form exists (call from a background thread)."""
        for _ in range(200):
            form = getattr(window, "native", None)
            if form is not None:
                break
            time.sleep(0.1)
        else:
            return
        self._form = form
        self._on_ui(self._create)

    def _on_ui(self, fn, wait=True):
        form = self._form
        if form is None:
            return
        try:
            from System import Action
            if not form.InvokeRequired:
                fn()
            elif wait:
                form.Invoke(Action(fn))
            else:
                form.BeginInvoke(Action(fn))
        except Exception:
            pass

    def _create(self):
        import clr
        clr.AddReference("System.Windows.Forms")
        clr.AddReference("System.Drawing")
        from System.Drawing import Icon, SystemIcons
        from System.Windows.Forms import (
            Clipboard,
            ContextMenuStrip,
            MouseButtons,
            NotifyIcon,
            SystemInformation,
            ToolStripMenuItem,
            ToolStripSeparator,
        )

        def later(fn):
            return lambda *_: threading.Thread(target=fn, daemon=True).start()

        icon = NotifyIcon()
        icon.Icon = (Icon(ICON_PATH, SystemInformation.SmallIconSize) if os.path.isfile(ICON_PATH)
                     else SystemIcons.Application)
        icon.Text = "Firzan"
        menu = ContextMenuStrip()
        open_item = ToolStripMenuItem("Open Firzan")
        open_item.Click += later(self.on_open)
        copy_item = ToolStripMenuItem("Copy the address for your other devices")

        def _copy(*_):
            url = self.remote_url()
            if url:
                Clipboard.SetText(url)

        def _opening(*_):
            url = self.remote_url()
            copy_item.Enabled = bool(url)
            copy_item.ToolTipText = url or "Turn on Use from your other devices in Settings"

        copy_item.Click += _copy
        quit_item = ToolStripMenuItem("Quit Firzan")
        quit_item.Click += later(self.on_quit)
        for item in (open_item, copy_item, ToolStripSeparator(), quit_item):
            menu.Items.Add(item)
        menu.Opening += _opening
        icon.ContextMenuStrip = menu

        def _click(_sender, args):
            if args.Button == MouseButtons.Left:
                later(self.on_open)()

        icon.MouseClick += _click
        icon.Visible = self._visible
        self._icon = icon

    def set_visible(self, on):
        self._visible = bool(on)

        def _apply():
            if self._icon is not None:
                self._icon.Visible = self._visible

        self._on_ui(_apply, wait=False)

    def tell_once(self):
        """The first time the window closes to the tray: say where the app went."""
        if self._told:
            return
        self._told = True

        def _tip():
            if self._icon is not None:
                from System.Windows.Forms import ToolTipIcon
                self._icon.ShowBalloonTip(
                    5000, "Firzan is still running",
                    "Click the tray icon to open it again, or right-click it to quit.", ToolTipIcon.Info,
                )

        self._on_ui(_tip, wait=False)

    def dispose(self):
        def _gone():
            if self._icon is not None:
                self._icon.Visible = False
                self._icon.Dispose()
                self._icon = None

        self._on_ui(_gone)


def _bring_up(window):
    """Show the (possibly hidden or minimized) window and put it in front."""
    form = getattr(window, "native", None)
    if form is None:
        window.show()
        return
    try:
        from System import Action
        from System.Windows.Forms import FormWindowState

        def _up():
            form.Show()
            if form.WindowState == FormWindowState.Minimized:
                form.WindowState = FormWindowState.Normal
            form.Activate()

        form.Invoke(Action(_up))
    except Exception:
        window.show()


def _claim_single_instance():
    """This copy's claim to run, or None after handing over to the copy that already runs (which
    then shows its window). A copy that is just closing hands over within a few seconds."""
    for _ in range(40):
        inst = desktop.SingleInstance()
        if inst.first:
            return inst
        inst.release()
        if desktop.show_running_instance():
            return None
        time.sleep(0.5)
    if sys.platform == "win32":
        ctypes.windll.user32.MessageBoxW(
            None, "Firzan is already running but doesn't answer. Quit it from its tray icon "
            "(or Task Manager) and try again.", "Firzan", 0x30,
        )
    return None


class _WebviewDialogProvider:
    """Uses pywebview's native OS file/folder pickers when running inside the desktop window."""

    def __init__(self):
        self.window = None

    def pick_folder(self, initial=None):
        if self.window is None:
            return dialogs.pick_folder(initial)
        import webview
        directory = initial if initial and os.path.isdir(initial) else ""
        res = self.window.create_file_dialog(webview.FileDialog.FOLDER, directory=directory)
        return os.path.normpath(res[0]) if res else None

    def pick_games_file(self, initial=None):
        if self.window is None:
            return dialogs.pick_games_file(initial)
        return self._pick_file(initial, "PGN files and SCID 5 databases (*.pgn;*.si5)")

    def _pick_file(self, initial, kind):
        import webview
        directory = initial if initial and os.path.isdir(initial) else ""
        res = self.window.create_file_dialog(
            webview.FileDialog.OPEN,
            directory=directory,
            file_types=(kind, "All files (*.*)"),
        )
        return os.path.normpath(res[0]) if res else None


def main(argv=None):
    _configure_windows_shell()
    parser = argparse.ArgumentParser(description="Firzan — Spaced-repetition chess trainer")
    parser.add_argument("--browser", action="store_true", help="Open in default web browser instead of native window")
    parser.add_argument("--port", type=int, default=0, help="Local port (default: ephemeral)")
    parser.add_argument("--background", action="store_true",
                        help="Start in the tray, without a window (when Keep running in the background is on)")
    args = parser.parse_args(argv)

    instance = _claim_single_instance()
    if instance is None:
        return
    try:
        _run(args)
    finally:
        desktop.remove_instance()
        instance.release()


def _run(args):
    dialog_provider = _WebviewDialogProvider()
    state = server.AppState(dialog_provider=dialog_provider, autostart=desktop.Autostart())
    srv = server.DrillsServer(app_state=state, port=args.port)
    url = srv.start()
    state.start_loading()
    state.apply_desktop_settings()  # brings the "start with Windows" entry in line with the settings
    desktop.write_instance(srv.port, srv.api_token)
    state.updates = updates.UpdateCheck(on_news=state.bump_revision)
    state.updates.start()

    use_webview = not args.browser
    if use_webview:
        try:
            import webview
        except ImportError:
            use_webview = False

    if use_webview:
        bg = "#0e0f11"

        win_w, win_h = _default_window_size()
        in_tray = bool(state.cfg.get("run_in_background"))
        window = webview.create_window(
            "Firzan",
            url,
            width=win_w,
            height=win_h,
            min_size=(820, 600),
            background_color=bg,
            hidden=args.background and in_tray,
        )
        dialog_provider.window = window
        quitting = threading.Event()

        def keeps_running():
            """Closing the window only hides it (the app stays in the tray)."""
            return bool(state.cfg.get("run_in_background")) and not quitting.is_set()

        def quit_app():
            quitting.set()
            tray.dispose()
            window.destroy()

        def remote_url():
            r = state.remote.status() if state.remote is not None else {}
            return r.get("url", "") if r.get("state") == "on" else ""

        tray = TrayIcon(on_open=lambda: _bring_up(window), on_quit=quit_app, remote_url=remote_url)
        tray.set_visible(in_tray)
        state.tray_available = True
        state.on_desktop_change = lambda: tray.set_visible(state.cfg.get("run_in_background"))

        def show_window():
            threading.Thread(target=_bring_up, args=(window,), daemon=True).start()

        state.on_show_window = show_window

        def _on_closing():
            if keeps_running():
                threading.Thread(target=window.hide, daemon=True).start()
                tray.tell_once()
                return False  # stay running in the tray
            quitting.set()
            tray.dispose()
            return None

        window.events.closing += _on_closing
        _attach_webview2_recovery(window, url, quit_app, keeps_running)
        icon_arg = ICON_PATH if os.path.isfile(ICON_PATH) else None
        cache_dir = os.path.join(common.DATA_DIR, "webview_cache")
        os.makedirs(cache_dir, exist_ok=True)
        try:
            webview.start(
                tray.attach,
                (window,),
                gui="edgechromium" if sys.platform == "win32" else None,
                icon=icon_arg,
                private_mode=False,
                storage_path=cache_dir,
            )
        finally:
            srv.stop()
            state.sharing.close()
    else:
        state.on_show_window = lambda: webbrowser.open(url)
        print(f"Firzan running at {url} (Ctrl+C to quit)")
        webbrowser.open(url)
        try:
            while True:
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
        finally:
            srv.stop()
            state.sharing.close()


if __name__ == "__main__":
    main()
