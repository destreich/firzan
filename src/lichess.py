"""Your Lichess games, measured against your repertoires.

Games come from Lichess's public export API (no token needed), fetched in the background with
Sync SCID and cached in data/lichess_games.json. Each later fetch asks only for games played since
the last one. Only the opening (the first MAX_PLIES plies) of each game is kept.

`analyze` then walks every game through the repertoire for the colour you had, to find how far it
stayed in book and who left it: which chapters and lines you actually reach, where you play
something other than your repertoire move, and where opponents play moves it doesn't cover.
"""
import http.client
import json
import math
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import chess

import common

API_URL = "https://lichess.org/api/games/user/{}"
GAME_URL = "https://lichess.org/game/export/{}?clocks=false&evals=false"
SPEEDS = ("bullet", "blitz", "rapid", "classical")
DEFAULT_SPEEDS = ("blitz", "rapid", "classical")
DEFAULT_BLUNDER_SPEEDS = ("rapid", "classical")
MONTH_CHOICES = (3, 6, 12, 24, 0)  # 0: every game
USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{1,29}$")
MAX_PLIES = 300
MAX_PV_PLIES = 6
CACHE_VERSION = 2
SAVE_EVERY = 250  # games: a long first fetch is kept even if the app closes part way
RETRY_WAIT_S = 60  # Lichess asks clients to wait a minute after a 429
REQUEST_TIMEOUT_S = 30
MONTH_MS = int(30.44 * 86400 * 1000)
LOOKAHEAD_PLIES = 8  # a move out of book that returns to it within this many plies is a transposition
TOP_ROWS = 40  # rows kept in each "left book" table
RECENT_MAX = 1000  # most recent games kept in the per-game breakdown
CARRY_DAYS = 30  # book moves in your games: this many days against as many before
_MATE_CP = 10_000
# "E1 Ruy Lopez - Main Line" -> "Ruy Lopez" (canonical definition in common.py)
FAMILY_RE = common.FAMILY_RE
family_of = common.family_of


def clean_username(name):
    name = str(name or "").strip()
    return name if USERNAME_RE.match(name) else ""


def clean_speeds(speeds):
    picked = [s for s in SPEEDS if s in (speeds or ())]
    return picked or list(DEFAULT_SPEEDS)


def clean_blunder_speeds(speeds):
    picked = [s for s in SPEEDS if s in (speeds or ())]
    return picked or list(DEFAULT_BLUNDER_SPEEDS)


def _eval_from_entry(entry):
    """Extract {'cp': int|None, 'mate': int|None} (from White's POV) from one Lichess analysis item."""
    if not isinstance(entry, dict):
        return {"cp": None, "mate": None}
    if "mate" in entry and entry["mate"] is not None:
        try:
            return {"cp": None, "mate": int(entry["mate"])}
        except (TypeError, ValueError):
            return {"cp": None, "mate": None}
    if "eval" in entry and entry["eval"] is not None:
        try:
            return {"cp": int(entry["eval"]), "mate": None}
        except (TypeError, ValueError):
            return {"cp": None, "mate": None}
    return {"cp": None, "mate": None}


def _mover_cp(ev, color):
    """Convert White-POV {'cp', 'mate'} dict to mover-POV centipawns (or None)."""
    sign = 1 if color == "w" else -1
    if ev.get("mate") is not None:
        m = ev["mate"]
        if m == 0:
            return 0
        return sign * (_MATE_CP if m > 0 else -_MATE_CP)
    if ev.get("cp") is not None:
        return sign * ev["cp"]
    return None


def _win_pct(cp):
    cp = max(-_MATE_CP, min(_MATE_CP, cp))
    return 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-common.WIN_PCT_K * cp)) - 1.0)


def _parse_variation_pv(board_before, best_uci, variation_san):
    """Parse Lichess's SAN variation string into up to MAX_PV_PLIES UCI moves starting with best_uci."""
    pv = []
    if variation_san:
        b = board_before.copy(stack=False)
        for token in str(variation_san).split()[:MAX_PV_PLIES]:
            try:
                mv = b.parse_san(token)
            except ValueError:
                break
            pv.append(mv.uci())
            b.push(mv)
    if not pv or (best_uci and pv[0] != best_uci):
        try:
            mv = chess.Move.from_uci(best_uci)
            if mv in board_before.legal_moves:
                return [best_uci]
        except (TypeError, ValueError):
            return []
        return []
    return pv


def _extract_api_blunders(ucis, analysis, color):
    """Extract your blunders from Lichess's per-ply `analysis` array."""
    if not isinstance(analysis, list) or not analysis:
        return []
    out = []
    board = chess.Board()
    limit = min(len(ucis), len(analysis))
    for i in range(limit):
        uci = ucis[i]
        is_yours = (i % 2 == 0) == (color == "w")
        entry = analysis[i] if isinstance(analysis[i], dict) else {}
        if is_yours:
            jname = str(((entry.get("judgment") or {}).get("name")) or "").lower()
            best_uci = str(entry.get("best") or "").strip()
            if jname in ("blunder","mistake","inaccuracy") and best_uci and best_uci != uci:
                pv = _parse_variation_pv(board, best_uci, entry.get("variation") or "")
                if pv:
                    eb = _eval_from_entry(analysis[i - 1]) if i > 0 else {"cp": 20, "mate": None}
                    ea = _eval_from_entry(entry)
                    cp_b = _mover_cp(eb, color)
                    cp_a = _mover_cp(ea, color)
                    drop = (
                        max(0.0, _win_pct(cp_b) - _win_pct(cp_a))
                        if (cp_b is not None and cp_a is not None) else 20.0
                    )
                    bl_item = {
                        "ply": i + 1,
                        "played": uci,
                        "best": pv[0],
                        "pv": pv,
                        "eb": eb,
                        "ea": ea,
                        "drop": round(drop, 1),
                    }
                    if jname=="blunder" or drop >= 5:
                        out.append(bl_item)
        try:
            board.push_uci(uci)
        except ValueError:
            break
    return out


def window_start_ms(months, now_ms):
    return 0 if not months else max(0, now_ms - int(months) * MONTH_MS)


# ----------------------------------------------------------------- one game from the API
def game_from_api(obj, username):
    """A cached game from one NDJSON record of the export, or None to skip it.

    {"id", "t": created (ms), "c": "w"/"b" (your colour), "s": speed, "r": rated,
     "res": "w"/"d"/"l" (your result), "m": up to MAX_PLIES moves as UCI, space-separated,
     "opp": opponent's name, "analyzed": bool, "blunders": [...]}
    """
    if not isinstance(obj, dict) or obj.get("variant", "standard") != "standard" or obj.get("initialFen"):
        return None
    if obj.get("status") in ("created", "started", "aborted", "noStart"):
        return None
    players = obj.get("players") or {}
    uid = username.lower()

    def pid(color):
        return str(((players.get(color) or {}).get("user") or {}).get("id") or "").lower()

    def pname(color):
        u = (players.get(color) or {}).get("user") or {}
        return str(u.get("name") or u.get("id") or "").strip()

    if pid("white") == uid:
        color = "w"
        opp = pname("black")
    elif pid("black") == uid:
        color = "b"
        opp = pname("white")
    else:
        return None
    winner = obj.get("winner")
    if winner not in ("white", "black"):
        res = "d"
    else:
        res = "w" if winner[0] == color else "l"
    board = chess.Board()
    ucis = []
    for san in str(obj.get("moves") or "").split()[:MAX_PLIES]:
        try:
            mv = board.parse_san(san)
        except ValueError:
            break
        ucis.append(mv.uci())
        board.push(mv)
    gid = str(obj.get("id") or "")
    if not gid or not ucis:
        return None
    analysis = obj.get("analysis")
    analyzed = isinstance(analysis, list) and len(analysis) > 0
    rec = {
        "id": gid,
        "t": int(obj.get("createdAt") or 0),
        "c": color,
        "s": str(obj.get("speed") or ""),
        "r": bool(obj.get("rated")),
        "res": res,
        "m": " ".join(ucis),
    }
    if opp:
        rec["opp"] = opp
    if analyzed:
        rec["analyzed"] = True
        bl = _extract_api_blunders(ucis, analysis, color)
        if bl:
            rec["blunders"] = bl
    return rec


# ----------------------------------------------------------------- the cache
class GameCache:
    """The fetched games and the span of time they cover, for one username and choice of games."""

    def __init__(self, path):
        self.path = path
        self.data = self._empty()
        self.load()

    @staticmethod
    def _empty(username="", speeds=(), rated=True):
        return {
            "version": CACHE_VERSION,
            "username": username,
            "speeds": list(speeds),
            "rated": rated,
            "fetched_from": None,   # ms: games from here ...
            "fetched_until": None,  # ms: ... to here are all in "games"
            "last_fetch": None,     # s: when a fetch last finished
            "games": [],
        }

    def load(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return
        if isinstance(data, dict) and data.get("version") == CACHE_VERSION and isinstance(data.get("games"), list):
            self.data = data

    def save(self):
        common.atomic_write_json(self.path, self.data, separators=(",", ":"))

    def matches(self, username, speeds, rated):
        d = self.data
        return (
            d.get("username", "").lower() == username.lower()
            and sorted(d.get("speeds") or ()) == sorted(speeds)
            and bool(d.get("rated")) == bool(rated)
        )

    def reset(self, username, speeds, rated):
        self.data = self._empty(username, speeds, rated)

    def add(self, games):
        by_id = {g["id"]: g for g in self.data["games"]}
        count = 0
        for g in games:
            old = by_id.get(g["id"])
            if old is None or (g.get("analyzed") and old != g):
                by_id[g["id"]] = g
                count += 1
        if count:
            self.data["games"] = sorted(by_id.values(), key=lambda g: (g["t"], g["id"]))
        return count


# ----------------------------------------------------------------- fetching
class LichessError(Exception):
    pass


def http_stream(username, params, timeout=REQUEST_TIMEOUT_S):
    """Yield the export's NDJSON records one by one."""
    url = API_URL.format(urllib.parse.quote(username)) + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"Accept": "application/x-ndjson", "User-Agent": "firzan"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 (fixed https URL)
        for raw in resp:
            line = raw.strip()
            if line:
                yield json.loads(line)


def fetch_pgn(game_id, timeout=REQUEST_TIMEOUT_S):
    """One game as Lichess exports it, with its details but without clock times and evaluations."""
    if not re.fullmatch(r"[A-Za-z0-9]{8}", str(game_id or "")):
        raise LichessError("That isn't a Lichess game")
    req = urllib.request.Request(GAME_URL.format(game_id),
                                 headers={"Accept": "application/x-chess-pgn", "User-Agent": "firzan"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 (fixed https URL)
            text = resp.read(1_000_000).decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        known = {404: "Lichess doesn't have that game any more",
                 429: "Lichess asks to wait a minute before the next game"}
        raise LichessError(known.get(exc.code, f"Lichess answered with error {exc.code}")) from exc
    except (OSError, http.client.HTTPException) as exc:
        raise LichessError("Lichess can't be reached right now") from exc
    # Exported one at a time, a game's link has "/game" in it; the rest of the time it hasn't
    text = text.replace(f"lichess.org/game/{game_id}", f"lichess.org/{game_id}")
    if f"lichess.org/{game_id}" not in text:
        raise LichessError("Lichess sent something else than that game")
    return text


class Fetcher:
    """Fetches games in a background thread; one fetch at a time. `status()` is safe to call any time."""

    def __init__(self, cache_path, stream=http_stream, sleep=time.sleep, on_done=None):
        self.cache = GameCache(cache_path)
        self._stream = stream
        self._sleep = sleep
        self.on_done = on_done  # called (from the fetch thread) after a fetch that changed the cache
        self._lock = threading.Lock()
        self._thread = None
        self._stop = threading.Event()
        self.version = 0  # bumped whenever the cached games change
        self._status = {"state": "idle", "error": "", "fetched": 0}

    # -- reading
    def status(self):
        with self._lock:
            out = dict(self._status)
            d = self.cache.data
            out["username"] = d.get("username", "")
            out["cached"] = len(d.get("games") or ())
            out["last_fetch"] = d.get("last_fetch")
            return out

    def games(self, username, speeds, rated):
        """The cached games for these settings (none when the cache holds another account's)."""
        with self._lock:
            if not username or not self.cache.matches(username, speeds, rated):
                return []
            return list(self.cache.data["games"])

    def shared(self):
        """What another computer needs to have the same games (`merge`)."""
        with self._lock:
            return dict(self.cache.data)

    def merge(self, other):
        """Add the games another computer fetched. Of a game that both have, the one with more of
        Lichess's analysis counts: it may have been analyzed after one of them fetched it."""
        games = other.get("games") if isinstance(other, dict) and other.get("version") == CACHE_VERSION else None
        if not games or not other.get("username"):
            return
        with self._lock:
            d = self.cache.data
            if not d.get("username"):
                self.cache.reset(other["username"], other.get("speeds") or (), bool(other.get("rated")))
                d = self.cache.data
            elif not self.cache.matches(other["username"], other.get("speeds") or (), other.get("rated")):
                return
            by_id = {}
            for g in (*d["games"], *games):
                by_id[g["id"]] = max(by_id.get(g["id"], g), g, key=lambda g: (
                    bool(g.get("analyzed")), len(g.get("blunders") or ()), json.dumps(g, sort_keys=True)))
            merged = sorted(by_id.values(), key=lambda g: (g["t"], g["id"]))
            mine, theirs = ((x.get("fetched_from"), x.get("fetched_until")) for x in (d, other))
            changed = merged != d["games"]
            if None in mine and None not in theirs:
                d["fetched_from"], d["fetched_until"] = theirs
                d["last_fetch"] = other.get("last_fetch")
                changed = True
            elif None not in theirs and max(mine[0], theirs[0]) <= min(mine[1], theirs[1]):   # no gap between them
                d["fetched_from"], d["fetched_until"] = min(mine[0], theirs[0]), max(mine[1], theirs[1])
            if changed:
                d["games"] = merged
                self.cache.save()
                self.version += 1

    def busy(self):
        return self._thread is not None and self._thread.is_alive()

    # -- fetching
    def start(self, username, speeds, rated, months, now_ms=None):
        """Fetch new games in the background. Returns False when one is already running or there is
        no username."""
        username = clean_username(username)
        if not username:
            return False
        with self._lock:
            if self.busy():
                return False
            self._stop.clear()
            self._status = {"state": "fetching", "error": "", "fetched": 0}
            self._thread = threading.Thread(
                target=self._run,
                args=(username, clean_speeds(speeds), bool(rated), int(months or 0), now_ms),
                name="lichess-fetch",
                daemon=True,
            )
            self._thread.start()
        return True

    def stop(self, timeout=5):
        self._stop.set()
        t = self._thread
        if t is not None:
            t.join(timeout)

    def run_now(self, username, speeds, rated, months, now_ms=None):
        """Fetch in this thread (tests)."""
        with self._lock:
            self._status = {"state": "fetching", "error": "", "fetched": 0}
        self._run(clean_username(username), clean_speeds(speeds), bool(rated), int(months or 0), now_ms)

    def _run(self, username, speeds, rated, months, now_ms):
        changed = False
        err_state = None
        try:
            changed = self._fetch(username, speeds, rated, months, now_ms)
            with self._lock:
                self.cache.data["last_fetch"] = time.time()
                self.cache.save()
        except LichessError as exc:
            err_state = str(exc)
        except (OSError, ValueError, http.client.HTTPException) as exc:   # the last: cut off halfway
            err_state = f"Could not fetch your Lichess games: {exc}"
        finally:
            if changed:
                with self._lock:
                    self.version += 1
                if self.on_done:
                    self.on_done()
            with self._lock:
                if err_state is not None:
                    self._status.update(state="error", error=err_state)
                else:
                    self._status["state"] = "idle"

    def _fetch(self, username, speeds, rated, months, now_ms):
        now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
        want_from = window_start_ms(months, now_ms)
        changed = False
        with self._lock:
            if not self.cache.matches(username, speeds, rated):
                self.cache.reset(username, speeds, rated)
                changed = True
            d = self.cache.data
            have_from, have_until = d.get("fetched_from"), d.get("fetched_until")

        if have_until is None:
            # First fetch: the whole period, oldest first, so a fetch cut short still covers a
            # continuous span (fetched_from .. fetched_until)
            with self._lock:
                self.cache.data["fetched_from"] = want_from
            changed |= self._fetch_span(username, speeds, rated, want_from, None, track_until=True)
            return changed
        # Newer games: omit perfType/rated on incremental fetches so Lichess reads its live store
        # instead of the secondary search index (which can lag 3-5 min behind newly finished games),
        # then filter speed/rated locally in _consume. From where the last fetch got to, even if that
        # is before the period: what is kept has no gaps in it.
        changed |= self._fetch_span(
            username, speeds, rated, have_until - 7 * 86400000, None,
            track_until=True, filter_remote=False,
        )
        # A longer period than before: the older games too
        if have_from is not None and want_from < have_from:
            changed |= self._fetch_span(username, speeds, rated, want_from, have_from - 1, track_until=False)
            with self._lock:
                if not self._stop.is_set():   # else it may have ended before all of them came
                    self.cache.data["fetched_from"] = want_from
        return changed

    def _fetch_span(self, username, speeds, rated, since, until, track_until, filter_remote=True):
        params = {
            "since": since, "moves": "true", "tags": "false", "clocks": "false", "evals": "true",
            "opening": "false", "sort": "dateAsc", "finished": "true",
        }
        if filter_remote:
            params["perfType"] = ",".join(speeds)
            if rated:
                params["rated"] = "true"
        if until is not None:
            params["until"] = until
        for attempt in range(2):
            try:
                return self._consume(
                    self._stream(username, params), username, track_until, speeds=speeds, rated=rated,
                )
            except urllib.error.HTTPError as exc:
                if exc.code == 404:
                    raise LichessError(f"There is no Lichess account called “{username}”.") from exc
                if exc.code == 429 and attempt == 0:
                    with self._lock:
                        self._status["error"] = "Lichess asked us to slow down: trying again in a minute"
                    for _ in range(RETRY_WAIT_S):
                        if self._stop.is_set():
                            return False
                        self._sleep(1)
                    with self._lock:
                        self._status["error"] = ""
                    continue
                if exc.code == 429:
                    raise LichessError("Lichess is limiting requests: try again in a few minutes.") from exc
                raise LichessError(f"Lichess answered {exc.code} {exc.reason}.") from exc
            except urllib.error.URLError as exc:
                raise LichessError(f"Could not reach Lichess: {exc.reason}") from exc
        return False

    def _consume(self, records, username, track_until, speeds=(), rated=False):
        batch = []
        changed = False
        cursor = 0
        speed_set = set(speeds) if speeds else None
        for obj in records:
            if self._stop.is_set():
                break
            g = game_from_api(obj, username)
            created = int(obj.get("createdAt") or 0) if isinstance(obj, dict) else 0
            status = obj.get("status") if isinstance(obj, dict) else None
            matches = (
                g is not None
                and (speed_set is None or g["s"] in speed_set)
                and (not rated or g["r"])
            )
            if matches:
                batch.append(g)
            if track_until and created and status not in ("created", "started"):
                cursor = max(cursor, created)
            if len(batch) >= SAVE_EVERY:
                changed |= self._commit(batch, cursor)
                batch = []
        if batch or cursor:
            changed |= self._commit(batch, cursor)
        return changed

    def _commit(self, batch, cursor):
        with self._lock:
            previous = self.cache.data.copy()
            try:
                added = self.cache.add(batch)
                if cursor:
                    self.cache.data["fetched_until"] = max(previous.get("fetched_until") or 0, cursor)
                self.cache.save()
            except Exception:
                self.cache.data = previous
                raise
            self._status["fetched"] += added
            if added:
                self.version += 1
        return added > 0


# ----------------------------------------------------------------- matching games to the repertoire
def position_key(fen):
    """A position without the move counters, so transpositions match (as games._position_key)."""
    return " ".join(fen.split()[:4])


def _common_prefix(seqs):
    if not seqs:
        return []
    prefix = seqs[0]
    for seq in seqs[1:]:
        n = 0
        while n < len(prefix) and n < len(seq) and prefix[n] == seq[n]:
            n += 1
        prefix = prefix[:n]
    return prefix


class Book:
    """One side's repertoire as positions: the moves prepared from each, the lines through it, the
    lines ending in it, and where each chapter starts."""

    def __init__(self, lines):
        self.moves = {}      # position -> {uci}
        self.through = {}    # position -> [line id] (book order)
        self.leaf_of = {}    # position -> [line id]
        self.fen = {}        # position -> a full FEN
        self.line_chapter = {}
        self.chapter_order = {}
        self.entries = {}    # position -> [(depth, chapter)]
        self.inside = {}     # position -> {chapter}: on one of its lines, at or past its entry
        self.fam_entries = {}  # position -> [(depth, family)]
        self.fam_inside = {}   # position -> {family}
        chapter_seqs = {}
        for ln in sorted(lines, key=lambda x: (x.db_name, x.order_index)):
            nodes = ln.mainline_nodes()
            seq = [position_key(ln.root.fen)]
            self.fen.setdefault(seq[0], ln.root.fen)
            for node in nodes:
                self.moves.setdefault(position_key(node.parent.fen), set()).add(node.uci)
                k = position_key(node.fen)
                self.fen.setdefault(k, node.fen)
                seq.append(k)
            for k in dict.fromkeys(seq):
                self.through.setdefault(k, []).append(ln.id)
            self.leaf_of.setdefault(seq[-1], []).append(ln.id)
            ch = (ln.db_name, ln.chapter)
            self.line_chapter[ln.id] = ch
            self.chapter_order.setdefault(ch, len(self.chapter_order))
            chapter_seqs.setdefault(ch, []).append(seq)

        trunk = len(_common_prefix([s for seqs in chapter_seqs.values() for s in seqs]))
        self._add_entries(self.entries, self.inside, chapter_seqs, trunk)
        fam_seqs = {}
        for ch, seqs in chapter_seqs.items():
            fam_seqs.setdefault(family_of(ch[1]), []).extend(seqs)
        self._add_entries(self.fam_entries, self.fam_inside, fam_seqs, trunk, from_parting=True)

    @staticmethod
    def _add_entries(entries, inside, group_seqs, trunk, from_parting=False):
        """Where a game enters a group (a chapter, or an opening's chapters): on each of its lines,
        the first position no other group's line reaches (where it branches off from the rest of
        the repertoire), but not before the moves every line of the side shares (with one group,
        those are all its lines share). A group whose lines branch off at once ("1...d6 or 1...g6")
        has several entries. `inside` gets the positions at and after them.

        With `from_parting` (openings), not before the group's own lines part either: an opening
        is often named after a move played after it branches off (in a repertoire whose only
        answer to 1...e5 is the Ruy Lopez, 1.e4 e5 2.Nf3 Nc6 3.Bc4 is no Ruy Lopez; only 3.Bb5,
        where its chapters part, makes it one)."""
        groups_at = {}
        for grp, seqs in group_seqs.items():
            for seq in seqs:
                for k in seq:
                    groups_at.setdefault(k, set()).add(grp)
        for grp, seqs in group_seqs.items():
            start = max(trunk - 1, 0)
            if from_parting:
                start = max(start, len(_common_prefix(seqs)) - 1)
            found = set()
            for seq in seqs:
                depth = next((d for d in range(start, len(seq)) if groups_at[seq[d]] == {grp}), None)
                if depth is not None:
                    found.add((depth, seq[depth]))
                    for k in seq[depth:]:
                        inside.setdefault(k, set()).add(grp)
            for depth, k in found:
                entries.setdefault(k, []).append((depth, grp))

    def __bool__(self):
        return bool(self.through)


def walk_game(moves, book, user_white):
    """Follow a game (UCI moves) through `book` while it stays in it.

    Returns None when the game never starts in book, else {"ply": where it left book (or ended),
    "key": that position, "board": the board there, "outcome": "you" (you played a move off book),
    "opp" (your opponent did), "end" (a prepared line ended there) or "short" (the game ended in
    book), "move": the move played there (for you/opp), "visited": positions passed in book,
    "plies": the ply of each, "your_moves": your book moves, "transposed": whether it left book and came back}.
    """
    board = chess.Board()
    key = position_key(board.fen())
    if key not in book.through:
        return None
    user = chess.WHITE if user_white else chess.BLACK
    visited = [key]
    plies = [0]
    your_moves = 0
    transposed = False
    i = 0
    n = len(moves)
    while True:
        # A line can end where another goes on (often a transposition into another chapter):
        # only a position with no prepared move at all ends the book
        if not book.moves.get(key):
            outcome = "end"
            break
        if i >= n:
            outcome = "short"
            break
        mv = moves[i]
        if mv in book.moves[key]:
            if board.turn == user:
                your_moves += 1
            try:
                board.push_uci(mv)
            except ValueError:
                outcome = "short"
                break
            i += 1
            key = position_key(board.fen())
            visited.append(key)
            plies.append(i)
            continue
        # Off book here, unless the game comes back to a book position soon (a transposition)
        probe = board.copy(stack=False)
        rejoin = None
        yours = 0
        try:
            for j in range(i, min(n, i + LOOKAHEAD_PLIES)):
                yours += probe.turn == user
                probe.push_uci(moves[j])
                k = position_key(probe.fen())
                if k in book.through:
                    rejoin = (j + 1, probe, k)
                    break
        except ValueError:
            rejoin = None
        if rejoin is not None:
            i, board, key = rejoin
            your_moves += yours
            transposed = True
            visited.append(key)
            plies.append(i)
            continue
        outcome = "you" if board.turn == user else "opp"
        break
    return {
        "ply": i, "key": key, "board": board, "outcome": outcome,
        "move": moves[i] if outcome in ("you", "opp") else None,
        "visited": visited, "plies": plies, "your_moves": your_moves, "transposed": transposed,
    }


def _san_path(moves):
    """'1.e4 e5 2.Nf3' for a list of UCI moves from the start."""
    board = chess.Board()
    parts = []
    for uci in moves:
        try:
            mv = chess.Move.from_uci(uci)
            san = board.san(mv)
        except ValueError:
            break
        if board.turn == chess.WHITE:
            parts.append(f"{board.fullmove_number}.")
        elif not parts:
            parts.append(f"{board.fullmove_number}...")
        parts.append(san)
        board.push(mv)
    return " ".join(parts).replace(". ", ".")


def _move_label(board, uci):
    """'3...Nf6' for a move from `board`."""
    mv = chess.Move.from_uci(uci)
    dots = "." if board.turn == chess.WHITE else "..."
    return f"{board.fullmove_number}{dots}{board.san(mv)}"


def _group_for(walk, book, entries, inside, group_of):
    """The group (chapter or opening) a game reached: of the groups with a line through the position
    where it left book, the one whose start the game passed latest in that group's lines; failing
    that (another move order skipped every start), the one group whose lines pass that position
    after their start."""
    at_end = {group_of(book.line_chapter[lid]) for lid in book.through.get(walk["key"], ())}
    best = None
    for k in walk["visited"]:
        for depth, grp in entries.get(k, ()):
            if grp not in at_end:
                continue
            rank = depth  # the first entry passed wins a tie: the walk goes in order
            if best is None or rank > best[0]:
                best = (rank, grp)
    if best is None:
        past = inside.get(walk["key"], set()) & at_end
        return next(iter(past)) if len(past) == 1 else None
    return best[1]


def _chapter_for(walk, book):
    return _group_for(walk, book, book.entries, book.inside, lambda ch: ch)


def _family_for(walk, book):
    """The opening (family_of) a game reached when it left book before any one of its chapters."""
    return _group_for(walk, book, book.fam_entries, book.fam_inside, lambda ch: family_of(ch[1]))


def _lines_for(walk, book):
    """The lines a game reached: the one line through the position where it left book, or the
    lines that end there."""
    through = book.through.get(walk["key"], ())
    if len(through) == 1:
        return list(through)
    return list(book.leaf_of.get(walk["key"], ()))


def carry_over(games, books, studied, now_ms):
    """Does study carry over to your games? How often you played the book move, in positions from
    lines you had studied by then and in the rest: {side: {"now"/"before": {"studied"/"new":
    {"n", "ok", and from move 4 on "late_n", "late_ok"}}}} for the last 30 days and the 30 before
    ("all" adds both sides up). `studied` is {line id: when you first drilled it (seconds)}.
    """
    keys = ("n", "ok", "late_n", "late_ok")
    out = {
        side: {when: {kind: dict.fromkeys(keys, 0) for kind in ("studied", "new")} for when in ("now", "before")}
        for side in ("all", "White", "Black")
    }
    for g in games:
        days = (now_ms - g.get("t", 0)) / 86400000
        if days >= 2 * CARRY_DAYS:
            continue
        side = "White" if g.get("c") == "w" else "Black"
        book = books[side]
        walk = walk_game(str(g.get("m") or "").split(), book, side == "White") if book else None
        if not walk:
            continue
        turn = "w" if side == "White" else "b"
        last = len(walk["visited"]) - 1
        for i, (k, ply) in enumerate(zip(walk["visited"], walk["plies"], strict=True)):
            # At the last position you decided something only if you're the one who left book there
            if k.split()[1] != turn or (i == last and walk["outcome"] != "you"):
                continue
            known = any(studied.get(lid, float("inf")) * 1000 < g["t"] for lid in book.through.get(k, ()))
            right = int(i != last)
            late = int(ply >= 6)
            for s in ("all", side):
                row = out[s]["now" if days < CARRY_DAYS else "before"]["studied" if known else "new"]
                for key, n in zip(keys, (1, right, late, late * right), strict=True):
                    row[key] += n
    return out


def analyze(games, lines, months=12, now_ms=None, studied=None):
    """How your games (cached Lichess games) meet your repertoire lines.

    Returns {"games": games in the period, "covered": games with a repertoire for your colour,
    "in_book": games that reached one of your chapters or opening families,
    "totals": {"all"/"White"/"Black": {"games", "covered", results "w"/"d"/"l", "score",
    "avg_your_moves", how covered games left book: "you", "opp", "end" (a line ended), "short" (the
    game did), and "no_chapter": the games that left book before reaching any opening}},
    "lines": {line id: {"n", "last"}}, "chapters": [...], "families": [the games that reached an
    opening (family_of) but left book before any one of its chapters], "you": [...], "opp": [...],
    "book_moves": see carry_over (whatever the period)}.
    """
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    since = window_start_ms(months, now_ms)
    books = {
        "White": Book([ln for ln in lines if ln.side == "White"]),
        "Black": Book([ln for ln in lines if ln.side == "Black"]),
    }
    line_by_id = {ln.id: ln for ln in lines}
    out_lines = {}
    chapters = {}
    families = {}
    groups = {"you": {}, "opp": {}}
    in_period = 0
    covered = 0
    reached = 0
    def tally():
        return {"games": 0, "covered": 0, "w": 0, "d": 0, "l": 0, "your_moves": 0,
                "you": 0, "opp": 0, "end": 0, "short": 0,
                # games that left book before reaching any opening
                "no_chapter": {"games": 0, "w": 0, "d": 0, "l": 0, "your_moves": 0, "last": 0}}

    by_side = {"White": tally(), "Black": tally()}
    recent = []
    for g in games:
        if g.get("t", 0) < since:
            continue
        in_period += 1
        gid = g["id"]
        t = g.get("t", 0)
        color = g.get("c")
        side = "White" if color == "w" else "Black"
        res = g.get("res") if g.get("res") in ("w", "d", "l") else "d"
        opp = str(g.get("opp") or "")
        speed = str(g.get("s") or "")
        base_url = f"https://lichess.org/{gid}{'/black' if color == 'b' else ''}"
        moves = str(g.get("m") or "").split()
        tot = by_side[side]
        tot["games"] += 1
        tot[res] += 1
        book = books[side]
        if not book:
            recent.append({
                "id": gid, "t": t, "side": side, "res": res, "opp": opp, "speed": speed,
                "url": base_url, "in_book": False, "chapter": "", "family": "",
                "opening_moves": _san_path(moves[:4]), "outcome": "none", "ply": 0,
                "your_moves": 0, "div_move": "", "book_moves": [], "line_id": None,
            })
            continue
        walk = walk_game(moves, book, side == "White")
        if walk is None:
            recent.append({
                "id": gid, "t": t, "side": side, "res": res, "opp": opp, "speed": speed,
                "url": base_url, "in_book": False, "chapter": "", "family": "",
                "opening_moves": _san_path(moves[:4]), "outcome": "none", "ply": 0,
                "your_moves": 0, "div_move": "", "book_moves": [], "line_id": None,
            })
            continue
        covered += 1
        tot["covered"] += 1
        tot["your_moves"] += walk["your_moves"]
        tot[walk["outcome"]] += 1
        for lid in _lines_for(walk, book):
            row = out_lines.setdefault(lid, {"n": 0, "last": 0})
            row["n"] += 1
            row["last"] = max(row["last"], t)
        ch = _chapter_for(walk, book)
        fam = _family_for(walk, book) if ch is None else None
        if fam is not None:
            row = families.setdefault((side, fam), {
                "family": fam, "side": side, "games": 0, "your_moves": 0, "last": 0, "w": 0, "d": 0, "l": 0,
            })
            row["games"] += 1
            row["you"] = row.get("you", 0) + int(walk["outcome"] == "you")
            row["opp"] = row.get("opp", 0) + int(walk["outcome"] == "opp")
            row["your_moves"] += walk["your_moves"]
            row["last"] = max(row["last"], t)
            row[res] += 1
        elif ch is None:
            none = tot["no_chapter"]
            none["games"] += 1
            none[res] += 1
            none["your_moves"] += walk["your_moves"]
            none["last"] = max(none["last"], t)
        else:
            row = chapters.setdefault((side, *ch), {
                "db_name": ch[0], "chapter": ch[1], "side": side, "games": 0, "your_moves": 0,
                "last": 0, "w": 0, "d": 0, "l": 0, "order": book.chapter_order[ch],
            })
            row["games"] += 1
            row["you"] = row.get("you", 0) + int(walk["outcome"] == "you")
            row["opp"] = row.get("opp", 0) + int(walk["outcome"] == "opp")
            row["your_moves"] += walk["your_moves"]
            row["last"] = max(row["last"], t)
            row[res] += 1

        in_book = (ch is not None) or (fam is not None)
        reached += int(in_book)
        ply = walk["ply"]
        leaf = book.leaf_of.get(walk["key"], []) if walk["outcome"] == "end" else []
        through = book.through.get(walk["key"], [])
        in_ch = [lid for lid in (leaf or through) if book.line_chapter.get(lid) == ch]
        in_fam = (
            [lid for lid in through if family_of(book.line_chapter[lid][1]) == fam]
            if fam is not None and not in_ch else []
        )
        line_id = (in_ch or in_fam or leaf or through or [None])[0]
        div_move = _move_label(walk["board"], walk["move"]) if walk["outcome"] in ("you", "opp") else ""
        book_moves = (
            [_move_label(walk["board"], u) for u in sorted(book.moves.get(walk["key"], ()))]
            if walk["outcome"] in ("you", "opp") else []
        )
        opening_moves = ""
        if not in_book:
            span = moves[:min(len(moves), max(2, min(ply + 1, 6)))]
            opening_moves = _san_path(span)
        recent.append({
            "id": gid,
            "t": t,
            "side": side,
            "res": res,
            "opp": opp,
            "speed": speed,
            "url": f"{base_url}#{ply}" if ply > 0 else base_url,
            "in_book": in_book,
            "chapter": ch[1] if ch is not None else "",
            "family": fam if fam is not None else (family_of(ch[1]) if ch is not None else ""),
            "opening_moves": opening_moves,
            "outcome": walk["outcome"],
            "ply": ply,
            "your_moves": walk["your_moves"],
            "div_move": div_move,
            "decision_fen": walk["board"].fen() if walk["outcome"]=="you" else "",
            "book_moves": book_moves,
            "line_id": line_id,
        })
        if walk["outcome"] in ("you", "opp"):
            gk = (side, walk["key"], walk["move"])
            grp = groups[walk["outcome"]].setdefault(gk, {
                "side": side, "count": 0, "last": 0, "games": [], "chapter": ch,
                "_moves": moves[:walk["ply"]], "_board": walk["board"], "_key": walk["key"],
                "move_uci": walk["move"],
            })
            grp["count"] += 1
            grp["games"].append((t, gid, color, walk["ply"]))
            grp["last"] = max(grp["last"], t)
            if ch is not None and grp["chapter"] is None:
                grp["chapter"] = ch

    def finish(kind):
        ranked = sorted(groups[kind].values(), key=lambda r: (-r["count"], -r["last"]))
        rows = [r for r in ranked if r["side"] == "White"][:TOP_ROWS]
        rows += [r for r in ranked if r["side"] == "Black"][:TOP_ROWS]
        rows.sort(key=lambda r: (-r["count"], -r["last"]))
        out = []
        for r in rows:
            board, key, side = r["_board"], r["_key"], r["side"]
            book = books[side]
            through = book.through.get(key, [])
            in_ch = [lid for lid in through if book.line_chapter.get(lid) == r["chapter"]]
            line_id = (in_ch or through or [None])[0]
            ln = line_by_id.get(line_id)
            r["games"].sort(reverse=True)
            after_board = board.copy(stack=False)
            try:
                after_board.push_uci(r["move_uci"])
                after_fen = after_board.fen()
            except ValueError:
                after_fen = board.fen()
            out.append({
                "side": side,
                "count": r["count"],
                "last": r["last"],
                "path": _san_path(r["_moves"]),
                "analysis_path": _san_path(r["_moves"] + [r["move_uci"]]),
                "fen": board.fen(),
                "after_fen": after_fen,
                "move": _move_label(board, r["move_uci"]),
                "book_moves": [_move_label(board, u) for u in sorted(book.moves.get(key, ()))],
                "line_id": line_id,
                "chapter": r["chapter"][1] if r["chapter"] else "",
                "line_ref": ln.ref if ln else "",
                "games": [
                    {"id": gid, "url": f"https://lichess.org/{gid}{'/black' if c == 'b' else ''}#{ply}", "t": t}
                    for t, gid, c, ply in r["games"][:3]
                ],
            })
        return out

    def finish_rows(rows):
        for row in rows:
            n = row["games"]
            row["avg_your_moves"] = round(row.pop("your_moves") / n, 1) if n else 0
            row["score"] = round(100.0 * (row["w"] + 0.5 * row["d"]) / n) if n else None
        return rows

    chapter_rows = finish_rows(list(chapters.values()))
    chapter_rows.sort(key=lambda r: (-r["games"], r["side"], r["order"]))
    family_rows = finish_rows(list(families.values()))
    family_rows.sort(key=lambda r: (-r["games"], r["side"], r["family"]))
    def rates(row, played, in_book):
        moves = row.pop("your_moves")
        row["avg_your_moves"] = round(moves / in_book, 1) if in_book else None
        row["score"] = round(100.0 * (row["w"] + 0.5 * row["d"]) / played) if played else None

    def combined(a, b):
        out = {k: (max(a[k], b[k]) if k == "last" else a[k] + b[k]) for k in a if k != "no_chapter"}
        if "no_chapter" in a:
            out["no_chapter"] = combined(a["no_chapter"], b["no_chapter"])
        return out

    totals = {"all": combined(by_side["White"], by_side["Black"]), **by_side}
    for tot in totals.values():
        rates(tot, tot["games"], tot["covered"])
        rates(tot["no_chapter"], tot["no_chapter"]["games"], tot["no_chapter"]["games"])
    recent.sort(key=lambda r: (-r["t"], r["id"]))
    return {
        "games": in_period,
        "covered": covered,
        "in_book": reached,
        "totals": totals,
        "lines": out_lines,
        "chapters": chapter_rows,
        "families": family_rows,
        "you": finish("you"),
        "opp": finish("opp"),
        "recent": recent[:RECENT_MAX],
        "book_moves": carry_over(games, books, studied or {}, now_ms),
    }
