"""Evaluate a scorer on labelled examples, and pick the escalation threshold.

An example counts when it has an instruction (from hindsight labelling) and its action targets a
candidate (clicks, typing into a field, scrolls over one). The scorer must put that candidate first.

The margin between the top two scores is the policy's confidence. For each threshold, `coverage`
is the share of steps the policy would take itself (margin >= threshold) and `accuracy` how many of
those it gets right; below the threshold it escalates to Claude. `threshold_for(target)` is the
lowest threshold whose accuracy reaches the target, i.e. the most steps the policy can take while
staying that accurate.
"""

TRUSTED = ("strong", "weak")


def usable(e, trusted=TRUSTED):
    return (e.get("instruction") and e["verified"] in trusted and e["action"].get("cand", -1) >= 0
            and len(e["candidates"]) >= 2)


def run(scorer, examples, trusted=TRUSTED):
    rows = []
    for e in examples:
        if not usable(e, trusted):
            continue
        scores = scorer.score(e["instruction"], e["candidates"])
        order = sorted(range(len(scores)), key=lambda i: -scores[i])
        top, second = order[0], order[1]
        # A tie at the top is no pick at all, whichever candidate the sort happened to put first
        correct = top == e["action"]["cand"] and scores[top] > scores[second]
        rows.append({"id": e["id"], "app": e["app"], "correct": correct,
                     "margin": scores[top] - scores[second], "rank": order.index(e["action"]["cand"]) + 1})
    return rows


def coverage_curve(rows, thresholds=None):
    if not rows:
        return []
    if thresholds is None:
        thresholds = sorted({round(r["margin"], 3) for r in rows})
    out = []
    for t in thresholds:
        taken = [r for r in rows if r["margin"] >= t]
        out.append({"threshold": t, "coverage": len(taken) / len(rows),
                    "accuracy": (sum(r["correct"] for r in taken) / len(taken)) if taken else None})
    return out


def threshold_for(rows, target):
    for point in coverage_curve(rows):
        if point["accuracy"] is not None and point["accuracy"] >= target:
            return point
    return None


def report(rows, targets=(0.9, 0.95, 0.99)):
    n = len(rows)
    out = {"steps": n}
    if not n:
        return out
    out["top1"] = round(sum(r["correct"] for r in rows) / n, 3)
    out["top3"] = round(sum(r["rank"] <= 3 for r in rows) / n, 3)
    out["escalation"] = {}
    for t in targets:
        p = threshold_for(rows, t)
        out["escalation"][f"accuracy>={t}"] = (
            {"threshold": round(p["threshold"], 3), "handled_without_claude": round(p["coverage"], 3)} if p else None)
    by_app = {}
    for r in rows:
        by_app.setdefault(r["app"] or "?", []).append(r["correct"])
    out["top1_by_app"] = {a: round(sum(v) / len(v), 3) for a, v in sorted(by_app.items())}
    return out
