"""Stats payload aggregation for FSRS drills/openings, guess-the-move games, and Lichess."""
import time
from collections import Counter, defaultdict

import chess

import blunders as blunders_mod
import games as games_mod
import srs
import training

UPCOMING_LIMIT = 60  # cards listed under "Up next" on the Stats page
LEARNED_AFTER = 2  # reviews in a row without the mistake that take it off the list of repeated ones


def games_by_day(guess_history):
    """Finished guess-the-move games per day, for the heatmap (each game counts 1)."""
    out = {}
    for _, a in guess_history.all_attempts():
        if a.get("ts"):
            d = guess_history.ledger.app.progress.day(a["ts"]) if hasattr(guess_history,"ledger") else srs._day(a["ts"])
            out[d] = out.get(d, 0) + 1
    return out


def game_stats_payload(games, games_by_id, guess_history):
    """The Stats page's Games view: totals, score over time and by game phase, per-game rows
    and recent attempts. Practice only: nothing here comes from FSRS."""
    attempts = guess_history.all_attempts()
    phase_fens = {}

    def label(gid):
        g = games_by_id.get(gid)
        return (g.players or g.event or f"Game {g.game_index}") if g else "A deleted game"

    scored = []
    phases = {k: {"moves": 0, "points": 0.0, "first": 0} for k in ("opening", "middlegame", "endgame")}
    for gid, a in attempts:
        results = a.get("results") or []
        s = games_mod.summarize_results(results)
        scored.append((gid, a, s))
        g = games_by_id.get(gid)
        if g is None:
            continue
        if gid not in phase_fens:
            phase_fens[gid] = games_mod.mainline_fens(g.root)
        fens = phase_fens[gid]
        for r in results:
            # The position you guessed from: the one before the move
            pos_ply = r.get("ply", 0) - 1
            if not 0 <= pos_ply < len(fens):
                continue
            ph = phases[games_mod.position_phase(fens[pos_ply], pos_ply)]
            ph["moves"] += 1
            ph["points"] += games_mod.result_points(r)
            ph["first"] += r.get("result") == "first"

    def attempt_out(gid, a, s):
        g = games_by_id.get(gid)
        return {
            "game_id": gid,
            "game": label(gid),
            "year": g.year if g else "",
            "synced": g is not None,
            "ts": a.get("ts"),
            "side": a.get("side"),
            "guessed": s["guessed"],
            "score_pct": s["score_pct"],
            "match_pct": s["match_pct"],
        }

    by_game = {}
    first_plays, replays = [], []
    for gid, a, s in scored:
        (replays if gid in by_game else first_plays).append((gid, a, s))
        row = by_game.setdefault(gid, {
            "game_id": gid, "game": label(gid), "synced": gid in games_by_id,
            "attempts": 0, "best_pct": None, "last_pct": None, "last_played": None, "side": None,
        })
        row["attempts"] += 1
        if row["best_pct"] is None or s["score_pct"] > row["best_pct"]:
            row["best_pct"] = s["score_pct"]
        row["last_pct"] = s["score_pct"]
        row["last_played"] = a.get("ts")
        row["side"] = a.get("side")

    guessed = sum(s["guessed"] for _, _, s in scored)
    first = sum(s["first"] for _, _, s in scored)
    points = sum(games_mod.result_points(r) for _, a, _ in scored for r in (a.get("results") or []))
    recent = scored[-10:]
    earlier = scored[-20:-10]

    def avg(rows):
        return round(sum(s["score_pct"] for _, _, s in rows) / len(rows), 1) if rows else None

    return {
        "first_plays": {"count": len(first_plays), "score": avg(first_plays)},
        "replays": {"count": len(replays), "score": avg(replays)},
        "games_total": sum(1 for g in games if not g.mine or g.id in by_game),
        "games_played": len(by_game),
        "attempts": len(scored),
        "moves_guessed": guessed,
        "score_pct": round(100.0 * points / guessed, 1) if guessed else None,
        "match_pct": round(100.0 * first / guessed, 1) if guessed else None,
        "recent_avg": avg(recent),
        "earlier_avg": avg(earlier),
        "timeline": [attempt_out(gid, a, s) for gid, a, s in scored[-40:]],
        "phases": [
            {
                "phase": k,
                "moves": v["moves"],
                "score_pct": round(100.0 * v["points"] / v["moves"], 1) if v["moves"] else None,
                "match_pct": round(100.0 * v["first"] / v["moves"], 1) if v["moves"] else None,
            }
            for k, v in phases.items()
        ],
        "by_game": sorted(by_game.values(), key=lambda r: -(r["last_played"] or 0)),
        "recent": [attempt_out(gid, a, s) for gid, a, s in reversed(scored[-12:])],
    }


def _san(error):
    """The wrong move of a mistake as it's written, or "" when there was only a hint or the answer."""
    try:
        return chess.Board(error["fen"]).san(chess.Move.from_uci(error["move"]))
    except (KeyError, ValueError, AssertionError):
        return ""


def review_insights(app, scope, now):
    """Aggregate paired windows only on Stats requests. Never infer hints from legacy grades."""
    openings = {line.id: line for line in app.openings}
    exercises = {ex.id: ex for ex in app.exercises}
    events = (
        e for e in app.ledger.events
        if e.get("study") and now - 181 * training.DAY <= e["ts"] <= now
    )
    eligible = []
    for e in training.delayed_reviews(events, app.progress.day):
        opening = e["kind"] == "opening"
        if scope != "all" and opening != (scope in ("openings", "lichess")):
            continue
        item = (openings if opening else exercises).get(app.ledger.item_id(e))
        # Removed sources retain their historical totals but no longer get practice links.
        if opening:
            group = "Openings"
        else:
            group = "Game mistakes" if e["study"].get("personal") or (
                item and item.db_name.startswith("__")
            ) else "Book exercises"
        eligible.append((now - e["ts"], e, item, group))

    def summary(batch):
        result = training.metrics(batch)
        first = [e for e in batch if isinstance(e["study"].get("first_clean"), bool)]
        result["first_n"] = len(first)
        result["first_clean"] = sum(e["study"]["first_clean"] for e in first)
        return dict(result)

    # What was played after a mistake: the reviews of each card that reached a move, the latest last
    reached = defaultdict(list)
    for _, event, item, _ in eligible:
        if item is not None and event["id"] == item.id:
            reached[item.id].append(event)

    def erred(event, ply):
        return [err for err in event["study"].get("errors", []) if err.get("ply", 0) == ply]

    def repeated(key, ply, batch):
        """A mistake made at least twice in the period, or None when you've got it right since."""
        since = [e for e in reached[key] if e["ts"] > batch[-1]["ts"] and e["study"].get("start_ply", 0) <= ply]
        if len(batch) < 2 or len(since) >= LEARNED_AFTER:
            return None
        played = Counter(move for e in batch for move in {_san(err) for err in erred(e, ply)} if move)
        return dict(id=key, ply=ply, count=len(batch), since=len(since), last=batch[-1]["ts"],
                    helped=sum(not any(_san(err) for err in erred(e, ply)) for e in batch),
                    played=[dict(san=san, count=n) for san, n in played.most_common()])

    windows = {}
    for days in (7, 30, 90):
        period = days * training.DAY
        grouped = defaultdict(lambda: [[], []])
        sources = defaultdict(lambda: [[], []])
        mistakes = defaultdict(list)
        for age, event, item, group in eligible:
            if age >= 2 * period:
                continue
            previous = int(age >= period)
            study = event["study"]
            for label in ("All", group):
                grouped[label][previous].append(event)
            if item is None:
                continue
            if group == "Openings":
                key = (group, item.db_name, item.db_label, item.side, item.chapter)
                if study.get("start") in ("branch", "full"):
                    grouped[study["start"]][previous].append(event)
            else:
                key = (group, item.db_name, item.db_label, "", item.event)
            sources[key][previous].append(event)
            # A review from before a line was edited may have its mistake at a move that has changed
            if not previous and event["id"] == item.id:
                for ply in {err.get("ply", 0) for err in study.get("errors", [])}:
                    mistakes[item.id, ply].append(event)

        def pair(batches):
            return {"current": summary(batches[0]), "previous": summary(batches[1])}

        windows[days] = {
            "groups": {key: pair(batch) for key, batch in grouped.items()},
            "sources": [
                dict(group=g, db=db, label=label, side=side, chapter=chapter, **pair(batch))
                for (g, db, label, side, chapter), batch in sources.items()
            ],
            "mistakes": sorted(
                filter(None, (repeated(key, ply, batch) for (key, ply), batch in mistakes.items())),
                key=lambda m: (-m["count"], -m["last"]),
            ),
        }
    return windows


def _weakest_first(progress, item_id):
    stability = progress.stability(item_id)
    return stability if stability is not None else float("inf")


def hardest_cards(tried_pairs, recent_map):
    """Cards with an Again or Hard among their last few ratings: most trouble first, then weakest
    memory. Only studied, active cards reach here."""
    ranked = []
    for pair in tried_pairs:
        obj, progress, _ = pair
        trouble = srs.recent_trouble(recent_map.get(obj.id, []))
        if trouble:
            ranked.append(((-trouble, _weakest_first(progress, obj.id)), pair))
    return [pair for _, pair in sorted(ranked, key=lambda r: r[0])]


def leech_cards(tried_pairs):
    """Leeches: most lapses first, then highest difficulty (at stored FSRS precision), then weakest memory."""
    def rank(pair):
        obj, progress, _ = pair
        return (-progress.lapses(obj.id), -(progress.difficulty(obj.id) or 0.0), _weakest_first(progress, obj.id))

    return sorted((pair for pair in tried_pairs if pair[1].is_leech(pair[0].id)), key=rank)


def _blunder_phase_summary(blunders, progress, now_ts):
    """Aggregate your Lichess blunders by phase, sub-category, and situation for all/White/Black.
    Every blunder counts; the review columns cover the ones that became cards."""
    def _metrics(items, denom):
        cnt = len(items)
        cards = [b.card.id for b in items if b.card is not None]
        started = sum(1 for cid in cards if progress.attempts(cid) > 0)
        due = sum(1 for cid in cards if progress.state(cid, now_ts) == "due")
        attempts = sum(progress.attempts(cid) for cid in cards)
        solved = sum(progress.solved_count(cid) for cid in cards)
        stabs = [s for cid in cards if (s := progress.stability(cid)) and s > 0]
        avg_s = round(sum(stabs) / len(stabs), 2) if stabs else None
        conv = sum(1 for b in items if b.situation == "Conversion (+2+)")
        return {
            "count": cnt,
            "pct": round(100 * cnt / denom) if denom else 0,
            "cards": len(cards),
            "started": started,
            "due": due,
            "acc": round(100 * solved / attempts) if attempts else None,
            "avg_s": avg_s,
            "avg_s_text": srs.format_stability(avg_s) if avg_s is not None else "",
            "conv": conv,
        }

    def _for_side(found):
        total = len(found)
        phases = []
        for ph in blunders_mod.PHASE_ORDER:
            ph_found = [b for b in found if b.phase == ph]
            order_map = {name: idx for idx, name in enumerate(blunders_mod.SUBPHASE_ORDER.get(ph, ()))}
            sub_groups = {}
            for b in ph_found:
                sub_groups.setdefault(b.subphase, []).append(b)
            subs = []
            for name, sub_found in sorted(
                sub_groups.items(),
                key=lambda kv: (-len(kv[1]), order_map.get(kv[0], 99), kv[0]),
            ):
                subs.append({"subphase": name, **_metrics(sub_found, len(ph_found))})
            phases.append({"phase": ph, **_metrics(ph_found, total), "subs": subs})
        situations = []
        for tag in blunders_mod.SITUATION_ORDER:
            tagged = [b for b in found if b.situation == tag]
            if tagged:
                n_cards = sum(b.card is not None for b in tagged)
                situations.append({"tag": tag, "count": len(tagged), "cards": n_cards})
        return {
            "total": total, "cards": sum(b.card is not None for b in found),
            "phases": phases, "situations": situations,
        }

    return {
        "all": _for_side(blunders),
        "White": _for_side([b for b in blunders if b.side == "White"]),
        "Black": _for_side([b for b in blunders if b.side == "Black"]),
    }


def build_stats_payload(app_state, scope="all", now=None):
    """Build the full `/api/stats` JSON payload for any scope."""
    scope = scope if scope in ("all", "exercises", "openings", "games", "lichess") else "all"
    if scope == "lichess":
        with app_state.lock:
            now_ts = time.time() if now is None else now
            an = app_state._lichess_analysis()
            if an is not None and an.get("recent"):
                by_game = {}
                for b in app_state.blunders:
                    by_game.setdefault(b.game["id"], []).append(b)
                enriched = []
                saved = games_mod.lichess_ids(g for g in app_state.games if g.mine)
                for row in an["recent"]:
                    if row["id"] in saved:
                        row = {**row, "saved": saved[row["id"]].id}
                    found = by_game.get(row["id"])
                    if found:
                        seen = {b.phase for b in found}
                        card_ids = [b.card.id for b in found if b.card is not None]
                        row = {
                            **row,
                            "blunder_count": len(found),
                            "blunder_card_id": card_ids[0] if card_ids else None,
                            "blunder_phases": [
                                blunders_mod.PHASE_SHORT[p] for p in blunders_mod.PHASE_ORDER if p in seen
                            ],
                        }
                    enriched.append(row)
                an = {**an, "recent": enriched}
            return {
                "scope": "lichess",
                "insights": review_insights(app_state, scope, now_ts),
                "lichess": {
                    "status": app_state.lichess_status(),
                    "analysis": an,
                    "blunder_phases": _blunder_phase_summary(app_state.blunders, app_state.progress, now_ts),
                },
            }
    if scope == "games":
        with app_state.lock:
            now_ts = time.time() if now is None else now
            return {
                "scope": "games",
                "activity": app_state.progress.activity_calendar(
                    weeks=52, now=now_ts, kind="game", games_by_day=games_by_day(app_state.guess_history)
                ),
                "games": game_stats_payload(app_state.games, app_state.games_by_id, app_state.guess_history),
            }

    with app_state.lock:
        now_ts = time.time() if now is None else now
        new_cap = int(app_state.cfg.get("new_per_day", srs.NEW_PER_DAY))
        op_new_cap = int(app_state.cfg.get("opening_new_per_day", srs.NEW_PER_DAY))

        ex_summ = app_state.progress.summary(app_state.exercises, now=now_ts, new_per_day=new_cap)
        op_summ = app_state.rep_progress.summary(app_state.openings, now=now_ts, new_per_day=op_new_cap)

        ex_fc = app_state.progress.forecast(app_state.exercises, days=21, now=now_ts)
        op_fc = app_state.rep_progress.forecast(app_state.openings, days=21, now=now_ts)

        ex_books = app_state.progress.book_stats(app_state.exercises, now=now_ts)
        for b in ex_books:
            b["kind"] = "book"
        rep_sides = {}
        for ln in app_state.openings:
            rep_sides.setdefault(ln.db_name, set()).add(ln.side)
        op_books = app_state.rep_progress.book_stats(app_state.openings, now=now_ts)
        for b in op_books:
            b["kind"] = "repertoire"
            sides = rep_sides.get(b.get("db_name")) or set()
            b["side"] = next(iter(sides)) if len(sides) == 1 else ""
        op_chapters = app_state.rep_progress.chapter_stats(app_state.openings, now=now_ts)

        if scope == "exercises":
            summary = dict(ex_summ)
            forecast = [{**d, "ex_count": d["count"], "op_count": 0} for d in ex_fc]
            breakdown = ex_books
            activity = app_state.progress.activity_calendar(weeks=52, now=now_ts, kind="exercise")
            item_pairs = [(e, app_state.progress, app_state._serialize_exercise_row) for e in app_state.exercises]
            backup_count = len(app_state.progress.backup_files())
        elif scope == "openings":
            summary = dict(op_summ)
            forecast = [{**d, "ex_count": 0, "op_count": d["count"]} for d in op_fc]
            breakdown = op_chapters
            activity = app_state.rep_progress.activity_calendar(weeks=52, now=now_ts, kind="opening")
            item_pairs = [(ln, app_state.rep_progress, app_state._serialize_opening_row) for ln in app_state.openings]
            backup_count = len(app_state.rep_progress.backup_files())
        else:
            next_candidates = [x for x in (ex_summ["next_due"], op_summ["next_due"]) if x is not None]
            summary = {
                "total": ex_summ["total"] + op_summ["total"],
                "tried": ex_summ["tried"] + op_summ["tried"],
                "solved": ex_summ["solved"] + op_summ["solved"],
                "due": ex_summ["due"] + op_summ["due"],
                "new": ex_summ["new"] + op_summ["new"],
                "later": ex_summ["later"] + op_summ["later"],
                "retired": ex_summ["retired"] + op_summ["retired"],
                "mastered": ex_summ["mastered"] + op_summ["mastered"],
                "next_due": min(next_candidates) if next_candidates else None,
                "ex_total": ex_summ["total"],
                "op_total": op_summ["total"],
                "ex_tried": ex_summ["tried"],
                "op_tried": op_summ["tried"],
                "ex_mastered": ex_summ["mastered"],
                "op_mastered": op_summ["mastered"],
                "ex_due": ex_summ["due"],
                "op_due": op_summ["due"],
            }
            forecast = [
                {
                    "day_offset": d_ex["day_offset"],
                    "date": d_ex["date"],
                    "label": d_ex["label"],
                    "count": d_ex["count"] + d_op["count"],
                    "ex_count": d_ex["count"],
                    "op_count": d_op["count"],
                }
                for d_ex, d_op in zip(ex_fc, op_fc, strict=True)
            ]
            breakdown = ex_books + op_books
            activity = app_state.progress.activity_calendar(
                weeks=52, now=now_ts, kind=None, extra_progress=[app_state.rep_progress],
                games_by_day=games_by_day(app_state.guess_history),
            )
            item_pairs = (
                [(e, app_state.progress, app_state._serialize_exercise_row) for e in app_state.exercises]
                + [(ln, app_state.rep_progress, app_state._serialize_opening_row) for ln in app_state.openings]
            )
            backup_count = len(app_state.progress.backup_files()) + len(app_state.rep_progress.backup_files())

        summary["next_due_text"] = srs.format_due(summary["next_due"], now_ts) if summary.get("next_due") else ""

        total_attempts = sum(p.attempts(obj.id) for obj, p, _ in item_pairs)
        total_passed = sum(p.solved_count(obj.id) for obj, p, _ in item_pairs)
        total_lapses = sum(p.lapses(obj.id) for obj, p, _ in item_pairs)
        stabs = [p.stability(obj.id) for obj, p, _ in item_pairs if p.stability(obj.id) is not None]
        avg_stab = (sum(stabs) / len(stabs)) if stabs else None
        if stabs:
            stabs_sorted = sorted(stabs)
            mid = len(stabs_sorted) // 2
            if len(stabs_sorted) % 2 == 1:
                med_stab = stabs_sorted[mid]
            else:
                med_stab = (stabs_sorted[mid - 1] + stabs_sorted[mid]) / 2.0
        else:
            med_stab = None

        tried_pairs = [
            (obj, p, ser) for obj, p, ser in item_pairs
            if p.status(obj.id) and p.state(obj.id, now_ts) != "retired"
        ]
        rets = [
            r for obj, p, _ in tried_pairs
            for r in (p.current_retrievability(obj.id, now_ts),)
            if r is not None
        ]
        avg_ret = round(100.0 * sum(rets) / len(rets), 1) if rets else None
        target_ret = round(float(app_state.cfg.get("fsrs_retention", srs.DEFAULT_RETENTION)) * 100.0, 1)
        next_7d_due = sum(d.get("count", 0) for d in forecast[:7])
        total_items = summary.get("total") or 0
        coverage_pct = round(100.0 * (summary.get("tried") or 0) / total_items, 1) if total_items > 0 else 0.0

        recent_map = app_state.ledger.recent_ratings_map(5)
        hardest = hardest_cards(tried_pairs, recent_map)
        leeches = leech_cards(tried_pairs)

        study_today = app_state.progress.date(now_ts)
        upcoming = sorted(
            (
                {
                    "id": obj.id,
                    "kind": "opening" if p is app_state.rep_progress else "exercise",
                    "db_label": obj.db_label,
                    "event": getattr(obj, "chapter", None) or getattr(obj, "event", ""),
                    "ref": obj.ref,
                    "side": obj.side,
                    "due": p.due(obj.id),
                    "retry": p.status(obj.id) == "failed",
                }
                for obj, p, _ in item_pairs
                if p.state(obj.id, now_ts) == "later"
            ),
            key=lambda r: r["due"],
        )
        # Count the whole study day even when only the first few cards reach the preview.
        days = Counter(app_state.progress.date(row["due"]) for row in upcoming)
        upcoming = upcoming[:UPCOMING_LIMIT]
        for row in upcoming:
            day = app_state.progress.date(row["due"])
            row.update(day_offset=(day - study_today).days, date=day.isoformat(), day_count=days[day])

        mat_mastered = mat_young = mat_learning = mat_unseen = 0
        for obj, p, _ in item_pairs:
            st_cur = p.state(obj.id, now_ts)
            if st_cur == "retired":
                continue
            status = p.status(obj.id)
            if not status:
                mat_unseen += 1
            elif p.is_mastered(obj.id):
                mat_mastered += 1
            else:
                s_val = p.stability(obj.id)
                if status == "solved" and s_val is not None and s_val >= 1.0:
                    mat_young += 1
                else:
                    mat_learning += 1
        maturity = {
            "mastered": mat_mastered,
            "young": mat_young,
            "learning": mat_learning,
            "unseen": mat_unseen,
            "total": mat_mastered + mat_young + mat_learning + mat_unseen,
        }

        form = Counter(srs.recent_form(recent_map.get(obj.id, [])) for obj, _, _ in tried_pairs)

        return {
            "scope": scope,
            "insights": review_insights(app_state, scope, now_ts),
            "summary": summary,
            "forecast": forecast,
            "activity": activity,
            "maturity": maturity,
            "recent_form": {k: form[k] for k in ("struggling", "settling", "steady")},
            "breakdown": breakdown,
            "books": ex_books,
            "hardest_count": len(hardest),
            "hardest": [ser(obj, now_ts, recent_map) for obj, _, ser in hardest[:12]],
            "upcoming": upcoming,
            "total_attempts": total_attempts,
            "total_passed": total_passed,
            "overall_accuracy": round(100.0 * total_passed / total_attempts, 1) if total_attempts > 0 else None,
            "avg_retrievability": avg_ret,
            "target_retention": target_ret,
            "coverage_pct": coverage_pct,
            "avg_stability": round(avg_stab, 1) if avg_stab is not None else None,
            "avg_stability_text": srs.format_stability(avg_stab) if avg_stab is not None else "—",
            "median_stability": round(med_stab, 1) if med_stab is not None else None,
            "median_stability_text": srs.format_stability(med_stab) if med_stab is not None else "—",
            "next_7d_due": next_7d_due,
            "total_lapses": total_lapses,
            "leech_count": len(leeches),
            "leeches": [ser(obj, now_ts, recent_map) for obj, _, ser in leeches[:12]],
            "backup_count": backup_count,
        }
