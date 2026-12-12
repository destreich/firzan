"""Personal decision cards, daily planning and cross-device session summaries."""

import hashlib
import math
import statistics
import time
import uuid
from collections import Counter, defaultdict

import exercises as ex
import lichess

OPEN = "__opening_weakness__"
CALC = "__calculation_weakness__"
DAY = 86400


def options(raw):
    cfg = {}
    for name, default, lo, hi in (
        ("hour", 4, 0, 23),
        ("full", 20, 0, 100),
        ("personal", 2, 0, 200),
        ("drop", 10, 5, 100),
        ("idle", 30, 5, 120),
        ("minutes", 30, 5, 300),
    ):
        cfg[name] = min(hi, max(lo, int(raw.get(name, default))))
    for key in ("blind", "home", "adaptive", "timer"):
        cfg[key] = bool(raw.get(key, key in ("blind", "home")))
    cfg["speeds"] = [
        s for s in ("bullet", "blitz", "rapid", "classical") if s in raw.get("speeds", ["blitz", "rapid", "classical"])
    ]
    cfg["books"] = {
        k: {"grade": v.get("grade", "hybrid"), "alternative": v.get("alternative", "retry")}
        for k, v in raw.get("books", {}).items()
        if isinstance(v, dict)
        and v.get("grade", "hybrid") in ("first", "hybrid", "strict")
        and v.get("alternative", "retry") in ("accept", "retry", "author")
    }
    return cfg


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()[:20]


def identify(fen, opening=True):
    return ("weak:" if opening else "calc:") + digest(lichess.position_key(fen))


def rebuild(app):
    """Derive triggers from events, so undo also retracts a spurious trigger."""
    base = [e for e in app.exercises if e.db_name not in (OPEN, CALC)]
    extra = app.ledger.extra
    triggers = dict(extra.get("pinned", {}))
    history = defaultdict(list)
    for event in app.ledger.events:
        study = event.get("study") or {}
        if study.get("personal"):
            continue
        opening = event.get("kind") == "opening"
        seen = set()
        for err in study.get("errors", []):
            pos = err.get("fen", "")
            if len(pos.split()) != 6 or pos in seen:
                continue
            seen.add(pos)
            if not opening and (not err.get("ply") or err["ply"] % 2):
                continue
            key = identify(pos, opening)
            ts = event["ts"]
            kind = err["type"] == "hint"
            records = history[key, kind]
            if records and ts - records[-1] < 600:
                continue
            records.append(ts)
            n = 3 if kind else 2
            if len(records) >= n and ts - records[-n] <= 60 * DAY:
                triggers.setdefault(key, dict(fen=pos, source=event["id"]))
    wanted = {
        lichess.position_key(row["fen"]): key for key, row in triggers.items() if key not in extra.get("dismissed", {})
    }
    cards = {}
    if triggers:
        for src in [*app.openings, *base]:
            opening = hasattr(src, "chapter")
            if not opening and src.db_name.startswith("__"):
                continue
            for child in src.mainline_nodes():
                node = child.parent
                pos = lichess.position_key(node.fen)
                if pos not in wanted or (pos.split()[1] == "w") != (src.side == "White"):
                    continue
                key = identify(pos, opening)
                if key not in triggers or key in extra.get("dismissed", {}):
                    continue
                if key in cards and triggers[key]["source"] != src.id:
                    continue
                root = ex.MoveNode("", "", node.fen)
                root.children.append(
                    ex.MoveNode(
                        child.uci, child.san, child.fen, child.comment, child.nags, parent=root, ply_from_start=1
                    )
                )
                card = ex.Exercise(
                    id=key,
                    db_name=OPEN if opening else CALC,
                    db_label="Opening weaknesses" if opening else "Calculation weaknesses",
                    game_index=src.game_index,
                    order_index=len(cards),
                    event=src.side + " · " + (src.chapter if opening else src.event),
                    site="",
                    ref=src.ref,
                    white="",
                    black="",
                    date="",
                    fen=node.fen,
                    fen4=pos,
                    side=src.side,
                    last_move=node.uci or None,
                    prompt="",
                    marker_label="",
                    root=root,
                    mainline_plies=1,
                    solver_moves=1,
                    single_move=True,
                )
                card.source_id = src.id
                cards[key] = card
    app.exercises = base + list(cards.values())
    app.exercises_by_id = {e.id: e for e in app.exercises}


def inbox(app):
    user, speeds, rated, months = app._lichess_settings()
    if not user:
        return [], {}
    allowed = app.cfg["training"]["speeds"]
    today = app.progress.day(time.time())
    cache_key = (user, tuple(speeds), rated, months, tuple(allowed), today, app._openings_gen, app.lichess.version)
    if getattr(app, "priority_key", None) != cache_key:
        rows = {}
        exposure = Counter()
        weights = Counter()
        books = {s: lichess.Book([line for line in app.openings if line.side == s]) for s in ("White", "Black")}
        now = time.time()
        since = lichess.window_start_ms(months, int(now * 1000))
        for g in app.lichess.games(user, speeds, rated):
            if g["t"] < since or g["s"] not in allowed:
                continue
            side = "White" if g["c"] == "w" else "Black"
            book = books[side]
            moves = g["m"].split()
            walk = lichess.walk_game(moves, book, side == "White") if book else None
            if not walk:
                continue
            age = max(0, now - g["t"] / 1000) / DAY
            weight = {"bullet": 0.2, "blitz": 0.5, "rapid": 1, "classical": 1.5}.get(g["s"], 1) * 0.5 ** (age / 60)
            for k in set(walk["visited"]):
                exposure[side, k] += 1
            for lid in lichess._lines_for(walk, book):
                weights[lid] += weight
            if walk["outcome"] != "you":
                continue
            board, pos = walk["board"], walk["key"]
            through = book.through.get(pos, [])
            if not through:
                continue
            expected = sorted(book.moves[pos])
            rid = digest(user + pos + walk["move"] + str(expected))
            row = rows.setdefault(
                rid,
                dict(
                    id=rid,
                    side=side,
                    source=through[0],
                    fen=board.fen(),
                    move=lichess._move_label(board, walk["move"]),
                    expected=", ".join(lichess._move_label(board, m) for m in expected),
                    path=lichess._san_path(moves[: walk["ply"]]),
                    count=0,
                    recent=0,
                    weight=0,
                ),
            )
            row["count"] += 1
            row["recent"] += int(age <= 30)
            row["weight"] += weight
        for r in rows.values():
            r["exposure"] = exposure[r["side"], lichess.position_key(r["fen"])]
        app.priority_rows = sorted((v for v in rows.values() if v["count"] >= 2), key=lambda v: -v["weight"])
        app.priority_exposure = weights
        app.priority_key = cache_key
    decisions = app.ledger.extra.get("decisions", {})
    return [dict(r, decision=decisions.get(r["id"], "")) for r in app.priority_rows], app.priority_exposure


def session(app, action="read", seconds=0):
    now = time.time()
    sessions = app.ledger.extra.setdefault("sessions", [])
    cur = sessions[-1] if sessions else None
    if cur and (cur.get("ended") or now - cur["last"] > app.cfg["training"]["idle"] * 60):
        cur = None
    if action in ("touch", "review"):
        if cur is None:
            cur = dict(id=uuid.uuid4().hex, start=now, last=now, active=0, games=0)
            sessions.append(cur)
        # A grade refreshes session liveness, but does not consume unreported thinking time.
        if action == "touch":
            cur["active"] += min(max(0, seconds), max(0, now - cur.get("pulse", cur["start"])))
            cur["pulse"] = now
        cur["last"] = now
    if action == "end" and cur:
        cur["ended"] = True
    return cur


def metrics(events):
    result = Counter()
    durations = [e["study"]["seconds"] for e in events if e["study"].get("seconds", 0) > 0]
    if durations:
        result["seconds"] = round(statistics.median(durations))
    for e in events:
        study = e.get("study") or {}
        result["total"] += 1
        if e["kind"] == "opening":
            result["opening_clean"] += int(e["rating"] >= 3 and not study.get("hints") and not study.get("errors"))
        result[
            "miss"
            if e["rating"] == 1
            else "hint"
            if e["rating"] == 2 or study.get("hints") or study.get("errors")
            else "clean"
        ] += 1
        if (
            not study.get("alternate")
            and study.get("moves", 0) > 1
            and e["kind"] == "exercise"
            and study.get("grade") != "first"
        ):
            result["lines"] += 1
            result["complete"] += int(e["rating"] >= 3 and not study.get("errors"))
        result["acquisition"] += int(bool(study.get("acquisition")))
    return result


def dashboard(app):
    extra = app.ledger.extra
    day = app.progress.day
    now = time.time()
    today = day(now)
    events = [e for e in app.ledger.events if e.get("study")]
    grouped = defaultdict(list)
    errors = Counter()
    delayed = []
    seen = set()
    for e in events:
        study = e["study"]
        grouped[study.get("session")].append(e)
        pair = day(e["ts"]), e["id"]
        if pair not in seen and not study.get("acquisition") and e["elapsed_days"] >= 0.5:
            delayed.append(e)
        seen.add(pair)
        decisions = {(err.get("expected", ""), err.get("ply", 0)) for err in study.get("errors", [])}
        for move, ply in decisions:
            errors[e["id"], move, ply] += 1
    sessions = []
    current = session(app)
    for item in reversed(extra.get("sessions", [])[-14:]):
        batch = grouped[item["id"]]
        sessions.append(
            dict(
                item,
                **metrics(batch),
                current=current is item,
                weak=list(dict.fromkeys(e["id"] for e in batch if e["rating"] <= 2))[:6],
                opening=sum(e["kind"] == "opening" for e in batch),
                personal=sum(bool(e["study"].get("personal")) for e in batch),
            )
        )
    windows = []
    for n in [7, 30, 90]:
        for kind in ("opening", "exercise"):
            part = [e for e in delayed if e["kind"] == kind and now - e["ts"] <= n * DAY]
            windows.append(dict(days=n, kind=kind, **metrics(part)))
    limits = {}
    groups = {
        "opening": app.openings,
        "personal": [e for e in app.exercises if e.db_name.startswith("__")],
        "exercise": [e for e in app.exercises if not e.db_name.startswith("__")],
    }
    maximum = dict(
        opening=app.cfg["opening_new_per_day"],
        exercise=app.cfg["new_per_day"],
        personal=app.cfg["training"]["personal"],
    )
    snapshots = extra.setdefault("limits", {})
    for kind, items in groups.items():
        prog = app.rep_progress if kind == "opening" else app.progress

        def category(e):
            return "personal" if e["study"].get("personal") else e["kind"]

        cohort = [e for e in delayed if category(e) == kind and day(e["ts"]) < today and now - e["ts"] < 30 * DAY]
        durations = [e["study"]["seconds"] for e in events if category(e) == kind and e["study"].get("seconds", 0) > 0]
        seconds = int(statistics.median(durations[-60:])) if len(durations) >= 5 else (90 if kind == "exercise" else 35)
        cap = maximum[kind]
        sample = len(cohort)
        # Normalize long lines to three decisions before using them to throttle new study.
        recall = (
            (
                sum(e["rating"] >= 3 and not e["study"].get("hints") and not e["study"].get("errors") for e in cohort)
                / sample
            )
            if sample
            else 0
        )
        if kind == "opening" and sample:
            recall **= min(1, 3 / max(1, statistics.mean(e["study"].get("moves", 1) for e in cohort)))
        due = sum(prog.state(x.id, now) == "due" for x in items)
        fraction = 1 if sample < 20 or recall >= 0.85 else 0.75 if recall >= 0.75 else 0.5 if recall >= 0.60 else 0.25
        if due * seconds > 1800:
            fraction = min(0.5, fraction)
        snapshot = snapshots.get(kind, {})
        if snapshot.get("day") != today and items:
            snapshot = dict(day=today, fraction=fraction, heavy=due * seconds > 1800)
            snapshots[kind] = snapshot
        started = sum(
            bool(prog.data.get(x.id, {}).get("attempts")) and day(prog.data[x.id]["first"]) == today
            for x in items
            if "first" in prog.data.get(x.id, {})
        )
        limits[kind] = dict(
            cap=cap,
            started=started,
            seconds=seconds,
            sample=sample,
            recall=round(100 * recall),
            recommended=math.ceil(cap * snapshot.get("fraction", fraction)),
            heavy=snapshot.get("heavy", False),
        )
    rows, weights = inbox(app)
    return dict(
        sessions=sessions,
        windows=windows,
        limits=limits,
        inbox=rows,
        exposure=weights,
        errors=[dict(id=k[0], move=k[1], ply=k[2], count=v) for k, v in errors.most_common(12)],
    )
