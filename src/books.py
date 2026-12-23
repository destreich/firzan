"""Reading the library's books, when the app starts and when one changes, and noticing what is new.

For each kind of book a small file remembers which cards every book had the last time. So a card that
wasn't there before is marked as new, and a repertoire line that was edited can keep its progress.
"""
import json
import os
import time

import common
import exercises as ex_mod
import games as games_mod
import repertoire as rep_mod
import settings as settings_mod

MAX_REPORTED_ISSUES = 5  # Per book: how many unreadable games to describe individually


class Seen:
    """What each book had when it was last read."""

    def __init__(self, path):
        self.path = path
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
            self.books = data.get("dbs", {}) if isinstance(data, dict) else {}
        except (OSError, ValueError):
            self.books = {}

    def get(self, name):
        return self.books.get(name)

    def update(self, name, card_ids, game_count, **extra):
        self.books[name] = {
            **extra,
            "read": time.time(),
            "exercise_ids": list(card_ids),
            "game_count": int(game_count),
            "exercise_count": len(card_ids),
        }

    def save(self):
        common.atomic_write_json(self.path, {"dbs": self.books})


def note_change(path, name, ids, game_count, **extra):
    """A book was changed in the app: the next time it's read, that starts from what it has now."""
    seen = Seen(path)
    seen.update(name, ids, game_count, **extra)
    seen.save()


def _parse(kind, path, name, issues, marker_pattern, side):
    if kind == "exercise":
        return ex_mod.load_pgn_file(
            path, db_name=name, marker_pattern=marker_pattern or settings_mod.DEFAULT_MARKER_PATTERN, issues=issues)
    if kind == "repertoire":
        return rep_mod.load_repertoire_pgn_file(path, db_name=name, issues=issues, side=side)
    return games_mod.load_games_pgn_file(path, db_name=name, issues=issues)


def load(library, kind, books, seen_path, marker_pattern=None, off=()):
    """Read the books of a kind (as Library.list has them). Returns a dict:

    cards: the exercises, opening lines or games of all of them
    stats: {name: the book's counts and which of its games have unreadable moves}
    errors: [(name, what went wrong)]
    line_history: of a repertoire, {name: {"old": {line id: path}, "new": {...}}}, so that a line keeps
        its progress when its moves, and so its id, were changed

    off: names of books that aren't drilled. They have their counts, but no cards here.
    """
    seen = Seen(seen_path)
    count_key = "line_count" if kind == "repertoire" else "exercise_count"
    cards, stats, errors, line_history = [], {}, [], {}
    for book in books:
        name, path = book["name"], library.path(kind, book["name"])
        before = seen.get(name)
        base = {"name": name, "display_name": book["display_name"], "off": name in off}
        try:
            if name in off and before and os.path.getmtime(path) <= (before.get("read") or 0):
                # A book that is off is read only when its file has changed
                stats[name] = {**base, "game_count": before.get("game_count", 0),
                               count_key: before.get("exercise_count", 0), "added_count": 0}
                continue
            issues = []
            side = (library.get(kind, name) or {}).get("side") or ""
            found, game_count = _parse(kind, path, name, issues, marker_pattern, side)
        except FileNotFoundError:
            errors.append((name, f"Its file is gone: {path}"))
            continue
        except Exception as exc:  # noqa: BLE001 - one bad file mustn't keep the other books away
            errors.append((name, f"It can't be read: {exc}"))
            continue

        added = 0
        known = set(before.get("exercise_ids") or ()) if before else None
        for card in found:
            card.db_label = book["display_name"]
            if known is not None and kind in ("exercise", "repertoire") and card.id not in known:
                card.is_new = True
                added += 1
        extra = {}
        if kind == "repertoire":
            extra["line_paths"] = {ln.id: rep_mod.line_path_key(ln) for ln in found}
            line_history[name] = {"old": dict((before or {}).get("line_paths") or {}), "new": extra["line_paths"]}
        seen.update(name, [c.id for c in found], game_count, **extra)
        stats[name] = {
            **base, "game_count": game_count, "added_count": added,
            "parse_issue_count": len(issues), "parse_issues": issues[:MAX_REPORTED_ISSUES],
        }
        if kind in ("exercise", "repertoire"):
            stats[name][count_key] = len(found)
        else:
            stats[name].update(game_count=len(found), comment_count=sum(g.comment_count for g in found))
        if name not in off:
            cards.extend(found)
    if books:
        seen.save()
    return {"cards": cards, "stats": stats, "errors": errors, "line_history": line_history}
