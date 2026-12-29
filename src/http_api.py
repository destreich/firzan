"""HTTP/1.1 JSON API handler and local/remote server lifecycle for Firzan."""
import json
import mimetypes
import os
import secrets
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

import bookedit
import common
import engine as engine_mod
import explore as explore_mod
import lichess as lichess_mod
import remote as remote_mod

WEB_DIR = os.path.join(common.SRC_DIR, "web")
_DEFAULT_MAX_BODY_BYTES = 16 << 20
MAX_BODY_BYTES = _DEFAULT_MAX_BODY_BYTES  # A book added from a PGN file is the only big one

# Ensure modern font MIME types are always registered on Windows
mimetypes.add_type("font/woff2", ".woff2")

LOCAL_ONLY_ROUTES = {
    "/api/dialog/folder", "/api/dialog/file", "/api/open-cache", "/api/app/show",
    "/api/refdb/import", "/api/refdb/remove", "/api/refdb/rename", "/api/sharing/folder",
}

# Requests that change what other open windows show: each one bumps AppState.revision
CHANGING_ROUTES = {
    "/api/record", "/api/record/undo", "/api/record/easy", "/api/exercise/action",
    "/api/opening/record", "/api/opening/record/undo", "/api/opening/record/easy", "/api/opening/action",
    "/api/game/record", "/api/game/action", "/api/databases", "/api/settings",
    "/api/library", "/api/games/edit", "/api/book/edit", "/api/lichess/add",
    "/api/sharing/folder", "/api/sharing/choose",
}


def make_handler(app_state, api_token, allowed_hosts=None, remote=False, client_ok=None,
                 *, get_pieces_svg_map=None, step_board_move=None, max_body_bytes=None):
    """Build the request handler.

    remote: the handler serves your other devices (over Tailscale): links open in their browser,
    and what acts on this PC's desktop (file pickers, opening folders, bringing the window up)
    or decides whether this PC stays reachable is refused. client_ok(ip) says whether a visitor
    may use it at all (one of your own devices).

    allowed_hosts: optional set of accepted `Host` header values (e.g. {"127.0.0.1:5123"}).
    Rejecting every other Host blocks DNS-rebinding pages from reading the index page (and its
    embedded API token) through an attacker-controlled hostname that resolves to 127.0.0.1.
    The set may be filled in after the server binds its ephemeral port.

    get_pieces_svg_map, step_board_move: optional callables for testing `http_api` in isolation.
    max_body_bytes: optional int limit (or zero-arg callable returning an int). Defaults to
    `MAX_BODY_BYTES` (also honoring monkeypatches on `server.MAX_BODY_BYTES`).
    """
    def _default_pieces():
        import server as server_mod
        return server_mod.get_pieces_svg_map()

    def _default_step(fen, uci):
        import server as server_mod
        return server_mod.step_board_move(fen, uci)

    def _default_body_limit():
        if MAX_BODY_BYTES != _DEFAULT_MAX_BODY_BYTES:
            return MAX_BODY_BYTES
        server_mod = sys.modules.get("server")
        if server_mod is not None:
            return getattr(server_mod, "MAX_BODY_BYTES", MAX_BODY_BYTES)
        return MAX_BODY_BYTES

    pieces_fn = get_pieces_svg_map if get_pieces_svg_map is not None else _default_pieces
    step_fn = step_board_move if step_board_move is not None else _default_step
    if max_body_bytes is None:
        body_limit_fn = _default_body_limit
    elif callable(max_body_bytes):
        body_limit_fn = max_body_bytes
    else:
        body_limit_fn = lambda limit=int(max_body_bytes): limit  # noqa: E731

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = 15

        def log_message(self, fmt, *args):
            # Quiet local desktop server
            pass

        def _host_ok(self):
            if client_ok is not None and not client_ok(self.client_address[0]):
                self._send_json({"error": "This device isn't signed in to Tailscale as the owner of this PC"},
                                HTTPStatus.FORBIDDEN)
                return False
            if allowed_hosts is None:
                return True
            host = (self.headers.get("Host") or "").strip().lower()
            if host in allowed_hosts:
                return True
            self._send_json({"error": "Forbidden host"}, HTTPStatus.FORBIDDEN)
            return False

        def _send_bytes(self, body, content_type, status=HTTPStatus.OK):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def _send_json(self, obj, status=HTTPStatus.OK):
            if (getattr(self, "_post_changing", False) and not getattr(self, "_post_bumped", False)
                    and status == HTTPStatus.OK):
                new_rev = app_state.bump_revision()
                self._post_bumped = True
                if isinstance(obj, dict) and obj.get("revision") == new_rev - 1:
                    obj = {**obj, "revision": new_rev}
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self._send_bytes(raw, "application/json; charset=utf-8", status=status)

        def _send_explorer(self, path, q):
            """The Explorer page's questions; "search" looks through every game for a rare position."""
            explorer, db = app_state.explorer, q.get("db")
            try:
                moves = explore_mod.move_list(q.get("moves"))
                start = str(q.get("start") or "")
                if path.endswith("tree"):
                    out = app_state.explorer_tree(db, moves, int(q.get("band", 0)), int(q.get("era", 0)), start)
                elif path.endswith("game-detail"):
                    out = app_state.explorer_game_detail(db, int(q.get("id", -1)))
                elif path.endswith("game"):
                    out = explorer.game(db, int(q.get("id", -1)), moves, start)
                else:
                    games = str(q.get("games", "1")) != "0"
                    out = app_state.explorer_position(
                        db, moves, search=path.endswith("search"), start=start, games=games)
            except explore_mod.Superseded:
                out = {"superseded": True}
            except (ValueError, IndexError) as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                return
            self._send_json(out)

        def _read_body(self):
            """Read the request body up front so a rejection never resets a half-sent request."""
            if self.headers.get("Transfer-Encoding"):
                self.close_connection = True
                return b""
            try:
                length = int(self.headers.get("Content-Length", "0") or 0)
            except ValueError:
                self.close_connection = True
                return b""
            if length <= 0:
                return b""
            limit = body_limit_fn()
            if length > limit:
                self.close_connection = True   # unread tail stays on the socket: don't reuse it
                return self.rfile.read(limit)
            return self.rfile.read(length)

        @staticmethod
        def _parse_json(raw):
            if not raw:
                return {}
            return json.loads(raw.decode("utf-8"))

        def _check_token(self):
            return secrets.compare_digest(self.headers.get("X-SCID-Token") or "", api_token)

        def do_GET(self):
            if not self._host_ok():
                return
            try:
                parsed = urlparse(self.path)
                path = parsed.path

                if path in ("/", "/index.html"):
                    index_path = os.path.join(WEB_DIR, "index.html")
                    with open(index_path, encoding="utf-8") as f:
                        html = (f.read().replace("__SCID_API_TOKEN__", api_token)
                                .replace("__SCID_REMOTE__", "1" if remote else "0"))
                    self._send_bytes(html.encode("utf-8"), "text/html; charset=utf-8")
                    return

                if path.startswith("/static/"):
                    rel = path[len("/static/"):]
                    safe = os.path.normpath(os.path.join(WEB_DIR, rel))
                    if not safe.startswith(os.path.normpath(WEB_DIR) + os.sep) or not os.path.isfile(safe):
                        self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
                        return
                    ctype, _ = mimetypes.guess_type(safe)
                    with open(safe, "rb") as f:
                        self._send_bytes(f.read(), ctype or "application/octet-stream")
                    return

                if path == "/api/pieces.json":
                    self._send_json(pieces_fn())
                    return

                if path == "/api/state":
                    self._send_json(app_state.get_state_payload())
                    return

                if path == "/api/revision":
                    self._send_json({
                        "revision": app_state.revision,
                        "study_day": app_state.progress.day(time.time()),
                        "loading": app_state.loading or app_state._starting,
                    })
                    return

                if path == "/api/desktop/status":
                    self._send_json(app_state.desktop_status())
                    return

                if path == "/api/lichess/status":
                    self._send_json(app_state.lichess_status())
                    return
                if path in ("/api/library/versions", "/api/library/file"):
                    query = {k: v[0] for k, v in parse_qs(parsed.query).items()}
                    self._send_json(app_state.book_payload(path, query.get("kind"), query.get("name")))
                    return
                if path == "/api/book":
                    query = {k: v[0] for k, v in parse_qs(parsed.query).items()}
                    try:
                        res = bookedit.view(app_state, query.get("kind"), query.get("name"),
                                            int(query.get("index") or 1))
                    except (ValueError, OSError) as exc:
                        res = {"error": str(exc)}
                    self._send_json(res)
                    return
                if path == "/api/refdb":
                    self._send_json(app_state.refdb_payload())
                    return

                if path in ("/api/explore", "/api/explore/tree", "/api/explore/game", "/api/explore/game-detail"):
                    self._send_explorer(path, {k: v[0] for k, v in parse_qs(parsed.query).items()})
                    return

                if path == "/api/stats":
                    qs = parse_qs(parsed.query)
                    scope = (qs.get("scope") or ["all"])[0]
                    self._send_json(app_state.get_stats_payload(scope=scope))
                    return

                if path.startswith("/api/exercise/"):
                    ex_id = unquote(path[len("/api/exercise/"):])
                    detail = app_state.get_exercise_detail(ex_id)
                    if detail is None:
                        self._send_json({"error": "Exercise not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(detail)
                    return

                if path.startswith("/api/games/view/"):
                    res = app_state.game_view(unquote(path[len("/api/games/view/"):]))
                    if res is None:
                        self._send_json({"error": "That game isn't in the library any more"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path.startswith("/api/game/"):
                    game_id = unquote(path[len("/api/game/"):])
                    detail = app_state.get_game_detail(game_id)
                    if detail is None:
                        self._send_json({"error": "Game not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(detail)
                    return

                if path.startswith("/api/opening/"):
                    line_id = unquote(path[len("/api/opening/"):])
                    detail = app_state.get_opening_detail(line_id)
                    if detail is None:
                        self._send_json({"error": "Opening line not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(detail)
                    return

                self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)

        def do_POST(self):
            raw_body = self._read_body()
            if not self._host_ok():
                return
            if not self._check_token():
                self._send_json({"error": "Forbidden"}, HTTPStatus.FORBIDDEN)
                return

            parsed = urlparse(self.path)
            path = parsed.path
            try:
                body = self._parse_json(raw_body)
            except ValueError:
                self._send_json({"error": "Invalid JSON"}, HTTPStatus.BAD_REQUEST)
                return

            if remote and path in LOCAL_ONLY_ROUTES:
                self._send_json({"error": "Only on the PC running Firzan"}, HTTPStatus.FORBIDDEN)
                return

            # How a window is laid out changes nothing in the others
            changing = path in CHANGING_ROUTES and not (
                isinstance(body, dict) and body and body.keys() <= {"games_page", "pane_sizes"})
            self._post_changing = changing
            self._post_bumped = False
            try:
                if path == "/api/record":
                    res = app_state.record_result(
                        body.get("exercise_id"),
                        request=body,
                        solved=bool(body.get("solved", False)),
                        hinted=bool(body.get("hinted", False)),
                    )
                    if res is None:
                        self._send_json({"error": "Exercise not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/record/undo":
                    res = app_state.undo_last_record(body.get("exercise_id"), request=body)
                    if res is None:
                        self._send_json({"error": "Nothing to undo for this exercise"}, HTTPStatus.CONFLICT)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/record/easy":
                    res = app_state.regrade_last_record_easy(
                        body.get("exercise_id"),
                        easy=bool(body.get("easy", True)), request=body,
                    )
                    if res is None:
                        self._send_json({"error": "Cannot update Easy rating for this exercise"}, HTTPStatus.CONFLICT)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/board/step":
                    try:
                        res = step_fn(body.get("fen"), body.get("uci"))
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    self._send_json(res)
                    return

                if path == "/api/open-url":
                    try:
                        res = app_state.open_external_url(body.get("url", ""), here=not remote)
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    self._send_json(res)
                    return

                if path == "/api/exercise/action":
                    res = app_state.exercise_action(body.get("exercise_id"), body.get("action"))
                    if res is None:
                        self._send_json({"error": "Exercise not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/opening/record":
                    res = app_state.record_opening_result(
                        body.get("line_id"),
                        request=body,
                        solved=bool(body.get("solved", False)),
                        hinted=bool(body.get("hinted", False)),
                    )
                    if res is None:
                        self._send_json({"error": "Opening line not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/opening/record/undo":
                    res = app_state.undo_last_opening_record(body.get("line_id"), request=body)
                    if res is None:
                        self._send_json({"error": "Nothing to undo for this opening line"}, HTTPStatus.CONFLICT)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/opening/record/easy":
                    res = app_state.regrade_last_opening_record_easy(
                        body.get("line_id"),
                        easy=bool(body.get("easy", True)), request=body,
                    )
                    if res is None:
                        self._send_json(
                            {"error": "Cannot update Easy rating for this opening line"},
                            HTTPStatus.CONFLICT,
                        )
                    else:
                        self._send_json(res)
                    return

                if path == "/api/opening/action":
                    res = app_state.opening_action(body.get("line_id"), body.get("action"))
                    if res is None:
                        self._send_json({"error": "Opening line not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/game/record":
                    res = app_state.record_game_attempt(
                        body.get("game_id"),
                        request=body,
                        side=body.get("side"),
                        start_ply=body.get("start_ply", 0),
                        results=body.get("results") or [],
                    )
                    if res is None:
                        self._send_json({"error": "Game not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/games/edit":
                    try:
                        res = app_state.edit_game(body.get("id"), body.get("base"), body.get("op") or {})
                    except (ValueError, OSError) as exc:
                        res = {"error": str(exc)}
                    self._send_json(res)
                    return

                if path == "/api/book/edit":
                    try:
                        res = bookedit.edit(app_state, body.get("kind"), body.get("name"), int(body.get("index") or 0),
                                            body.get("base"), body.get("op") or {})
                    except (ValueError, OSError) as exc:
                        res = {"error": str(exc)}
                    self._send_json(res)
                    return

                if path == "/api/game/analysis":
                    res = app_state.game_analysis(
                        body.get("game_id"), depth=engine_mod.clean_depth(body.get("depth")),
                        **{k: body.get(k) is True for k in ("lines", "start")})
                    if res is None:
                        self._send_json({"error": "Game not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path in ("/api/engine/live", "/api/engine/live/stop"):
                    client = str(body.get("client") or "")[:40]
                    if path.endswith("stop"):
                        self._send_json({"stopped": app_state.live.stop(client)})
                        return
                    try:
                        res = app_state.live_engine(client, body.get("fen"), start=body.get("start") is True)
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    self._send_json(res)
                    return

                if path == "/api/game/analysis/stop":
                    self._send_json({"stopped": app_state.stop_game_analysis(body.get("game_id"))})
                    return

                if path == "/api/game/grade":
                    try:
                        res = app_state.grade_guess(
                            body.get("fen"), body.get("move"), body.get("game_move"),
                            need_best=body.get("need_best", True) is not False,
                        )
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    self._send_json(res)
                    return

                if path == "/api/game/action":
                    try:
                        res = app_state.game_action(body.get("game_id"), body.get("action"))
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    if res is None:
                        self._send_json({"error": "Game not found"}, HTTPStatus.NOT_FOUND)
                    else:
                        self._send_json(res)
                    return

                if path == "/api/lichess/fetch":
                    started = app_state.start_lichess_fetch()
                    self._send_json({"started": started, "lichess": app_state.lichess_status()})
                    return

                if path == "/api/lichess/add":
                    try:
                        self._send_json(app_state.add_lichess_game(str(body.get("id") or "")))
                    except (ValueError, lichess_mod.LichessError) as exc:
                        self._send_json({"error": str(exc)})
                    return

                if path == "/api/lichess/blunders/scan":
                    started = app_state.start_blunder_scan()
                    self._send_json({"started": started, "lichess": app_state.lichess_status()})
                    return

                if path == "/api/lichess/blunders/stop":
                    app_state.stop_blunder_scan()
                    self._send_json({"lichess": app_state.lichess_status()})
                    return

                if path == "/api/explore/line":
                    try:
                        line, at, start = explore_mod.read_moves(
                            body.get("text"), explore_mod.move_list(body.get("moves")), int(body.get("at") or 0),
                            str(body.get("start") or ""))
                    except (ValueError, TypeError) as exc:
                        self._send_json({"error": str(exc)})   # a typo isn't a failed request
                        return
                    self._send_json({"line": [{"uci": u, "san": s}
                                              for u, s in zip(line, explore_mod.sans(line, start), strict=True)],
                                     "at": at, "start": start})
                    return

                if path == "/api/explore/search":
                    self._send_explorer(path, body)
                    return

                if path in ("/api/refdb/import", "/api/refdb/cancel", "/api/refdb/remove", "/api/refdb/rename"):
                    try:
                        if path.endswith("import"):
                            app_state.refdb.start(body.get("source"), body.get("replace"))
                        elif path.endswith("cancel"):
                            app_state.refdb.cancel()
                        elif path.endswith("rename"):
                            app_state.refdb.rename(body.get("id"), body.get("name"))
                        else:
                            app_state.refdb.remove(body.get("id"))
                    except ValueError as exc:
                        self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                        return
                    self._send_json(app_state.refdb_payload())
                    return

                if path == "/api/databases":
                    res = app_state.update_databases(body)
                    self._send_json(res)
                    return

                if path == "/api/library":
                    try:
                        self._send_json(app_state.library_action(body))
                    except ValueError as exc:
                        self._send_json({"error": str(exc)})
                    return

                if path == "/api/settings":
                    res = app_state.update_settings(body, remote=remote)
                    self._send_json(res)
                    return

                if path in ("/api/sharing/folder", "/api/sharing/choose"):
                    try:
                        if path == "/api/sharing/folder":
                            app_state.sharing.set_folder(body.get("folder"))
                        else:
                            app_state.sharing.choose(body.get("id"), body.get("keep"))
                        self._send_json(app_state.get_state_payload())
                    except ValueError as exc:
                        self._send_json({"error": str(exc)})
                    return

                if path == "/api/dialog/folder":
                    chosen = app_state.pick_folder(body.get("initial"))
                    self._send_json({"path": chosen})
                    return

                if path == "/api/dialog/file":
                    chosen = app_state.pick_games_file(body.get("initial"))
                    self._send_json({"path": chosen})
                    return

                if path == "/api/open-cache":
                    self._send_json(app_state.open_library(body.get("kind"), body.get("name")))
                    return

                if path == "/api/app/show":
                    # A second launch of the app: bring this window up instead
                    shown = bool(app_state.on_show_window) and app_state.on_show_window() is not False
                    self._send_json({"ok": shown})
                    return

                self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)
            finally:
                self._post_changing = False
                self._post_bumped = False

    return Handler


class _LocalHTTPServer(ThreadingHTTPServer):
    # The page requests its scripts, fonts and API data all at once. The default listen backlog of 5
    # can refuse some of those connections when the machine is busy, leaving the page half-loaded.
    request_queue_size = 64
    daemon_threads = True

    def serve_forever(self, poll_interval=0.05):
        return super().serve_forever(poll_interval=poll_interval)


class _RemoteHTTPServer(_LocalHTTPServer):
    # A fixed port: never share it with another program (SO_REUSEADDR would allow that on Windows)
    allow_reuse_address = False


class DrillsServer:
    """Starts the local HTTP server on a background thread (127.0.0.1:ephemeral)."""

    def __init__(self, app_state=None, host="127.0.0.1", port=0, remote_options=None):
        if app_state is None:
            import server as server_mod
            app_state = server_mod.AppState()
        self.app_state = app_state
        self.api_token = secrets.token_hex(16)
        self.allowed_hosts = set()
        handler = make_handler(self.app_state, self.api_token, allowed_hosts=self.allowed_hosts)
        self.httpd = _LocalHTTPServer((host, port), handler)
        self.host, self.port = self.httpd.server_address[:2]
        self.allowed_hosts.update({
            f"{self.host}:{self.port}",
            f"localhost:{self.port}",
            f"127.0.0.1:{self.port}",
        })
        self.url = f"http://{self.host}:{self.port}/"
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        # Your other devices (over Tailscale) get their own listener and key
        self.remote_token = secrets.token_hex(16)
        self.remote = remote_mod.RemoteAccess(self._make_remote_server, **(remote_options or {}))
        self.app_state.remote = self.remote

    def _make_remote_server(self, ip, port, allowed_hosts):
        handler = make_handler(self.app_state, self.remote_token, allowed_hosts=allowed_hosts, remote=True,
                               client_ok=self.remote.allows)
        return _RemoteHTTPServer((ip, port), handler)

    def start(self):
        self._thread.start()
        cfg = self.app_state.cfg
        self.remote.configure(cfg.get("remote_access"), cfg.get("remote_port"))
        return self.url

    def stop(self):
        self.remote.stop()
        self.httpd.shutdown()
        self.httpd.server_close()
        # No engine or background fetch left running behind the app
        self.app_state.grader.close()
        self.app_state.live.stop(wait=5.0)
        self.app_state.analyzer.stop(wait=5.0)
        self.app_state.blunder_scanner.stop(timeout=2)
        self.app_state.evals.close()
        self.app_state.lichess.stop(timeout=2)
        self.app_state.explorer.close()
        self.app_state.refdb.close()
