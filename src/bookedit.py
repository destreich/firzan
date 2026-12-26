"""The book editor: changing exercise books and repertoires, and adding games to any book.

The page looks at one game of a book at a time (an exercise, or a chapter of a repertoire) and sends
one change; gameedit.py makes it. Here the book's file is saved and only the cards of that game are made
again. What you learned stays with them:

- Before the first change to an exercise book, the id of every exercise is written in its file
  (exercises.set_own_id), so an exercise is the same card whatever its position and moves become.
- A repertoire's lines are the ends of a tree, so they come and go with its moves. A line that got
  longer or shorter takes its memory along, as when the books are read (repertoire.plan_line_migrations).
"""

import copy
import io
import re
import time
import uuid

import chess
import chess.pgn

import books
import exercises
import gameedit
import games
import repertoire
import srs


def _marks(app, kind):
    return exercises.compile_marker_regex(app.cfg.get("marker_pattern")) if kind == "exercise" else None


def _read(app, kind, name):
    if not app.library.get(kind, name):
        raise ValueError("That book isn't in the library any more")
    text = app.library.read(kind, name)
    return repertoire.mend(text) if kind == "repertoire" else text


def _parse(app, kind, name, raw, index, used=()):
    """The cards of one game, or the game itself in a book of games."""
    game = gameedit.read(raw)
    if kind == "exercise":
        return exercises.parse_game_exercises(
            game, name, index, marker_re=_marks(app, kind), used={**exercises.ids_in(raw), **dict.fromkeys(used, True)})
    if kind == "repertoire":
        return repertoire.parse_game_repertoire(game, name, index, side=_side(app, name))
    found = games.parse_master_game(game, name, index)
    return [found] if found else []


def _side(app, name):
    return (app.library.get("repertoire", name) or {}).get("side") or ""


def _cards(app, kind, name, text):
    """(the book's cards or games, its counts). A book that is switched off has its cards read here."""
    _, everything, stats = app._known_books(kind)
    counts = stats.get(name) or {}
    if not counts.get("off"):
        return [c for c in everything if c.db_name == name], counts
    if kind == "exercise":
        return exercises.load_pgn_text(text, name, marker_pattern=app.cfg.get("marker_pattern"))[0], counts
    return repertoire.load_repertoire_pgn_text(text, name, side=_side(app, name))[0], counts


# ------------------------------------------------------------------------------ the ids in the file
def with_ids(raw, ids, marks):
    """One game's text with the ids of its exercises in it. A game that can't be read in full stays as it is."""
    game = gameedit.read(raw)
    starts = [(node, marked) for node, marked in exercises.exercise_starts(game, marks) if node.variations]
    if game.errors or len(starts) != len(ids):
        return raw
    if all(exercises.own_id(*s) == i for s, i in zip(starts, ids, strict=True)):
        return raw
    if not starts[0][1]:   # one line in its tags; the rest stays letter for letter
        tags = re.match(r"\s*(?:\[[A-Za-z0-9_]+ [^\n]*\][ \t]*\n)+", raw)
        if tags and exercises.ID_TAG not in game.headers:
            exercises.set_own_id(game, False, ids[0])
            line = f'[{exercises.ID_TAG} "{game.headers[exercises.ID_TAG]}"]\n'
            return raw[:tags.end()] + line + raw[tags.end():]
    for (node, marked), ex_id in zip(starts, ids, strict=True):
        exercises.set_own_id(node, marked, ex_id)
    return gameedit.write(game)


def _book_with_ids(text, cards, marks):
    by_game = {}
    for card in cards:
        by_game.setdefault(card.game_index, []).append(card.id)
    known, out = exercises.ids_in(text), []
    for index, (start, end) in enumerate(gameedit.spans(text), 1):
        ids, raw = by_game.get(index), text[start:end]
        out.append(raw if not ids or all(i in known for i in ids) else with_ids(raw, ids, marks))
    return "".join(out)


# ------------------------------------------------------------------------------ what the page shows
def _items(text):
    """The book's games, in order: what the page lists them by."""
    out, stream = [], io.StringIO(text)
    while (headers := chess.pgn.read_headers(stream)) is not None:
        event, site = (exercises._clean_header(headers.get(k)) for k in ("Event", "Site"))
        out.append({"index": len(out) + 1, "event": event, "site": exercises.shorten_site(site)})
    return out


def _card_out(progress, card, now):
    return {
        "id": card.id, "game_index": card.game_index, "ref": card.ref, "is_new": card.is_new,
        "status": progress.status(card.id), "state": progress.state(card.id, now),
        "stability": progress.stability(card.id), "stability_text": srs.format_stability(progress.stability(card.id)),
        "mastered": progress.is_mastered(card.id), "lapses": progress.lapses(card.id),
    }


def _book_out(app, kind, name, text, cards):
    now = time.time()
    progress = app.rep_progress if kind == "repertoire" else app.progress
    return {"items": _items(text), "cards": [_card_out(progress, c, now) for c in cards]}


def _game_out(app, kind, name, text, cards, index):
    places = gameedit.spans(text)
    if not 1 <= index <= len(places):
        return {"index": 0, "tree": None}
    raw = shown = text[slice(*places[index - 1])]
    marks = _marks(app, kind)
    here = [c for c in cards if c.game_index == index]
    if marks and here:
        shown = with_ids(raw, [c.id for c in here], marks)   # what undo goes back to has them too
    game = gameedit.read(shown)
    tree, fens = gameedit.tree(game, marks), []
    todo = [tree]
    while todo:
        node = todo.pop()
        fens.append(node["fen"])
        todo.extend(node["children"])
    out = {
        "index": index, "tree": tree, "text": shown, "base": gameedit.stamp(raw), "evals": app.evals.get(fens),
        "tags": [[k, v] for k, v in game.headers.items() if k != exercises.ID_TAG],
        "unreadable": bool(game.errors),
    }
    if kind == "repertoire":
        out["side"] = _side(app, name) or repertoire.detect_repertoire_side(game, db_name=name)
        out["lines"] = {c.id: " ".join(n.uci for n in c.mainline_nodes()) for c in here}
    return out


def view(app, kind, name, index=1):
    """A book for the editor: its list, and one of its games (none: {"index": 0})."""
    with app.lock:
        if kind not in ("exercise", "repertoire"):
            raise ValueError("There is no such kind of book here")
        text = _read(app, kind, name)
        cards = _cards(app, kind, name, text)[0]
        return {**_book_out(app, kind, name, text, cards), **_game_out(app, kind, name, text, cards, index)}


# ------------------------------------------------------------------------------ changes
def insert(text, index, raw):
    """Put a game in a file's text as game number `index`."""
    places = gameedit.spans(text)
    at = places[index - 1][0] if index <= len(places) else len(text)
    before = text[:at].rstrip()
    return (before + "\n\n" if before else "") + raw.strip() + "\n\n" + text[at:].lstrip("\n")


def _new_game(kind, op, like, side):
    """The text of a game with no moves yet. `like`: the tags of a chapter that is there already."""
    game = chess.pgn.Game()
    if kind == "repertoire":
        same = like or {"Site": f"Rep_{side}", "White": "Repertoire" if side == "White" else "Opponent",
                        "Black": "Opponent" if side == "White" else "Repertoire"}
        for tag in ("Site", "White", "Black"):
            game.headers[tag] = same.get(tag) or "?"
    if op.get("fen"):
        game.setup(gameedit.position(op["fen"]))
    given = {k: v for k, v in (op.get("tags") or {}).items() if str(v).strip()}
    gameedit.change(game, {"type": "set", "tags": given})
    game.headers[exercises.ID_TAG] = gameedit.new_id() if kind == "exercise" else f"game:{uuid.uuid4().hex[:16]}"
    if kind == "repertoire":
        del game.headers[exercises.ID_TAG]
    return gameedit.write(game)


def _at(cards, index, removed, new):
    """The book's cards with those of a game replaced (removed: 1) or added before it (removed: 0)."""
    before = [c for c in cards if c.game_index < index]
    # Copies: the app has these cards too, and the change may still fail to be saved
    after = [copy.copy(c) for c in cards if c.game_index >= index + removed]
    by = (1 if new is not None else 0) - removed
    for card in after:
        card.game_index += by
    for card in new or ():
        card.game_index = index
    return [*before, *(new or ()), *after]


def edit(app, kind, name, index, base, op):
    """Make one change to a book and save it. {"moved"}: it isn't the version the page has."""
    with app.lock:
        if app.loading:
            return {"busy": True}
        what, book_only = op.get("type"), ("new", "insert", "remove", "move")
        if kind not in ("exercise", "repertoire") and what not in book_only:
            raise ValueError("There is no such kind of book here")
        text = _read(app, kind, name)
        cards, counts = _cards(app, kind, name, text)
        places = gameedit.spans(text)
        path = []
        if what in ("new", "insert"):
            index = max(1, min(int(index or 0) or len(places) + 1, len(places) + 1))
        elif not 1 <= index <= len(places) or gameedit.stamp(text[slice(*places[index - 1])]) != base:
            return {"moved": True}
        marks = _marks(app, kind)
        if marks:
            text = _book_with_ids(text, cards, marks)
            places = gameedit.spans(text)
        before = _Before(app, kind, cards)

        if what in ("new", "insert"):
            if what == "new":
                like = gameedit.read(text[slice(*places[0])]).headers if places and not _side(app, name) else None
                raw = _new_game(kind, op, like, _side(app, name) or "White")
            else:
                raw = str(op.get("text") or "")
                gameedit.read(raw)
            text = insert(text, index, raw)
            cards = _at(cards, index, 0, _parse(app, kind, name, raw, index, used=[c.id for c in cards]))
        elif what in ("remove", "move"):
            start, end = places[index - 1]
            raw, moved = text[start:end], [copy.copy(c) for c in cards if c.game_index == index]
            text, cards = text[:start] + text[end:], _at(cards, index, 1, None)
            if what == "move":
                index = max(1, min(int(op.get("to") or 1), len(places)))
                text, cards = insert(text, index, raw), _at(cards, index, 0, moved)
            else:
                index = min(index, len(places) - 1)
        else:
            raw = text[slice(*places[index - 1])]
            text, raw, path = gameedit.edit_text(text, index, gameedit.stamp(raw), "", op, marks)
            others = [c.id for c in cards if c.game_index != index]
            cards = _at(cards, index, 1, _parse(app, kind, name, raw, index, used=others))

        app.library.change(kind, name, text)
        effect = _keep(app, kind, name, cards, counts, before, len(gameedit.spans(text)))
        out = {"path": path, "effect": effect}
        if kind in ("exercise", "repertoire"):
            return {**_book_out(app, kind, name, text, cards), **_game_out(app, kind, name, text, cards, index), **out}
        here = next((c.id for c in cards if c.game_index == index), "")
        return {"games": [app._serialize_game_row(g) for g in cards], "id": here, **out}


class _Before:
    """What a book's cards were before a change, to see what became of them."""

    def __init__(self, app, kind, cards):
        self.ids = {c.id for c in cards}
        self.paths = {c.id: repertoire.line_path_key(c) for c in cards} if kind == "repertoire" else {}
        progress = app.rep_progress if kind == "repertoire" else app.progress
        self.started = set() if kind in ("game", "mine") else {i for i in self.ids if progress.has_progress(i)}


def _keep(app, kind, name, cards, counts, before, game_count):
    """Put a book's changed cards in place, and note them for the next start. Returns what became of them."""
    label = counts.get("display_name") or name
    if kind == "repertoire":
        repertoire.number_lines(cards)
    for i, card in enumerate(cards):
        card.db_label = label
        if kind == "exercise":
            card.order_index = i
        if kind in ("exercise", "repertoire") and card.id not in before.ids:
            card.is_new = True
    order = {d["name"]: i for i, d in enumerate(app._known_books(kind)[0])}

    def merged(everything):
        if counts.get("off"):
            return everything
        return sorted([c for c in everything if c.db_name != name] + cards,
                      key=lambda c: order.get(c.db_name, len(order)))   # stable: each book in its own order

    moved, paths = [], {}
    if kind == "exercise":
        app.exercises = merged(app.exercises)
        app.exercises_by_id = {e.id: e for e in app.exercises}
        counts["exercise_count"] = len(cards)
    elif kind == "repertoire":
        app.openings = merged(app.openings)
        app.openings_by_id = {ln.id: ln for ln in app.openings}
        app._rep_index = None
        app._openings_gen += 1
        counts["line_count"] = len(cards)
        paths = {c.id: repertoire.line_path_key(c) for c in cards}
        if paths != before.paths:
            moved = app._carry_over_opening_progress({name: {"old": before.paths, "new": paths}})
    else:
        mine = [g for g in app.games if g.mine]
        rest = [g for g in app.games if not g.mine]
        for g in cards:
            g.mine = kind == "mine"
        app.games = [*rest, *merged(mine)] if kind == "mine" else [*merged(rest), *mine]
        app.games_by_id = {g.id: g for g in app.games}
        if kind == "mine":
            games.mark_my_sides([g for g in app.games if g.mine], str(app.cfg.get("lichess_username") or ""))
        app._games_gen += 1
        counts["comment_count"] = sum(g.comment_count for g in cards)
    counts["game_count"] = len(cards) if kind in ("game", "mine") else game_count
    app.mistakes_stale = True   # which mistakes get a card depends on your books
    state_path = {"exercise": app.sync_state_path, "repertoire": app.rep_sync_state_path,
                  "game": app.games_sync_state_path, "mine": app.my_games_sync_state_path}[kind]
    books.note_change(state_path, name, [c.id for c in cards], game_count,
                      **({"line_paths": paths} if kind == "repertoire" else {}))
    now = {c.id for c in cards}
    lost = before.started - now - {m["from"] for m in moved}
    return {"more": len(now) - len(before.ids), "kept": len(moved), "lost_started": len(lost)}
