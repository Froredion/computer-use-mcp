# Plan: a small action policy that trains itself

Agreed 2026-12-18. Status lines are updated as phases land.

## Why

Most of an agent's time goes on model round trips (seconds each), not on actions (milliseconds). Replay
already removes the model for jobs seen before. This plan adds a middle tier for jobs that are *nearly*
routine: a small local model that carries out one subgoal at a time, step by step, at about 50–200 ms per
step, and hands back to Claude when it isn't sure. Every hand-back becomes training data, so it should
hand back less often over time.

```
Claude (plan, decompose) ── subgoal ──▶ 0. replay a saved script   (no model)
      ▲         ▲                       1. small policy            (local, ms per step)
      │         └── done + verified ───        │ click · type · scroll · drag
      └── escalate (low margin, stuck, risky)  ▼
                                          computer ── screenshot + ui_tree ──▶ back to the policy
escalation solved by Claude ─▶ dataset ─▶ retrain on this machine ─▶ ship only if the held-out set and bench/real improve
```

The policy's shape is fixed, the model isn't: candidates come from ui_tree (and OCR where the tree is
thin), a small scorer picks one or says "done" or "escalate", and nothing decodes tokens. Which scorer
is decided by measurement on our own data, starting from the cheapest:
1. text only: a small cross-encoder over (subgoal, candidate text), which runs in milliseconds on CPU
   and on Windows;
2. text plus a small image crop of each candidate, if the held-out set shows text alone isn't enough;
3. a full-screen vision encoder (GUI-JEPA-style, arXiv 2610.36877) only if apps with poor trees need it.
GUI-JEPA is a reference point, not a dependency.

## Rules that hold throughout

- Windows and macOS both; nothing Mac-only by design.
- Recording is opt-in and local. Nothing typed that looks like a credential is kept, and `type_secret` is
  never recorded.
- Train only on verified outcomes: steps in a script that passed its final `wait_for`/`assert`, and steps
  Claude took to resolve an escalation that were then verified. Never on what the small model merely
  believed worked.
- A retrained model replaces the current one only if it scores better on a fixed held-out set and doesn't
  regress `bench/real`.
- Big files (traces, datasets, weights) go on the external SSD on this Mac. The MCP server must keep
  working when the SSD is unplugged.

## Phases

### 1. Record traces
Opt-in (`COMPUTER_USE_MCP_TRACE_DIR`). Before each acting step (click, click_text, type, paste, key, scroll,
drag), whether from a single call or inside `run_script`, save a screenshot and the structured
accessibility tree; after it, save the outcome. Checks (`wait_for`, `assert`) and script results are
recorded too, so verification can be worked out later.
Done when: a normal session on macOS and on Windows produces usable traces, credentials are redacted
(tests), and the overhead per step is measured and acceptable.

### 2. Build the dataset
Offline script: traces → examples of (screenshot, candidate elements, subgoal, action → candidate and
argument, verified or not). Subgoals are missing from raw traces, so Claude labels them afterwards
(hindsight labelling: "what did steps 4–7 achieve?"). Split by app and by date for a held-out set.
Done when: a few hundred verified examples exist and the held-out split is frozen.

### 3. Baselines and a spike
- Score a no-training baseline (text match between subgoal and candidate labels) on the held-out set.
- Run the GUI-JEPA checkpoint on Apple Silicon (MPS) from the SSD and time it, to learn what the encoder
  costs here.
- Decide how the model runs inside the server: a Python sidecar (PyTorch) or ONNX Runtime in Node
  (CoreML on macOS, DirectML/CPU on Windows).
Done when: we know the baseline's accuracy and the per-step latency on both machines.

### 4. Train the first policy
The cheapest scorer from the list above that beats the phase-3 baseline on the held-out set, plus "done"
and "escalate" outputs. Trained on this Mac.

### 5. Put it in the loop
A new action (working name `run_subgoal`): Claude passes a subgoal and a check that proves it's done (a
`wait_for`/`assert`). The policy acts and observes until the check passes, or escalates on a small margin
between its top two candidates, a screen that didn't change, a repeated action, an exhausted step budget,
or a risky action (delete, send, pay, close unsaved). An escalation returns the ui_tree and what was
tried, and Claude's next actions are recorded as the label for that state.
Done when: bench/real jobs run through it with fewer Claude calls and no drop in pass rate.

### 6. Close the loop
Scheduled retraining from new verified data, gated as above. Track the escalation rate per app; it should
fall over time. Share learned policies through fleet memory once that is safe.

## Status

- 2026-12-18: plan agreed. Phase 1 recorder built (`src/utils/trace.ts`, `COMPUTER_USE_MCP_TRACE_DIR`): tests pass, checked on this Mac's real screen (about 80 ms per acting step, 90 KB JPEG + 1–100 KB tree per step). Still to do for phase 1: check it on Windows, and record some real sessions.
- 2026-12-18: phase 2 builder built (`policy/build_dataset.py`, tests in `policy/tests`); observations now
  record the cursor, so clicks with no coordinate can be placed. It waits on real recorded sessions.
  Hindsight subgoal labelling isn't built yet.
- 2026-12-18: phase 3 spike done (`policy/README.md`): the released GUI-JEPA runs on this Mac's GPU at about
  85 ms per step in bf16 (3.2 GB, 8 s to load), 525 ms on CPU. Its Android action set (back, home,
  open_app) must be replaced with desktop actions. Still to do: the text-match baseline (needs data),
  timing on Windows, and choosing sidecar vs ONNX.
- 2026-12-18: GUI-JEPA is no longer the planned model, only a reference; start with a text-only scorer.
- 2026-12-18: hindsight labeller (`policy/label_subgoals.py`, text only, `claude-opus-5-5`), the evaluation with
  escalation thresholds (`policy/evaluate.py`) and the text scorer's training (`policy/train_text_scorer.py`)
  built and checked end to end on synthetic data. The text scorer takes 6–17 ms per step on CPU. Everything
  now waits on recorded sessions; the labeller also needs API credentials (Infisical was unreachable).
- 2026-12-19: phase 5 started. `run_subgoal` (`src/utils/subgoal.ts`) takes `[{target, value?}]`, grounds each target among
  the window's labelled controls with a swappable scorer (text matching for now), sets it by role (text field, dropdown,
  radio group, checkbox, button), reads it back, and hands back to Claude on no match, a close second, a risky button
  or a value that didn't stick, with the candidates and the window's outline. Live on the bench's vendor form in
  Safari: one call fills and saves a 13-field vendor in about 10 s, every field verified (3/3 from a cold start). Its
  steps are recorded with the subgoal as the label and per-subgoal read-back verification, so they need no hindsight
  labelling: 4 short sessions gave 132 strong examples.
- 2026-12-19: A2-vendors, Sonnet 5.5, 3 cold runs each. Without a hint Claude never used run_subgoal (70 s, Claude 42 s,
  41 calls, $0.27). With one sentence in the server instructions it used it for every vendor (59 s, Claude 29 s,
  36 calls, $0.21; the two clean runs 49–54 s, 27 calls, $0.16). One run handed back correctly when Safari's
  "Hide My Email" sheet covered the form. What's left: Claude still screenshots after a verified run_subgoal,
  and text entry costs ~0.7 s a field.
