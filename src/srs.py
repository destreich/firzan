"""FSRS-5 spaced repetition scheduling and progress tracking.

Implements the Free Spaced Repetition Scheduler (FSRS-5) in pure Python with zero external
dependencies, plus seamless automatic migration from legacy Leitner entries in
data/drill_progress.json.

Automatic chess-drill rating mapping:
    - Miss (wrong move 1 or Show answer) -> Rating 1 (Again): graceful stability drop + relearn
    - Solved with a hint                 -> Rating 2 (Hard)
    - Solved cleanly                     -> Rating 3 (Good)
    - Rating 4 (Easy) is also supported by the scheduler.
"""
import copy
import datetime
import json
import math
import os
import random
import time

import common

# Official FSRS-5 default parameters (w0..w18)
DEFAULT_FSRS_WEIGHTS = (
    0.40255, 1.18385, 3.173, 15.69105,     # w0..w3: initial stability (Again, Hard, Good, Easy)
    7.1949, 0.5345, 1.4604, 0.0046,        # w4..w7: initial difficulty & mean reversion
    1.54575, 0.1192, 1.01925,              # w8..w10: stability increase on recall
    1.9395, 0.11, 0.29605, 2.2698,         # w11..w14: stability after lapse (Again)
    0.2315, 2.9898,                        # w15: hard penalty, w16: easy bonus
    0.51655, 0.6621,                       # w17..w18: short-term (same-day) stability update
)

FSRS_FACTOR = 19.0 / 81.0
FSRS_DECAY = -0.5

# Rating constants
AGAIN = 1
HARD = 2
GOOD = 3
EASY = 4

# Sane FSRS defaults
DEFAULT_RETENTION = 0.90
DEFAULT_MAX_INTERVAL = 365
DEFAULT_RELEARN_MINUTES = 10
DEFAULT_ENABLE_FUZZ = True
MASTERED_STABILITY_DAYS = 21.0

# Legacy Leitner intervals (retained solely for migrating pre-FSRS progress entries)
_LEGACY_INTERVALS = [1, 3, 7, 14, 30, 60, 120]

NEW_PER_DAY = 15
DAY = 86400

MAX_DAILY_BACKUPS = 10


def _day(ts):
    return time.strftime("%Y-%m-%d", time.localtime(ts))


def _clamp(val, lo, hi):
    return max(lo, min(hi, val))


def retrievability(elapsed_days, stability):
    """Probability of recall R(t, S) in [0, 1] after elapsed_days with given stability (days)."""
    if stability is None or stability <= 0:
        return 0.0
    t = max(0.0, float(elapsed_days))
    return (1.0 + FSRS_FACTOR * t / float(stability)) ** FSRS_DECAY


def next_interval(stability, retention=DEFAULT_RETENTION, max_interval=DEFAULT_MAX_INTERVAL):
    """Interval in days at which recall probability drops to `retention`."""
    r = _clamp(float(retention), 0.70, 0.99)
    raw = (float(stability) / FSRS_FACTOR) * ((r ** (1.0 / FSRS_DECAY)) - 1.0)
    return _clamp(raw, 1.0, float(max_interval))


def recent_trouble(ratings):
    """How much trouble a card has given lately, from its last few ratings: 2 for each Again, 1 for
    each Hard. Unlike FSRS difficulty, which Good leaves almost unchanged, it falls once you know it."""
    return sum(2 if r == AGAIN else 1 if r == HARD else 0 for r in ratings)


def recent_form(ratings):
    """'struggling', 'settling' or 'steady', from a studied card's last three ratings. Struggling:
    missed last time, or at least two of them Again or Hard. Steady: three, all Good or Easy."""
    last = ratings[-3:]
    rough = sum(r < GOOD for r in last)
    if last and (last[-1] == AGAIN or rough >= 2):
        return "struggling"
    return "steady" if len(last) == 3 and not rough else "settling"


def init_stability(rating, w=DEFAULT_FSRS_WEIGHTS):
    return max(0.1, float(w[rating - 1]))


def init_difficulty(rating, w=DEFAULT_FSRS_WEIGHTS):
    d = w[4] - math.exp(w[5] * (rating - 1)) + 1.0
    return _clamp(d, 1.0, 10.0)


def next_difficulty(d, rating, w=DEFAULT_FSRS_WEIGHTS):
    delta = -w[6] * (rating - 3)
    d_prime = d + delta * ((10.0 - d) / 9.0)
    d0_easy = init_difficulty(EASY, w)
    return _clamp(w[7] * d0_easy + (1.0 - w[7]) * d_prime, 1.0, 10.0)


def short_term_stability(s, rating, w=DEFAULT_FSRS_WEIGHTS):
    """FSRS-5 stability update for another review on the same study day."""
    s_new = s * math.exp(w[17] * (rating - 3 + w[18]))
    if rating == AGAIN:
        s_new = min(s_new, s)
    return max(0.1, s_new)


def next_recall_stability(d, s, r, rating, w=DEFAULT_FSRS_WEIGHTS):
    hard_penalty = w[15] if rating == HARD else 1.0
    easy_bonus = w[16] if rating == EASY else 1.0
    inc = (
        math.exp(w[8])
        * (11.0 - d)
        * (s ** (-w[9]))
        * (math.exp(w[10] * (1.0 - r)) - 1.0)
        * hard_penalty
        * easy_bonus
    )
    return max(0.1, s * (1.0 + inc))


def next_forget_stability(d, s, r, w=DEFAULT_FSRS_WEIGHTS):
    s_lapse = (
        w[11]
        * (d ** (-w[12]))
        * (((s + 1.0) ** w[13]) - 1.0)
        * math.exp(w[14] * (1.0 - r))
    )
    return max(0.1, min(s_lapse, s))


def _apply_fuzz(interval_days, max_interval, rng=None):
    """Apply gentle +/-5% fuzz on intervals >= 7 days so batches spread smoothly."""
    if interval_days < 7.0:
        return round(interval_days)
    r = rng if rng is not None else random
    delta = max(1.0, interval_days * 0.05)
    lo = max(2, int(round(interval_days - delta)))
    hi = min(int(max_interval), int(round(interval_days + delta)))
    if hi <= lo:
        return round(interval_days)
    return r.randint(lo, hi)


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


def format_stability(stability):
    """Compact stability readout: '3.2d', '18d', '4.1mo'."""
    if stability is None:
        return "—"
    s = float(stability)
    if s < 1.0:
        return f"{max(1, round(s * 24))}h"
    if s < 10.0:
        return f"{s:.1f}d"
    if s < 90.0:
        return f"{round(s)}d"
    return f"{s / 30.0:.1f}mo"


class Progress:
    """Per-exercise FSRS-5 memory state and review history persisted as JSON."""

    def __init__(
        self,
        path=None,
        retention=DEFAULT_RETENTION,
        max_interval=DEFAULT_MAX_INTERVAL,
        relearn_minutes=DEFAULT_RELEARN_MINUTES,
        enable_fuzz=DEFAULT_ENABLE_FUZZ,
        weights=DEFAULT_FSRS_WEIGHTS,
        log_path=None,
        kind="exercise",
    ):
        self.path = path or common.PROGRESS_PATH
        self.log_path = log_path or os.path.join(os.path.dirname(os.path.abspath(self.path)), "review_log.jsonl")
        self.kind = kind
        self.retention = _clamp(float(retention), 0.70, 0.98)
        self.max_interval = max(30, int(max_interval))
        self.relearn_minutes = max(1, int(relearn_minutes))
        self.enable_fuzz = bool(enable_fuzz)
        self.weights = tuple(weights)
        self.load_warning = None      # Human-readable note if the progress file had to be recovered
        self._save_blocked = False    # True if the on-disk file is unreadable and could not be set aside
        self.data = self._load()

    day_hour = None

    @staticmethod
    def study_date(ts, hour):
        return (datetime.datetime.fromtimestamp(ts) - datetime.timedelta(hours=hour)).date()

    def date(self, ts):
        return self.study_date(ts, self.day_hour or 0)

    @staticmethod
    def day_start(date, hour):
        return datetime.datetime.combine(date, datetime.time(hour)).timestamp()

    @classmethod
    def align_review(cls, entry, old_hour, new_hour):
        """Preserve the scheduled study date, leaving elapsed-minute retries alone."""
        if not entry or entry.get("last") != "solved" or entry.get("due") is None:
            return
        date = cls.study_date(entry["due"], old_hour)
        if entry.get("seen"):
            # A change across midnight can otherwise put a one-day review before its attempt.
            earliest = cls.study_date(entry["seen"], new_hour) + datetime.timedelta(days=1)
            date = max(date, earliest)
        entry["due"] = cls.day_start(date, new_hour)

    def day(self, ts):
        return self.date(ts).isoformat()

    def _load(self):
        """Load progress JSON; never silently discard an existing-but-unreadable file.

        A missing file is a fresh start. A file that exists but cannot be parsed is renamed to
        `<name>.corrupt-<timestamp>` and the newest valid daily backup is restored in its place,
        so the next save can never overwrite real progress with an almost-empty dict.
        """
        try:
            with open(self.path, encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                return raw
            reason = "did not contain a JSON object"
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as exc:
            reason = f"could not be read ({exc.__class__.__name__})"

        name = os.path.basename(self.path)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        quarantine = f"{self.path}.corrupt-{stamp}"
        try:
            os.replace(self.path, quarantine)
        except OSError:
            # Can't move it aside (e.g. locked): refuse to save so it is never overwritten.
            self._save_blocked = True
            self.load_warning = (
                f"{name} {reason} and could not be moved aside; progress saving is disabled "
                f"until the app is restarted."
            )
            return {}

        for backup in reversed(self.backup_files()):
            try:
                with open(backup, encoding="utf-8") as f:
                    raw = json.load(f)
            except (OSError, ValueError):
                continue
            if isinstance(raw, dict):
                common.atomic_write_json(self.path, raw)
                self.load_warning = (
                    f"{name} {reason}. It was saved as {os.path.basename(quarantine)} and progress "
                    f"was restored from backup {os.path.basename(backup)}."
                )
                return raw

        self.load_warning = (
            f"{name} {reason}. It was saved as {os.path.basename(quarantine)}; no valid backup "
            f"was found, so progress starts empty."
        )
        return {}

    def configure(self, retention=None, max_interval=None, relearn_minutes=None, enable_fuzz=None):
        """Update live FSRS scheduling parameters (used when Settings change)."""
        if retention is not None:
            self.retention = _clamp(float(retention), 0.70, 0.98)
        if max_interval is not None:
            self.max_interval = max(30, int(max_interval))
        if relearn_minutes is not None:
            self.relearn_minutes = max(1, int(relearn_minutes))
        if enable_fuzz is not None:
            self.enable_fuzz = bool(enable_fuzz)

    def _memory(self, ex_id):
        """Return (stability, difficulty, due, seen) or (None, None, None, None) if new.

        Transparently migrates legacy Leitner entries on read.
        """
        entry = self.data.get(ex_id)
        if not entry or "last" not in entry:
            return None, None, None, None

        seen = entry.get("seen", 0)
        due = entry.get("due")

        if "stability" in entry and "difficulty" in entry:
            return float(entry["stability"]), float(entry["difficulty"]), due, seen

        # Legacy Leitner migration: derive sensible starting (stability, difficulty)
        lvl = entry.get("level")
        if lvl is not None and lvl >= 0:
            s = float(_LEGACY_INTERVALS[min(int(lvl), len(_LEGACY_INTERVALS) - 1)])
            d = 5.0
        elif entry.get("last") == "solved":
            s = 1.0
            d = 5.0
        else:
            s = 0.5
            d = 6.5

        if due is None:
            due = seen + (s * DAY if entry.get("last") == "solved" else self.relearn_minutes * 60)
        return s, d, due, seen

    def record(self, ex_id, solved=True, hinted=False, rating=None, now=None, rng=None):
        """Record a review using FSRS-5.

        Returns (stability, difficulty, due).
        """
        now = time.time() if now is None else now
        if rating is None:
            if not solved:
                rating = AGAIN
            elif hinted:
                rating = HARD
            else:
                rating = GOOD
        rating = int(_clamp(rating, AGAIN, EASY))
        passed = rating >= HARD

        s, d, _prev_due, seen = self._memory(ex_id)
        entry = self.data.setdefault(ex_id, {"attempts": 0, "solved": 0, "lapses": 0, "first": now})
        entry.setdefault("first", entry.get("seen", now))
        entry.setdefault("lapses", 0)

        w = self.weights
        elapsed_days = 0.0
        if s is None or d is None:
            # Brand-new card
            s_new = init_stability(rating, w)
            d_new = init_difficulty(rating, w)
        else:
            elapsed_days = max(0.0, (now - (seen or now)) / DAY)
            d_new = next_difficulty(d, rating, w)
            # As Anki does, by the study day rather than after 24 hours: the due dates go by it too, and
            # remembering something overnight says more than repeating it
            if self.date(now) <= self.date(seen or now):
                s_new = short_term_stability(s, rating, w)
            else:
                r = retrievability(elapsed_days, s)
                if rating == AGAIN:
                    s_new = next_forget_stability(d, s, r, w)
                else:
                    s_new = next_recall_stability(d, s, r, rating, w)

        if rating == AGAIN:
            due = now + self.relearn_minutes * 60
            entry["lapses"] = entry.get("lapses", 0) + 1
            interval_days = self.relearn_minutes / 1440.0
        else:
            raw_ivl = next_interval(s_new, self.retention, self.max_interval)
            if self.enable_fuzz:
                interval_days = float(_apply_fuzz(raw_ivl, self.max_interval, rng=rng))
            else:
                interval_days = float(max(1, min(self.max_interval, round(raw_ivl))))
            due = now + interval_days * DAY
            if self.day_hour is not None:
                date = self.date(now) + datetime.timedelta(days=interval_days)
                due = self.day_start(date, self.day_hour)

        entry["attempts"] = entry.get("attempts", 0) + 1
        entry["solved"] = entry.get("solved", 0) + int(passed)
        entry.update(
            algo="fsrs5",
            last="solved" if passed else "failed",
            last_rating=rating,
            seen=now,
            due=due,
            stability=round(s_new, 4),
            difficulty=round(d_new, 4),
            interval=round(interval_days, 4),
        )
        # Drop legacy Leitner level field once migrated to FSRS
        entry.pop("level", None)
        self.save()
        self._append_review_log({
            "ts": round(now, 3),
            "day": self.day(now),
            "kind": self.kind,
            "id": ex_id,
            "rating": rating,
            "passed": bool(passed),
            "elapsed_days": round(elapsed_days, 4),
            "stability": round(s_new, 4),
            "difficulty": round(d_new, 4),
            "interval": round(interval_days, 4),
        })
        return s_new, d_new, due

    def retire(self, ex_id, now=None):
        now = time.time() if now is None else now
        entry = self.data.setdefault(ex_id, {"attempts": 0, "solved": 0, "lapses": 0, "first": now})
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

    def snapshot(self, ex_id):
        """Return a deep copy of an exercise's stored SRS dict (or None if not yet present)."""
        entry = self.data.get(ex_id)
        return copy.deepcopy(entry) if entry is not None else None

    def restore(self, ex_id, snap):
        """Restore a prior snapshot (used for one-click mouse-slip undo)."""
        if snap is None:
            self.data.pop(ex_id, None)
        else:
            self.data[ex_id] = copy.deepcopy(snap)
        self.save()

    def has_progress(self, ex_id):
        """True if ex_id holds anything worth keeping (reviews or a retired flag)."""
        entry = self.data.get(ex_id)
        return bool(entry) and bool(entry.get("attempts") or entry.get("retired"))

    def migrate(self, mapping):
        """Move progress entries {old_id: new_id} in one step (safe for ID chains and swaps)."""
        mapping = {o: n for o, n in (mapping or {}).items() if o in self.data and o != n}
        if not mapping:
            return 0
        moving = {old: self.data.pop(old) for old in mapping}
        for old, new in mapping.items():
            entry = moving[old]
            entry["migrated_from"] = old
            self.data[new] = entry
        self.save()
        return len(mapping)

    def status(self, ex_id):
        """None (never tried), 'solved', or 'failed'."""
        return self.data.get(ex_id, {}).get("last")

    def due(self, ex_id):
        return self._memory(ex_id)[2]

    def stability(self, ex_id):
        return self._memory(ex_id)[0]

    def difficulty(self, ex_id):
        return self._memory(ex_id)[1]

    def current_retrievability(self, ex_id, now=None):
        s, _d, _due, seen = self._memory(ex_id)
        if s is None or not seen:
            return None
        now = time.time() if now is None else now
        elapsed = max(0.0, (now - seen) / DAY)
        return retrievability(elapsed, s)

    def lapses(self, ex_id):
        return self.data.get(ex_id, {}).get("lapses", 0)

    def attempts(self, ex_id):
        return self.data.get(ex_id, {}).get("attempts", 0)

    def solved_count(self, ex_id):
        return self.data.get(ex_id, {}).get("solved", 0)

    def is_leech(self, ex_id):
        """True if an exercise has repeated lapses or high FSRS difficulty."""
        if not self.status(ex_id):
            return False
        if self.lapses(ex_id) >= 2:
            return True
        d = self.difficulty(ex_id)
        return d is not None and d >= 8.2 and self.lapses(ex_id) >= 1

    def is_mastered(self, ex_id):
        s = self.stability(ex_id)
        return s is not None and s >= MASTERED_STABILITY_DAYS and self.status(ex_id) == "solved"

    def state(self, ex_id, now=None):
        """'new', 'due', 'later', or 'retired'."""
        if self.data.get(ex_id, {}).get("retired"):
            return "retired"
        due = self.due(ex_id)
        if due is None:
            return "new"
        return "due" if due <= (time.time() if now is None else now) else "later"

    def new_today(self, now=None):
        today = self.day(time.time() if now is None else now)
        return sum(
            1 for e in self.data.values()
            if "first" in e and e.get("attempts") and self.day(e["first"]) == today
        )

    def reviewed_today(self, exercises=None, now=None):
        """Distinct non-retired items solved today (both due reviews and new cards)."""
        today = self.day(time.time() if now is None else now)
        entries = self.data.values() if exercises is None else (self.data.get(e.id) for e in exercises)
        return sum(
            1 for e in entries
            if e and not e.get("retired") and e.get("last") == "solved"
            and e.get("seen") and self.day(e["seen"]) == today
        )

    def summary(self, exercises, now=None, new_per_day=NEW_PER_DAY):
        now = time.time() if now is None else now
        tried = [e for e in exercises if self.status(e.id)]
        solved = [e for e in tried if self.status(e.id) == "solved"]
        states = [self.state(e.id, now) for e in exercises]
        later = [self.due(e.id) for e, s in zip(exercises, states, strict=True) if s == "later"]
        new_count = states.count("new")
        mastered = sum(1 for e in exercises if self.is_mastered(e.id))
        return {
            "total": len(exercises),
            "tried": len(tried),
            "solved": len(solved),
            "due": states.count("due"),
            "new": new_count,
            "new_left": min(new_count, max(0, new_per_day - self.new_today(now))),
            "reviewed_today": self.reviewed_today(exercises, now),
            "later": states.count("later"),
            "retired": states.count("retired"),
            "mastered": mastered,
            "next_due": min(later) if later else None,
        }

    def forecast(self, exercises, days=21, now=None):
        """Return a multi-day review due forecast bucketed by local calendar day."""
        now = time.time() if now is None else now
        start = self.date(now)
        counts = [0] * days
        for ex in exercises:
            due = self.due(ex.id)
            if due is None or self.data.get(ex.id, {}).get("retired"):
                continue
            offset = max(0, (self.date(due) - start).days)
            if offset < days:
                counts[offset] += 1
        out = []
        for idx in range(days):
            d_lt = (start + datetime.timedelta(days=idx)).timetuple()
            if idx == 0:
                label = "Today"
            elif idx == 1:
                label = "Tmrw"
            else:
                label = time.strftime("%a %d", d_lt).lstrip("0")
            out.append({
                "day_offset": idx,
                "date": time.strftime("%Y-%m-%d", d_lt),
                "label": label,
                "count": counts[idx],
            })
        return out

    def book_stats(self, exercises, now=None):
        """Return per-book mastery, accuracy, and average FSRS stability/difficulty metrics."""
        now = time.time() if now is None else now
        by_db = {}
        order = []
        for ex in exercises:
            if ex.db_name not in by_db:
                by_db[ex.db_name] = {"label": ex.db_label, "items": []}
                order.append(ex.db_name)
            by_db[ex.db_name]["items"].append(ex)

        rows = []
        for db_name in order:
            items = by_db[db_name]["items"]
            tried = 0
            solved = 0
            mastered = 0
            due = 0
            new_cnt = 0
            attempts = 0
            passed = 0
            lapses = 0
            stabs = []
            diffs = []
            for ex in items:
                st = self.state(ex.id, now)
                if st == "due":
                    due += 1
                elif st == "new":
                    new_cnt += 1
                status = self.status(ex.id)
                if status:
                    tried += 1
                    if status == "solved":
                        solved += 1
                    if self.is_mastered(ex.id):
                        mastered += 1
                    s = self.stability(ex.id)
                    d = self.difficulty(ex.id)
                    if s is not None:
                        stabs.append(s)
                    if d is not None:
                        diffs.append(d)
                attempts += self.attempts(ex.id)
                passed += self.solved_count(ex.id)
                lapses += self.lapses(ex.id)
            rows.append({
                "db_name": db_name,
                "db_label": by_db[db_name]["label"],
                "total": len(items),
                "tried": tried,
                "solved": solved,
                "mastered": mastered,
                "due": due,
                "new": new_cnt,
                "attempts": attempts,
                "passed": passed,
                "lapses": lapses,
                "accuracy": round(100.0 * passed / attempts, 1) if attempts > 0 else None,
                "avg_stability": round(sum(stabs) / len(stabs), 1) if stabs else None,
                "avg_stability_text": format_stability(sum(stabs) / len(stabs)) if stabs else "—",
                "avg_difficulty": round(sum(diffs) / len(diffs), 1) if diffs else None,
            })
        return rows

    def chapter_stats(self, lines, now=None):
        """Return per-chapter mastery, accuracy, and average FSRS metrics for OpeningLines."""
        now = time.time() if now is None else now
        by_key = {}
        order = []
        for ln in lines:
            key = (ln.side, ln.chapter)
            if key not in by_key:
                by_key[key] = {
                    "side": ln.side, "chapter": ln.chapter, "db_name": ln.db_name, "db_label": ln.db_label, "items": [],
                }
                order.append(key)
            by_key[key]["items"].append(ln)

        rows = []
        for key in order:
            meta = by_key[key]
            items = meta["items"]
            tried = solved = mastered = due = new_cnt = attempts = passed = lapses = 0
            stabs = []
            diffs = []
            for ln in items:
                st = self.state(ln.id, now)
                if st == "due":
                    due += 1
                elif st == "new":
                    new_cnt += 1
                status = self.status(ln.id)
                if status:
                    tried += 1
                    if status == "solved":
                        solved += 1
                    if self.is_mastered(ln.id):
                        mastered += 1
                    s = self.stability(ln.id)
                    d = self.difficulty(ln.id)
                    if s is not None:
                        stabs.append(s)
                    if d is not None:
                        diffs.append(d)
                attempts += self.attempts(ln.id)
                passed += self.solved_count(ln.id)
                lapses += self.lapses(ln.id)
            rows.append({
                "kind": "opening_chapter",
                "side": meta["side"],
                "chapter": meta["chapter"],
                "db_name": meta["db_name"],
                "db_label": meta["db_label"],
                "total": len(items),
                "tried": tried,
                "solved": solved,
                "mastered": mastered,
                "due": due,
                "new": new_cnt,
                "attempts": attempts,
                "passed": passed,
                "lapses": lapses,
                "accuracy": round(100.0 * passed / attempts, 1) if attempts > 0 else None,
                "avg_stability": round(sum(stabs) / len(stabs), 1) if stabs else None,
                "avg_stability_text": format_stability(sum(stabs) / len(stabs)) if stabs else "—",
                "avg_difficulty": round(sum(diffs) / len(diffs), 1) if diffs else None,
            })
        return rows

    def _backup_dir(self):
        return os.path.join(os.path.dirname(os.path.abspath(self.path)), "backups")

    def _backup_prefix(self):
        stem = os.path.splitext(os.path.basename(self.path))[0]
        return f"{stem}_"

    def backup_files(self):
        bdir = self._backup_dir()
        if not os.path.isdir(bdir):
            return []
        prefix = self._backup_prefix()
        files = [
            os.path.join(bdir, f)
            for f in os.listdir(bdir)
            if f.startswith(prefix) and f.endswith(".json")
        ]
        files.sort()
        return files

    def _maybe_backup(self, now=None):
        """Maintain rolling daily snapshots of this progress file (up to MAX_DAILY_BACKUPS)."""
        if not self.data:
            return
        try:
            today = self.day(time.time() if now is None else now)
            bdir = self._backup_dir()
            os.makedirs(bdir, exist_ok=True)
            target = os.path.join(bdir, f"{self._backup_prefix()}{today}.json")
            if not os.path.exists(target):
                common.atomic_write_json(target, self.data)
            files = self.backup_files()
            if len(files) > MAX_DAILY_BACKUPS:
                for old in files[: len(files) - MAX_DAILY_BACKUPS]:
                    try:
                        os.remove(old)
                    except OSError:
                        pass
        except OSError:
            pass

    def save(self):
        if self._save_blocked:
            raise OSError(
                f"Refusing to overwrite unreadable progress file {self.path}; restart the app after fixing it."
            )
        if hasattr(self, "ledger"):
            return self.ledger.flush()
        common.atomic_write_json(self.path, self.data)
        self._maybe_backup()

    def _append_review_log(self, event):
        if hasattr(self, "ledger"):
            return self.ledger.append(event)
        try:
            common.ensure_parent_dir(self.log_path)
            with open(self.log_path, "a", encoding="utf-8") as f:
                f.write(json.dumps(event, separators=(",", ":")) + "\n")
        except OSError:
            pass

    def undo_last_log(self, ex_id):
        """Remove the trailing review_log.jsonl entry if it belongs to ex_id (mouse-slip undo)."""
        if hasattr(self, "ledger"):
            return self.ledger.undo(ex_id)
        if not os.path.isfile(self.log_path):
            return False
        try:
            with open(self.log_path, encoding="utf-8") as f:
                lines = [ln for ln in f.read().splitlines() if ln.strip()]
            if not lines:
                return False
            last = json.loads(lines[-1])
            if last.get("id") != ex_id:
                return False
            lines.pop()
            tmp = self.log_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                for ln in lines:
                    f.write(ln + "\n")
            os.replace(tmp, self.log_path)
            return True
        except (OSError, ValueError):
            return False

    def read_review_log(self):
        """Read all recorded review events from review_log.jsonl."""
        if hasattr(self, "ledger"):
            return list(self.ledger.events)
        if not os.path.isfile(self.log_path):
            return []
        events = []
        try:
            with open(self.log_path, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                        if isinstance(obj, dict):
                            events.append(obj)
                    except ValueError:
                        continue
        except OSError:
            return []
        return events

    def activity_calendar(self, weeks=18, now=None, kind=None, extra_progress=None, games_by_day=None):
        """Build study streak metrics and a Sunday-to-Saturday activity heatmap grid.

        kind: None (all), 'exercise', 'opening', or 'game' (finished guess-the-move games only).
        extra_progress: optional list of other Progress stores to merge legacy pre-log dates from.
        games_by_day: {day: finished guess-the-move games}, each counting 1 (with kind None or
        'game'). They count toward the heatmap and streaks, never the review pass rate.
        """
        import datetime

        now = time.time() if now is None else now
        today_dt = self.date(now)
        today_str = today_dt.isoformat()

        counts_by_day = {}
        ex_by_day = {}
        op_by_day = {}
        logged_pairs = set()
        recent_cutoff = (today_dt - datetime.timedelta(days=6)).isoformat()
        prev_cutoff = (today_dt - datetime.timedelta(days=13)).isoformat()
        recent_7d_logged = 0
        recent_7d_passed = 0
        prev_7d_logged = 0
        prev_7d_passed = 0
        logged_by_day = {}
        passed_by_day = {}

        gm_by_day = {}
        if kind in (None, "game"):
            for d_str, n in (games_by_day or {}).items():
                if n > 0:
                    gm_by_day[d_str] = n
                    counts_by_day[d_str] = counts_by_day.get(d_str, 0) + n

        for ev in ([] if kind == "game" else self.read_review_log()):
            ev_kind = ev.get("kind") or "exercise"
            if kind is not None and ev_kind != kind:
                continue
            d_str = self.day(ev["ts"]) if ev.get("ts") else ev.get("day")
            if not d_str:
                continue
            counts_by_day[d_str] = counts_by_day.get(d_str, 0) + 1
            if ev_kind == "opening":
                op_by_day[d_str] = op_by_day.get(d_str, 0) + 1
            else:
                ex_by_day[d_str] = ex_by_day.get(d_str, 0) + 1
            if prev_cutoff <= d_str <= today_str:
                logged_by_day[d_str] = logged_by_day.get(d_str, 0) + 1
                if ev.get("passed"):
                    passed_by_day[d_str] = passed_by_day.get(d_str, 0) + 1
                if d_str >= recent_cutoff:
                    recent_7d_logged += 1
                    if ev.get("passed"):
                        recent_7d_passed += 1
                else:
                    prev_7d_logged += 1
                    if ev.get("passed"):
                        prev_7d_passed += 1
            if ev.get("id"):
                logged_pairs.add((d_str, ev["id"]))

        # Merge pre-log legacy reviews without double-counting
        stores = [] if kind == "game" else [self] + list(extra_progress or ())
        for store in stores:
            if kind is not None and store.kind != kind:
                continue
            for ex_id, entry in store.data.items():
                if not isinstance(entry, dict) or not entry.get("attempts"):
                    continue
                seen_ts = entry.get("seen")
                if not seen_ts:
                    continue
                d_str = self.day(seen_ts)
                # A migrated entry's last review was logged under its previous ID
                if (d_str, ex_id) not in logged_pairs and (d_str, entry.get("migrated_from")) not in logged_pairs:
                    counts_by_day[d_str] = counts_by_day.get(d_str, 0) + 1
                    if store.kind == "opening":
                        op_by_day[d_str] = op_by_day.get(d_str, 0) + 1
                    else:
                        ex_by_day[d_str] = ex_by_day.get(d_str, 0) + 1

        # Compute current streak (active today, or yesterday if today not yet started) & longest streak
        active_dates = sorted(
            datetime.date.fromisoformat(d)
            for d, c in counts_by_day.items()
            if c > 0
        )
        active_set = set(active_dates)

        longest_streak = 0
        run = 0
        prev_d = None
        for d in active_dates:
            if prev_d is not None and (d - prev_d).days == 1:
                run += 1
            else:
                run = 1
            if run > longest_streak:
                longest_streak = run
            prev_d = d

        studied_today = today_dt in active_set
        cursor = today_dt if studied_today else (today_dt - datetime.timedelta(days=1))
        current_streak = 0
        while cursor in active_set:
            current_streak += 1
            cursor -= datetime.timedelta(days=1)

        # Build Sunday-aligned grid of `weeks` columns (Sun=0 .. Sat=6)
        today_sun_idx = (today_dt.weekday() + 1) % 7
        end_sat = today_dt + datetime.timedelta(days=(6 - today_sun_idx))
        start_sun = end_sat - datetime.timedelta(days=weeks * 7 - 1)

        cols = []
        month_spans = []
        for w_idx in range(weeks):
            col_start = start_sun + datetime.timedelta(days=w_idx * 7)
            wed = col_start + datetime.timedelta(days=3)
            wed_key = (wed.year, wed.month)
            if not month_spans or month_spans[-1]["_key"] != wed_key:
                month_spans.append({
                    "_key": wed_key,
                    "label": wed.strftime("%b"),
                    "start": w_idx,
                    "end": w_idx,
                })
            else:
                month_spans[-1]["end"] = w_idx
            days = []
            for dow in range(7):
                d = col_start + datetime.timedelta(days=dow)
                d_str = d.isoformat()
                future = d > today_dt
                cnt = 0 if future else counts_by_day.get(d_str, 0)
                days.append({
                    "date": d_str,
                    "count": cnt,
                    "ex_count": 0 if future else ex_by_day.get(d_str, 0),
                    "op_count": 0 if future else op_by_day.get(d_str, 0),
                    "gm_count": 0 if future else gm_by_day.get(d_str, 0),
                    "today": d_str == today_str,
                    "future": future,
                })
            cols.append({"month": wed.strftime("%b") if month_spans[-1]["start"] == w_idx else "", "days": days})

        spans_out = [{"label": sp["label"], "start": sp["start"], "end": sp["end"]} for sp in month_spans]

        # Build Anki-style discrete calendar month blocks spanning the requested window
        import calendar
        n_months = max(1, round(weeks / 4.33) + 1)
        cur_y, cur_m = today_dt.year, today_dt.month
        month_ym = []
        for offset in range(n_months - 1, -1, -1):
            total_m = cur_y * 12 + (cur_m - 1) - offset
            month_ym.append((total_m // 12, (total_m % 12) + 1))

        months_out = []
        for y, m in month_ym:
            _, num_days = calendar.monthrange(y, m)
            first_dt = datetime.date(y, m, 1)
            first_dow = (first_dt.weekday() + 1) % 7  # Sun=0 .. Sat=6
            n_cols = (first_dow + num_days + 6) // 7
            m_cols = []
            for c_idx in range(n_cols):
                col_days = []
                for dow in range(7):
                    day_num = c_idx * 7 + dow - first_dow + 1
                    if day_num < 1 or day_num > num_days:
                        col_days.append(None)
                        continue
                    d = datetime.date(y, m, day_num)
                    d_str = d.isoformat()
                    future = d > today_dt
                    cnt = 0 if future else counts_by_day.get(d_str, 0)
                    col_days.append({
                        "date": d_str,
                        "count": cnt,
                        "ex_count": 0 if future else ex_by_day.get(d_str, 0),
                        "op_count": 0 if future else op_by_day.get(d_str, 0),
                        "gm_count": 0 if future else gm_by_day.get(d_str, 0),
                        "today": d_str == today_str,
                        "future": future,
                    })
                m_cols.append({"days": col_days})
            months_out.append({
                "key": f"{y:04d}-{m:02d}",
                "label": first_dt.strftime("%b"),
                "year": y,
                "month": m,
                "weeks": m_cols,
            })

        recent_7d_reviews = sum(
            counts_by_day.get((today_dt - datetime.timedelta(days=i)).isoformat(), 0)
            for i in range(7)
        )
        prev_7d_reviews = sum(
            counts_by_day.get((today_dt - datetime.timedelta(days=i)).isoformat(), 0)
            for i in range(7, 14)
        )
        spark_14d = [
            counts_by_day.get((today_dt - datetime.timedelta(days=i)).isoformat(), 0)
            for i in range(13, -1, -1)
        ]
        spark_acc_14d = []
        for i in range(13, -1, -1):
            d_s = (today_dt - datetime.timedelta(days=i)).isoformat()
            n_log = logged_by_day.get(d_s, 0)
            spark_acc_14d.append(round(100.0 * passed_by_day.get(d_s, 0) / n_log, 1) if n_log > 0 else None)

        return {
            "current_streak": current_streak,
            "longest_streak": longest_streak,
            "studied_today": studied_today,
            "today_count": counts_by_day.get(today_str, 0),
            "today_ex": ex_by_day.get(today_str, 0),
            "today_op": op_by_day.get(today_str, 0),
            "today_gm": gm_by_day.get(today_str, 0),
            "active_days": len(active_dates),
            "total_reviews": sum(counts_by_day.values()),
            "recent_7d_reviews": recent_7d_reviews,
            "prev_7d_reviews": prev_7d_reviews,
            "avg_daily_7d": round(recent_7d_reviews / 7.0, 1),
            "recent_7d_logged": recent_7d_logged,
            "recent_7d_passed": recent_7d_passed,
            "recent_7d_pass_rate": (
                round(100.0 * recent_7d_passed / recent_7d_logged, 1) if recent_7d_logged > 0 else None
            ),
            "prev_7d_pass_rate": (
                round(100.0 * prev_7d_passed / prev_7d_logged, 1) if prev_7d_logged > 0 else None
            ),
            "spark_14d": spark_14d,
            "spark_acc_14d": spark_acc_14d,
            "weeks": cols,
            "month_spans": spans_out,
            "months": months_out,
        }
