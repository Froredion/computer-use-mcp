"""python3 -m unittest discover -s policy/tests"""
import json
import os
import sys
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from cu_policy.evaluate import coverage_curve, report, run, threshold_for  # noqa: E402
from cu_policy.label import SCHEMA, apply_labels, episode_prompt, episodes, label_episode, request_params  # noqa: E402
from cu_policy.scorers import LexicalScorer  # noqa: E402

CANDS = [
    {"text": "Day | RadioButton | top-left", "bounds": [0, 0, .1, .1], "flags": [1, 0, 0, 0], "role": "AXRadioButton"},
    {"text": "Week | RadioButton | top-left", "bounds": [0, 0, .1, .1], "flags": [1, 0, 0, 0], "role": "AXRadioButton"},
    {"text": "Month | RadioButton | top-center", "bounds": [0, 0, .1, .1], "flags": [1, 0, 0, 0], "role": "AXRadioButton"},
    {"text": "Search | Button | top-right", "bounds": [0, 0, .1, .1], "flags": [1, 0, 0, 0], "role": "AXButton"},
    {"text": "icon | close button | Button | top-left", "bounds": [0, 0, .1, .1], "flags": [1, 0, 0, 0], "role": "AXButton"},
]


def example(n, cand, session="s1", app="Calendar", instruction=None, verified="strong", kind="click"):
    return {"id": f"{session}/{n}", "session": session, "n": n, "app": app, "window": "Calendar", "split": "test",
            "candidates": CANDS, "action": {"kind": kind, "cand": cand}, "verified": verified,
            "instruction": instruction, "subgoal": None}


class LabelTest(unittest.TestCase):
    def test_episodes_split_on_session_app_and_gaps(self):
        exs = [example(1, 0), example(2, 1), example(5, 2), example(6, 2, app="Notes"), example(1, 0, session="s2")]
        self.assertEqual([[e["id"] for e in ep] for ep in episodes(exs)],
                         [["s1/1", "s1/2"], ["s1/5"], ["s1/6"], ["s2/1"]])

    def test_prompt_names_elements_and_actions(self):
        p = episode_prompt([example(1, 2), dict(example(2, -1, kind="key"), action={"kind": "key", "cand": -1, "key": "cmd+n"})])
        self.assertIn("App: Calendar", p)
        self.assertIn("#2 [Month | RadioButton | top-center]", p)
        self.assertIn("Step 1: action: click on element #2 [Month", p)
        self.assertIn("Step 2: action: press cmd+n", p)
        params = request_params([example(1, 2)])
        self.assertEqual(params["model"], "claude-opus-5-5")
        self.assertEqual(params["output_config"]["format"]["schema"], SCHEMA)

    def test_apply_labels(self):
        ep = [example(1, 2), example(2, 3)]
        n = apply_labels(ep, {"steps": [{"n": 1, "instruction": "Click the Month tab"}],
                              "subgoals": [{"first": 1, "last": 2, "subgoal": "Find an event"}]})
        self.assertEqual(n, 1)
        self.assertEqual(ep[0]["instruction"], "Click the Month tab")
        self.assertEqual([e["subgoal"] for e in ep], ["Find an event", "Find an event"])

    def test_label_episode_with_a_stub_client(self):
        sent = {}
        labels = {"steps": [{"n": 1, "instruction": "Click Month"}], "subgoals": []}

        def create(**kw):
            sent.update(kw)
            return SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=json.dumps(labels))])

        client = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(create=create)))
        self.assertEqual(label_episode(client, [example(1, 2)]), labels)
        self.assertEqual(sent["fallbacks"], "default")
        self.assertEqual(sent["betas"], ["server-side-fallback-2026-07-01"])

        refused = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(
            create=lambda **kw: SimpleNamespace(stop_reason="refusal", content=[]))))
        with self.assertRaises(RuntimeError):
            label_episode(refused, [example(1, 2)])


class EvaluateTest(unittest.TestCase):
    def test_lexical_scorer_finds_the_named_element(self):
        s = LexicalScorer()
        for instruction, want in (("Click the Month tab", 2), ("Switch to week view", 1),
                                  ("Search the calendar", 3), ("Close the window", 4)):
            scores = s.score(instruction, CANDS)
            self.assertEqual(max(range(len(scores)), key=scores.__getitem__), want, instruction)

    def test_report_and_threshold(self):
        exs = [example(1, 2, instruction="Click the Month tab"), example(2, 1, instruction="Pick week"),
               example(3, 0, instruction="Open settings"),  # nothing matches: wrong, small margin
               example(4, 2, instruction="Month", verified="none"),  # unverified: not scored
               example(5, 2)]  # no instruction: not scored
        rows = run(LexicalScorer(), exs)
        self.assertEqual(len(rows), 3)
        r = report(rows)
        self.assertEqual(r["steps"], 3)
        self.assertAlmostEqual(r["top1"], 0.667, places=3)
        p = threshold_for(rows, 0.99)
        self.assertIsNotNone(p)
        self.assertEqual(p["accuracy"], 1.0)
        self.assertAlmostEqual(p["coverage"], 2 / 3)
        self.assertEqual(coverage_curve([]), [])


if __name__ == "__main__":
    unittest.main()
