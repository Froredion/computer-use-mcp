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
