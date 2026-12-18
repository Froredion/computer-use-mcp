# Action policy tools

Offline tools for the small local action policy described in `docs/action-policy-plan.md`. Nothing
here runs inside the MCP server.

- `cu_policy/candidates.py`: turns a trace's accessibility tree (macOS AX or Windows UIA) into
  candidate elements in GUI-JEPA's format (normalised box, four flags, a text label).
- `cu_policy/dataset.py`, `build_dataset.py`: turns traces recorded with
  `COMPUTER_USE_MCP_TRACE_DIR` into training examples, one JSON line per acting step, with the
  action mapped to a candidate and how well it was verified (`strong`, `weak`, `none`, `failed`):

  ```sh
  python3 policy/build_dataset.py /Volumes/KINGSTON/datasets/cu-traces examples.jsonl --test-app "Roblox Studio"
  ```

- `label_subgoals.py` (`cu_policy/label.py`): hindsight labelling. Sends each episode to Claude
  (`claude-opus-5-5`, structured JSON output) as text only: the action and the labels of the
  elements on screen, never screenshots. Writes a per-step instruction ("Click the Month tab") and
  per-stretch subgoals. `--dry-run` shows the request without sending it. Needs `pip install
  anthropic` and `ant auth login` (or `ANTHROPIC_API_KEY`). Window labels and typed text (already
  redacted for credentials) go to the API, so run it only on traces you're fine sending.
- `evaluate.py` (`cu_policy/scorers.py`, `cu_policy/evaluate.py`): scores a scorer on labelled
  examples. Top-1/top-3 accuracy, and for target accuracies (90/95/99 %) the score margin to
  escalate below and the share of steps the policy would handle without Claude. The default
  scorer is the word-overlap baseline (standard library); `--model DIR` scores a cross-encoder.
- `train_text_scorer.py`: fine-tunes a MiniLM cross-encoder
  (`cross-encoder/ms-marco-MiniLM-L-6-v2`) on (instruction, candidate text) with a listwise loss,
  keeping the epoch with the best val top-1.
- `experiments/gui_jepa_spike.py`: runs the released GUI-JEPA pipeline on one trace observation and
  times each part. It needs the GUI-JEPA code and weights and a Python 3.11 environment with PyTorch
  (see its docstring). Keep all of that on the external drive.
- Tests: `npm run test:policy` (standard library only).

## Spike results (2026-12-18, Apple M6, 16 GB)

The released GUI-JEPA bundle (Android-trained) on a Calendar observation from this Mac, with 11
candidates (19 actions), median of 15 steps after 5 warm-up steps:

| Device | Step | ViT-L encoder | Predictor + head | Memory |
| --- | --- | --- | --- | --- |
| Apple GPU (MPS), bf16 autocast | 85 ms | 25 ms | 52 ms | 3.2 GB |
| Apple GPU (MPS), fp32 | 205 ms | 37 ms | 158 ms | 3.2 GB |
| CPU, fp32 | 525 ms | 103 ms | 405 ms | – |

Loading takes about 8 s, so it has to stay resident (a sidecar process), not start per call. The
predictor runs once per candidate action, so its cost grows with the number of candidates.

The picks on that screen were three samples, not an evaluation:
"click continue" went to the Continue button with a large margin between the top two scores (2.75).
"search calendar" and "close the window" went to Android actions (`navigate_back`, `wait`), which
don't exist on a desktop, with small margins (0.2–0.3). That is the behaviour escalation needs:
confident when right, unsure when wrong. The action set has to be replaced with desktop actions
(keys, shortcuts, menus) before training.

## Text scorer timing (2026-12-18, Apple M6)

The fine-tuned MiniLM cross-encoder (22M parameters) per step, median of 30: 6 ms on CPU with 11
candidates, 17 ms with 40; 3–6 ms on the Apple GPU. About 15–30× faster than GUI-JEPA on the same
machine, and it needs no GPU, so the Windows laptop can run it too. The pipeline (baseline,
training, evaluation) was checked end to end on synthetic instructions only; those score 100 %
because they repeat the labels word for word, so they say nothing about accuracy on real data.
