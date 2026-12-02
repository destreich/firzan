"""Leitner-style spaced repetition scheduling and progress tracking.

Adapted from pgn-tools' drills.Progress:
- Solving a drill moves it up one level: intervals are 1, 3, 7, 14, 30, 60, 120 days.
- Solving a brand-new drill without a hint starts it at 3 days (level 1); with a hint, 1 day (level 0).
- Failing (or revealing the answer before solving) drops it to relearning (-1): due in 10 minutes.
- Solving with a hint, or early (before due), keeps the current level (>= 0) and resets the wait.
"""
import json
import random
import time

import common

INTERVALS = [1, 3, 7, 14, 30, 60, 120]   # days until next review, one per level
RELEARN_MINUTES = 10                      # failed drill returns this soon in the same session
NEW_PER_DAY = 15                          # suggested daily cap of new drills
DAY = 86400

ORDERS = {
    "review": "Due for review",
    "book": "Book order",
    "newest_added": "Newly added first",
    "random": "Random",
}


def _day(ts):
    return time.strftime("%Y-%m-%d", time.localtime(ts))


def format_due(due, now=None):
    """When an exercise is next due: 'new', 'now', '10 min', '5 h', '3 d'."""
    if due is None:
        return "new"
    wait = due - (time.time() if now is None else now)
    if wait <= 0:
        return "now"
    if wait < 3600:
        return f"{max(1, round(wait / 60))} min"
    if wait < DAY:
        return f"{round(wait / 3600)} h"
    return f"{round(wait / DAY)} d"


class Progress:
    """Per-exercise attempts, results, and spaced-repetition schedule saved as JSON."""

    def __init__(self, path=None):
        self.path = path or common.PROGRESS_PATH
        try:
            with open(self.path, encoding="utf-8") as f:
                self.data = json.load(f)
        except (OSError, ValueError):
            self.data = {}
        if not isinstance(self.data, dict):
            self.data = {}

    def _schedule(self, ex_id):
        """Return (level, due) for an exercise; (None, None) if never tried. -1 = relearning."""
        entry = self.data.get(ex_id)
        if not entry or "last" not in entry:
            return None, None
        if "level" in entry and "due" in entry:
            return entry["level"], entry["due"]
        seen = entry.get("seen", 0)
        if entry.get("last") == "solved":
            return 0, seen + INTERVALS[0] * DAY
        return -1, seen + RELEARN_MINUTES * 60

    def record(self, ex_id, solved, hinted=False, now=None):
        now = time.time() if now is None else now
        level, due = self._schedule(ex_id)
        entry = self.data.setdefault(ex_id, {"attempts": 0, "solved": 0, "first": now})
        entry.setdefault("first", entry.get("seen", now))
        if not solved:
            level, due = -1, now + RELEARN_MINUTES * 60
        else:
            if level is None:
                level = 0 if hinted else 1
            elif hinted or due > now:
                level = max(level, 0)
            else:
                level = min(level + 1, len(INTERVALS) - 1)
            due = now + INTERVALS[level] * DAY
        entry["attempts"] = entry.get("attempts", 0) + 1
        entry["solved"] = entry.get("solved", 0) + int(bool(solved))
        entry.update(last="solved" if solved else "failed", seen=now, level=level, due=due)
        self.save()
        return level, due

    def retire(self, ex_id, now=None):
        now = time.time() if now is None else now
        entry = self.data.setdefault(ex_id, {"attempts": 0, "solved": 0, "first": now})
        entry["retired"] = True
        self.save()

    def unretire(self, ex_id):
        entry = self.data.get(ex_id)
        if entry and entry.pop("retired", None):
            self.save()
            return True
        return False

    def reset(self, ex_id):
        if ex_id in self.data:
            del self.data[ex_id]
            self.save()
            return True
        return False

    def status(self, ex_id):
        """None (never tried), 'solved', or 'failed'."""
        return self.data.get(ex_id, {}).get("last")

    def due(self, ex_id):
        return self._schedule(ex_id)[1]

    def level(self, ex_id):
        return self._schedule(ex_id)[0]

    def attempts(self, ex_id):
        return self.data.get(ex_id, {}).get("attempts", 0)

    def state(self, ex_id, now=None):
        """'new', 'due', 'later', or 'retired'."""
        if self.data.get(ex_id, {}).get("retired"):
            return "retired"
        due = self.due(ex_id)
        if due is None:
            return "new"
        return "due" if due <= (time.time() if now is None else now) else "later"

    def new_today(self, now=None):
        today = _day(time.time() if now is None else now)
        return sum(
            1 for e in self.data.values()
            if "first" in e and e.get("attempts") and _day(e["first"]) == today
        )

    def summary(self, exercises, now=None, new_per_day=NEW_PER_DAY):
        now = time.time() if now is None else now
        tried = [e for e in exercises if self.status(e.id)]
        solved = [e for e in tried if self.status(e.id) == "solved"]
        states = [self.state(e.id, now) for e in exercises]
        later = [self.due(e.id) for e, s in zip(exercises, states) if s == "later"]
        new_count = states.count("new")
        mastered = sum(1 for e in exercises if (self.level(e.id) or -2) >= 3)
        return {
            "total": len(exercises),
            "tried": len(tried),
            "solved": len(solved),
            "due": states.count("due"),
            "new": new_count,
            "new_left": min(new_count, max(0, new_per_day - self.new_today(now))),
            "later": states.count("later"),
            "retired": states.count("retired"),
            "mastered": mastered,
            "next_due": min(later) if later else None,
        }

    def save(self):
        common.atomic_write_json(self.path, self.data)


def review_queue(exercises, progress, now=None):
    """Spaced-repetition order: due (most overdue first), then new (newly added first, then book order),
    then later (soonest due first), then retired."""
    now = time.time() if now is None else now
    groups = {"due": [], "new": [], "later": [], "retired": []}
    for ex in exercises:
        groups[progress.state(ex.id, now)].append(ex)
    for key in ("due", "later"):
        groups[key].sort(key=lambda e: progress.due(e.id))
    groups["new"].sort(key=lambda e: (0 if e.is_new else 1, e.db_name.casefold(), e.order_index))
    return groups["due"] + groups["new"] + groups["later"] + groups["retired"]


def order_exercises(exercises, order, progress, seed=None, now=None):
    items = list(exercises)
    if order == "book":
        return sorted(items, key=lambda e: (e.db_name.casefold(), e.order_index))
    if order == "newest_added":
        return sorted(items, key=lambda e: (0 if e.is_new else 1, e.db_name.casefold(), e.order_index))
    if order == "random":
        random.Random(seed).shuffle(items)
        return items
    return review_queue(items, progress, now=now)
