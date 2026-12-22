"""Personal decision cards, daily planning and recall trends."""

import hashlib
import math
import statistics
import time
from collections import Counter, defaultdict

import exercises as ex
import lichess
import srs

OPEN = "__opening_weakness__"
CALC = "__calculation_weakness__"
KNOWN_DAYS = 3  # clean on this many of its latest review days in a row: you know the move
MAX_KNOWN_MOVES = 3  # first moves a main line can skip
DAY = 86400


def options(raw):
    cfg = {}
    for name, default, lo, hi in (
        ("hour", 4, 0, 23),
        ("full", 20, 0, 100),
        ("personal", 2, 0, 200),
        ("drop", 10, 5, 100),
    ):
        cfg[name] = min(hi, max(lo, int(raw.get(name, default))))
    for key in ("adaptive", "timer"):
        cfg[key] = bool(raw.get(key, False))
    cfg["stop_decisive"] = bool(raw.get("stop_decisive", True))
    cfg["speeds"] = [
        s for s in ("bullet", "blitz", "rapid", "classical") if s in raw.get("speeds", ["blitz", "rapid", "classical"])
    ]
    # Per book: grade (first | hybrid | strict); alternative, for a move the book doesn't give
    # that Stockfish rates as good (retry | accept | author: a miss); sideline, for a move the book
    # gives as a sideline (retry | marked: only !, !!, !? retry | miss). A rule saved before
    # sideline existed keeps its old behaviour: "author" also made every sideline a miss.
    cfg["books"] = {
        k: {
            "grade": v.get("grade", "hybrid"),
            "alternative": v.get("alternative", "retry"),
            "sideline": v.get("sideline") or ("miss" if v.get("alternative") == "author" else "retry"),
        }
        for k, v in raw.get("books", {}).items()
        if isinstance(v, dict)
        and v.get("grade", "hybrid") in ("first", "hybrid", "strict")
        and v.get("alternative", "retry") in ("accept", "retry", "retry_first", "author")
        and v.get("sideline") in (None, "", "retry", "marked", "miss")
    }
    return cfg


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()[:20]


def identify(fen, opening=True):
    return ("weak:" if opening else "calc:") + digest(lichess.position_key(fen))


def _weakness_ref(fen, line_ref):
    """An opening weakness card is labelled by the move it tests, like a missed game move
    ("move 12", "move 8…"; its tile shows "12" / "8…"), then the line it comes from."""
    parts = fen.split()
    number = parts[5] if len(parts) > 5 else "1"
    black = len(parts) > 1 and parts[1] == "b"
    line = "main line" if line_ref == "main" else line_ref if line_ref.startswith("line ") else f"line {line_ref}"
    return f"move {number}{'…' if black else ''} · {line}"


def _in_move_order(cards):
    """Weakness cards are found line by line; list each chapter's in the order of the moves they test."""

    def move_ply(card):
        parts = card.fen.split()
        return int(parts[5]) * 2 + (parts[1] == "b") if len(parts) > 5 else 0

    ordered = sorted(cards, key=lambda c: (c.db_name, c.event, move_ply(c)))
    for i, card in enumerate(ordered):
        card.order_index = i
    return ordered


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
                    ref=_weakness_ref(node.fen, src.ref) if opening else src.ref,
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
    app.exercises = base + _in_move_order(cards.values())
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
        reach = Counter()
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
                if (k.split()[1] == "w") == (side == "White") and book.moves.get(k):
                    reach[side, k] += weight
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
        app.priority_reach = reach
        app.priority_key = cache_key
    decisions = app.ledger.extra.get("decisions", {})
    return [dict(r, decision=decisions.get(r["id"], "")) for r in app.priority_rows], app.priority_exposure


def _line_positions(app):
    """Line id -> [(ply, (side, position))] for each of your moves in it, in order."""
    if getattr(app, "line_positions_gen", None) != app._openings_gen:
        app.line_positions = {
            ln.id: [
                (node.parent.ply_from_start, (ln.side, lichess.position_key(node.parent.fen)))
                for node in ln.mainline_nodes()
                if (node.parent.fen.split()[1] == "w") == (ln.side == "White")
            ]
            for ln in app.openings
        }
        app.line_positions_gen = app._openings_gen
    return app.line_positions


def known_starts(app):
    """Line id -> (ply to start from, moves skipped) for the main lines whose first moves you know.

    A move counts as known when it was right, without a hint, on each of the last KNOWN_DAYS days
    it came up, in any line that shares the position. One miss (a full review still starts at move
    1) and the line starts there again. Only lines that begin at move 1 anyway are shortened: a
    sideline already starts at the move it is about. New lines are left whole, to learn the way in.
    """
    events = app.ledger.events
    last = events[-1] if events else {}
    key = (app._openings_gen, len(events), last.get("ts"), last.get("rating"))
    if getattr(app, "known_starts_key", None) == key:
        return app.known_starts
    positions = _line_positions(app)
    clean = defaultdict(dict)  # position -> {study day: every try right}
    for e in events:
        study, plies = e.get("study"), positions.get(e.get("id"))
        if e.get("kind") != "opening" or not study or not plies:
            continue
        missed = {err.get("ply", 0) for err in study.get("errors", [])}
        start = study.get("start_ply")
        if start is None:  # older reviews
            start = plies[0][0] if study.get("start") == "full" else app.openings_by_id[e["id"]].branch_ply
        # A failed review is saved at the miss, so it says nothing about the moves after it
        end = max(missed) if missed and e["rating"] == srs.AGAIN else plies[-1][0]
        day = app.progress.day(e["ts"])
        for ply, position in plies:
            if start <= ply <= end:
                days = clean[position]
                days[day] = days.get(day, True) and ply not in missed
    known = {p for p, days in clean.items() if len(days) >= KNOWN_DAYS and all(list(days.values())[-KNOWN_DAYS:])}
    starts = {}
    for ln in app.openings:
        plies = positions[ln.id]
        if ln.branch_ply != plies[0][0] or not app.rep_progress.attempts(ln.id):
            continue
        skip = 0
        while skip < min(MAX_KNOWN_MOVES, len(plies) - 1) and plies[skip][1] in known:
            skip += 1
        if skip:
            starts[ln.id] = (plies[skip][0], skip)
    app.known_starts, app.known_starts_key = starts, key
    return starts


def new_line_order(app):
    """IDs of the new opening lines your Lichess games reach, most useful first.

    A line is worth the positions it would teach: those where it's your move and no line you've
    started prepares it, each counted as often as your games got there (recent and slower games
    weigh more, as in inbox). Each pick counts as taught for the next ones, so five lines sharing
    one common position don't all come first. A chapter's main line goes before its sidelines.
    Lines your games never reach are left out: they follow in book order.
    """
    inbox(app)  # refreshes app.priority_reach
    reach = getattr(app, "priority_reach", None)
    if not reach or not app._lichess_settings()[0]:
        return []
    prog = app.rep_progress
    new = [ln for ln in app.openings if prog.state(ln.id) == "new"]
    key = (app.priority_key, frozenset(ln.id for ln in new))
    if getattr(app, "new_order_key", None) == key:
        return app.new_order

    positions = {line_id: {p for _, p in plies} for line_id, plies in _line_positions(app).items()}
    fresh = {ln.id for ln in new}
    taught = set().union(*(positions[ln.id] for ln in app.openings if ln.id not in fresh))
    left = sorted(new, key=lambda ln: (ln.db_name, ln.order_index))
    mains = {(ln.db_name, ln.chapter): ln for ln in left if ln.ref == "main"}
    order = []
    while left:
        gains = [sum(reach[p] for p in positions[ln.id] - taught) for ln in left]
        best = max(gains)
        if best <= 0:
            break
        pick = left[gains.index(best)]
        main = mains.get((pick.db_name, pick.chapter))
        if main in left:
            pick = main
        left.remove(pick)
        taught |= positions[pick.id]
        order.append(pick.id)
    app.new_order, app.new_order_key = order, key
    return order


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
            result["complete"] += int(e["rating"] >= 3 and not study.get("errors") and not study.get("hints"))
        result["acquisition"] += int(bool(study.get("acquisition")))
    return result


def delayed_reviews(events, day):
    """First recorded attempt per item and study day, excluding acquisition and short retries."""
    seen = set()
    for e in events:
        pair = day(e["ts"]), e["id"]
        if pair not in seen and not e["study"].get("acquisition") and e.get("elapsed_days", 0) >= 0.5:
            yield e
        seen.add(pair)


def dashboard(app):
    extra = app.ledger.extra
    day = app.progress.day
    now = time.time()
    today = day(now)
    events = [e for e in app.ledger.events if e.get("study")]
    errors = Counter()
    delayed = list(delayed_reviews(events, day))
    for e in events:
        study = e["study"]
        decisions = {(err.get("expected", ""), err.get("ply", 0)) for err in study.get("errors", [])}
        for move, ply in decisions:
            errors[e["id"], move, ply] += 1
    repair = list(dict.fromkeys(
        e["id"] for e in reversed(events) if e["rating"] <= 2 and day(e["ts"]) == today
    ))[:6]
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
        # A pass is what the scheduler counts as one: Hard (say, one slip in a line) or better
        recall = sum(e["rating"] >= srs.HARD for e in cohort) / sample if sample else 0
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
        # Older items reviewed today: new opening lines are mixed in after every few of these
        reviewed = sum(
            bool(e.get("attempts")) and day(e.get("seen", 0)) == today and day(e.get("first", 0)) != today
            for e in (prog.data.get(x.id, {}) for x in items)
        )
        limits[kind] = dict(
            cap=cap,
            started=started,
            reviewed=reviewed,
            seconds=seconds,
            sample=sample,
            recall=round(100 * recall),
            recommended=math.ceil(cap * snapshot.get("fraction", fraction)),
            heavy=snapshot.get("heavy", False),
        )
    rows, weights = inbox(app)
    return dict(
        repair=repair,
        limits=limits,
        inbox=rows,
        exposure=weights,
        new_order=new_line_order(app),
        errors=[dict(id=k[0], move=k[1], ply=k[2], count=v) for k, v in errors.most_common(12)],
    )
