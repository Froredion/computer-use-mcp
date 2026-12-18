"""python3 -m unittest discover -s policy/tests"""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from cu_policy.candidates import candidates, locate  # noqa: E402
from cu_policy.dataset import build, summary, verification  # noqa: E402

LOGICAL = {"width": 1000, "height": 800}
TREE = {"app": "Notes", "window": {"title": "Notes"}, "nodes": [
    {"i": 0, "role": "AXWindow", "title": "Notes", "x": 0, "y": 0, "w": 1000, "h": 800, "en": True},
    {"i": 1, "role": "AXButton", "title": "New Note", "x": 10, "y": 10, "w": 80, "h": 30, "en": True},
    {"i": 2, "role": "AXButton", "x": 100, "y": 10, "w": 20, "h": 20, "en": True, "sub": "AXCloseButton"},
    {"i": 3, "role": "AXTextArea", "x": 200, "y": 100, "w": 700, "h": 600, "en": True, "foc": True},
    {"i": 4, "role": "AXButton", "title": "Share", "x": 900, "y": 10, "w": 60, "h": 30, "en": False},
    {"i": 5, "role": "AXRadioButton", "desc": "Week", "value": "1", "x": 300, "y": 10, "w": 60, "h": 30, "en": True},
]}


class CandidatesTest(unittest.TestCase):
    def test_maps_tree_to_candidates(self):
        c = candidates(TREE, LOGICAL)
        texts = [x["text"] for x in c]
        self.assertIn("New Note | Button | top-left", texts)
        self.assertIn("close button | Button | top-left", texts)
        self.assertIn("Week | RadioButton | top-left", texts)
        self.assertTrue(any(t.endswith("editable") for t in texts))
        self.assertFalse(any("Share" in t for t in texts), "disabled elements are left out")
        self.assertFalse(any("Window" in t for t in texts))
        new_note = next(x for x in c if x["text"].startswith("New Note"))
        self.assertEqual(new_note["bounds"], [0.01, 0.0125, 0.09, 0.05])

    def test_locate_picks_the_smallest_containing(self):
        c = candidates(TREE, LOGICAL)
        self.assertTrue(c[locate(c, 50, 25)]["text"].startswith("New Note"))
        self.assertEqual(locate(c, 5, 790), -1)

    def test_empty_or_failed_tree(self):
        self.assertEqual(candidates({"error": "no window"}, LOGICAL), [])
        self.assertEqual(candidates(None, LOGICAL), [])


def act(n, action, ok=True, source="call", **step):
    return {"n": n, "kind": "act", "source": source, "ok": ok, "obs": f"obs/{n:06d}", "step": {"action": action, **step}}


def check(n, action, ok=True):
    return {"n": n, "kind": "check", "source": "call", "ok": ok, "step": {"action": action}}


class VerificationTest(unittest.TestCase):
    def test_script_steps(self):
        records = [
            act(1, "key", source={"script": 1}), act(2, "type", source={"script": 1}),
            {"n": 3, "kind": "script", "source": {"script": 1}, "ok": True, "result": {"ends_with_check": True}},
            act(4, "key", source={"script": 2}),
            {"n": 5, "kind": "script", "source": {"script": 2}, "ok": True, "result": {"ends_with_check": False}},
            act(6, "key", source={"script": 3}),
            {"n": 7, "kind": "script", "source": {"script": 3}, "ok": False, "result": {}},
            act(8, "key", source={"script": 4}),
        ]
        v = {n: x[0] for n, x in verification(records).items()}
        self.assertEqual(v, {1: "strong", 2: "strong", 4: "weak", 6: "none", 8: "none"})

    def test_run_subgoal_steps(self):
        # Subgoals 0 and 1 finished (0 read back, 1 a press), 2 was handed back to Claude
        src = lambda k: {"script": 1, "subgoal": f"s{k}", "k": k}  # noqa: E731
        records = [
            act(1, "left_click", source=src(0)), act(2, "type", source=src(0)),
            act(3, "left_click", source=src(1)),
            act(4, "left_click", source=src(2)),
            {"n": 5, "kind": "script", "source": {"script": 1}, "ok": False,
             "result": {"ends_with_check": False, "subgoals_verified": [True, None]}},
        ]
        v = {n: x[0] for n, x in verification(records).items()}
        self.assertEqual(v, {1: "strong", 2: "strong", 3: "none", 4: "none"})

    def test_single_calls(self):
        records = [
            act(1, "left_click"), act(2, "type"), check(3, "wait_for"),   # 1, 2 weak
            act(4, "left_click"), act(5, "left_click", ok=False), check(6, "wait_for"),  # failure breaks the chain
            act(7, "key"), check(8, "wait_for", ok=False),  # failing check: none
            act(9, "key"),  # nothing after: none
        ]
        v = {n: x[0] for n, x in verification(records).items()}
        self.assertEqual(v, {1: "weak", 2: "weak", 4: "none", 5: "failed", 7: "none", 9: "none"})


class BuildTest(unittest.TestCase):
    def test_build_from_a_session(self):
        with tempfile.TemporaryDirectory() as d:
            session = os.path.join(d, "20261218T000000-1")
            os.makedirs(os.path.join(session, "obs"))
            geometry = {"platform": "darwin", "scale": 2, "logical": LOGICAL, "cursor": {"x": 230, "y": 150}}
            records = [
                act(1, "left_click", coordinate=[25, 12]),            # screenshot px * 2 -> (50, 24): New Note
                act(2, "type", text="hello"),                          # focused text area
                act(3, "click_text", text="Week"),
                act(4, "scroll", coordinate=[300, 200], text="down:3"),
                act(5, "left_click"),                                  # no coordinate: the cursor, in the text area
                check(6, "wait_for"),
            ]
            records[2]["result"] = {"clicked": {"center": [165, 12]}}
            for r in records:
                if r.get("obs"):
                    with open(os.path.join(session, r["obs"] + ".json"), "w") as f:
                        json.dump({"geometry": geometry, "tree": TREE}, f)
                    open(os.path.join(session, r["obs"] + ".jpg"), "wb").close()
            with open(os.path.join(session, "steps.jsonl"), "w") as f:
                f.write("\n".join(json.dumps(r) for r in records) + "\n{\"cut sho")
            examples = build(d, test_apps=["notes"])
            self.assertEqual(len(examples), 5)
            by_n = {e["n"]: e for e in examples}

            def cand_text(n):
                e = by_n[n]
                return e["candidates"][e["action"]["cand"]]["text"]

            self.assertEqual(by_n[1]["action"]["kind"], "click")
            self.assertTrue(cand_text(1).startswith("New Note"))
            self.assertEqual(by_n[2]["action"], {"kind": "type", "cand": by_n[2]["action"]["cand"], "text": "hello"})
            self.assertTrue(cand_text(2).endswith("editable"))
            self.assertTrue(cand_text(3).startswith("Week"))
            self.assertEqual(by_n[4]["action"]["dir"], "down")
            self.assertTrue(cand_text(5).endswith("editable"))
            self.assertTrue(all(e["split"] == "test" for e in examples))
            self.assertTrue(all(e["verified"] == "weak" for e in examples))
            self.assertEqual(by_n[1]["image"], "20261218T000000-1/obs/000001.jpg")
            s = summary(examples)
            self.assertEqual(s["located"], 5)
            self.assertEqual(s["by_app"], {"Notes": 5})


if __name__ == "__main__":
    unittest.main()
