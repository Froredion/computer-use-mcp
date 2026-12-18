"""Turn computer-use-mcp traces (COMPUTER_USE_MCP_TRACE_DIR) into policy training examples.

One example per recorded acting step that has an observation:
  {id, session, n, split, app, platform, image, size: logical [w, h], candidates: [...],
   action: {kind, cand, point, text, key, dir, button}, verified, why, script, subgoal}

`verified` says how much to trust the step (docs/action-policy-plan.md: train only on verified
outcomes):
  "strong"  a step of a run_script that passed and ended with wait_for/assert
  "weak"    a step of a run_script that passed without a final check, or a single call followed by
            a passing check before any failure (within CHECK_WINDOW records)
  "none"    nothing confirms it
  "failed"  the action itself failed
`subgoal` starts empty; hindsight labelling fills it in later.
"""
import hashlib
import json
import os
import re

from .candidates import candidates, focused, locate

CHECK_WINDOW = 8
CLICKS = {"left_click": "left", "right_click": "right", "middle_click": "middle", "double_click": "double"}
DRAGS = {"left_click_drag", "right_click_drag", "middle_click_drag"}


def read_session(path):
    records = []
    with open(os.path.join(path, "steps.jsonl"), encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    records.append(json.loads(line))
                except json.JSONDecodeError:
                    continue  # a line cut short by a crash
    return records


def split_of(session, test_apps, app, val_pct=10, test_pct=10):
    """Stable split: held-out apps are always "test"; otherwise by a hash of the session."""
    if app and app.lower() in test_apps:
        return "test"
    h = int(hashlib.sha1(session.encode()).hexdigest()[:8], 16) % 100
    return "test" if h < test_pct else ("val" if h < test_pct + val_pct else "train")


def _scaled(point, scale):
    return [point[0] * scale, point[1] * scale]


def to_action(step, result, geometry, cands):
    """The recorded step as a policy action. Points are logical pixels."""
    action = step.get("action")
    scale = geometry.get("scale") or 1
    out = {"kind": action, "cand": -1}
    point = None
    if action in CLICKS:
        out.update(kind="click", button=CLICKS[action])
        if step.get("coordinate"):
            point = _scaled(step["coordinate"], scale)
        elif geometry.get("cursor"):
            point = [geometry["cursor"]["x"], geometry["cursor"]["y"]]
    elif action == "click_text":
        out.update(kind="click", button=step.get("button", "left"), query=step.get("text"))
        clicked = (result or {}).get("clicked") or {}
        if clicked.get("center"):
            point = _scaled(clicked["center"], scale)
    elif action in ("type", "paste"):
        out.update(kind="type", text=step.get("text"))
        out["cand"] = focused(cands)
    elif action == "key":
        out.update(kind="key", key=step.get("text"))
    elif action == "scroll":
        m = re.match(r"\s*(up|down|left|right)", str(step.get("text", "")))
        out.update(kind="scroll", dir=m.group(1) if m else None)
        if step.get("coordinate"):
            point = _scaled(step["coordinate"], scale)
    elif action in DRAGS:
        out.update(kind="drag", button=action.split("_")[0])
        if step.get("coordinate"):
            point = _scaled(step["coordinate"], scale)
        if step.get("start_coordinate"):
            out["start"] = _scaled(step["start_coordinate"], scale)
    if point is not None:
        out["point"] = [round(point[0], 1), round(point[1], 1)]
        if out["kind"] in ("click", "scroll", "drag"):
            out["cand"] = locate(cands, point[0], point[1])
    return out


def verification(records):
    """{record n: (verified, why)} for every act record."""
    scripts = {}
    for r in records:
        if r.get("kind") == "script":
            scripts[r["source"]["script"]] = r
    out = {}
    for i, r in enumerate(records):
        if r.get("kind") != "act":
            continue
        if not r.get("ok"):
            out[r["n"]] = ("failed", "the action failed")
            continue
        src = r.get("source")
        if isinstance(src, dict):
            s = scripts.get(src.get("script"))
            done = (s or {}).get("result", {}).get("subgoals_verified")
            k = src.get("k")
            if s is not None and done is not None and isinstance(k, int):
                # A run_subgoal step: each finished subgoal was read back, whatever came after it
                if k < len(done) and done[k] is True:
                    out[r["n"]] = ("strong", "run_subgoal read the control back")
                    continue
                if k >= len(done):
                    out[r["n"]] = ("none", "run_subgoal handed this subgoal back")
                    continue
            if s is None:
                out[r["n"]] = ("none", "its script has no recorded outcome")
            elif not s.get("ok"):
                out[r["n"]] = ("none", "its script failed")
            elif (s.get("result") or {}).get("ends_with_check"):
                out[r["n"]] = ("strong", "its script passed a final check")
            else:
                out[r["n"]] = ("weak", "its script passed without a final check")
            continue
        verdict = ("none", "no later check")
        for later in records[i + 1:i + 1 + CHECK_WINDOW]:
            if later.get("kind") == "act" and not later.get("ok"):
                break
            if later.get("kind") == "check" and later.get("source") == "call" \
                    and (later.get("step") or {}).get("action") in ("wait_for", "assert", "find"):
                if later.get("ok"):
                    verdict = ("weak", f"a later {later['step']['action']} passed")
                break
        out[r["n"]] = verdict
    return out


def session_examples(trace_dir, session, test_apps=frozenset()):
    path = os.path.join(trace_dir, session)
    records = read_session(path)
    verdicts = verification(records)
    examples = []
    for r in records:
        if r.get("kind") != "act" or not r.get("obs"):
            continue
        obs_json = os.path.join(path, r["obs"] + ".json")
        image = os.path.join(path, r["obs"] + ".jpg")
        if not (os.path.exists(obs_json) and os.path.exists(image)):
            continue
        with open(obs_json, encoding="utf-8") as f:
            obs = json.load(f)
        geometry, tree = obs.get("geometry") or {}, obs.get("tree") or {}
        logical = geometry.get("logical") or {"width": 1, "height": 1}
        cands = candidates(tree, logical)
        action = to_action(r.get("step") or {}, r.get("result"), geometry, cands)
        app = tree.get("app")
        verified, why = verdicts.get(r["n"], ("none", ""))
        examples.append({
            "id": f"{session}/{r['n']}",
            "session": session,
            "n": r["n"],
            "t": r.get("t"),
            "split": split_of(session, test_apps, app),
            "app": app,
            "window": (tree.get("window") or {}).get("title"),
            "platform": geometry.get("platform"),
            "image": os.path.relpath(image, trace_dir),
            "size": [logical["width"], logical["height"]],
            "candidates": [{k: c[k] for k in ("bounds", "flags", "text", "role")} for c in cands],
            "action": action,
            "verified": verified,
            "why": why,
            "script": r["source"]["script"] if isinstance(r.get("source"), dict) else None,
            # run_subgoal names the subgoal; other steps get one from the hindsight labeller
            "subgoal": r["source"].get("subgoal") if isinstance(r.get("source"), dict) else None,
        })
    return examples


def build(trace_dir, test_apps=()):
    test_apps = frozenset(a.lower() for a in test_apps)
    sessions = sorted(d for d in os.listdir(trace_dir)
                      if os.path.isfile(os.path.join(trace_dir, d, "steps.jsonl")))
    examples = []
    for s in sessions:
        examples += session_examples(trace_dir, s, test_apps)
    return examples


def summary(examples):
    out = {"examples": len(examples), "by_verified": {}, "by_split": {}, "by_kind": {}, "by_app": {},
           "located": 0}
    for e in examples:
        for key, value in (("by_verified", e["verified"]), ("by_split", e["split"]),
                           ("by_kind", e["action"]["kind"]), ("by_app", e["app"] or "?")):
            out[key][value] = out[key].get(value, 0) + 1
        if e["action"].get("cand", -1) >= 0:
            out["located"] += 1
    return out
