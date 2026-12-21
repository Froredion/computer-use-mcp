# Can a detector for a game be trained without the game's own labels?

`bench/sim` trains its detector from frames the game labels itself (every package, counter and person
is tagged, and the place logs their boxes). An ordinary game won't do that. These scripts test the
alternatives on the same frames, scored against those true labels. Python: the training venv from
`bench/sim/detector` plus `transformers` and `timm`; `DS` is a `toyolo.py` dataset (`images/`, `labels/`).

**An open-vocabulary detector alone** (`teacher.py`, `score.py`; OmDet-Turbo, text prompts such as
"cardboard box", "market stall"): it puts a box on nearly every nearby object (73 of 77 packages at least
3% of the view tall get one), but can't tell which is which. Its best package prompt finds 32% of the
packages with 41% of its boxes right, and a classifier on CLIP embeddings of its boxes, taught with 3,000
named crops, reached only 83% precision and 76% recall on packages.

**Claude labelling** (`label.sh`: 12 frames a `claude -p` call, Sonnet 5.5, about $0.03 a frame):
Claude boxes every package, counter and person it sees. On 230 training frames, the share of its boxes
that match a true one (IoU 0.5): person 81%, package 84%, counter 67%. It mostly leaves out tiny far
things, and counters that fill the view or are cut off at its edge. Points (centres) snapped to the
open-vocabulary detector's boxes were worse for people and counters (the nearest box is often a part:
a head, an awning).

**A detector trained on Claude's labels** (`boxes2yolo.py`, then YOLO11n, 15 epochs, 3 minutes on an
M-series Mac; `evalnear.py` scores objects at least 3% of the view tall, at confidence 0.35):

| Trained on | package P / R | person P / R | counter P / R |
| --- | --- | --- | --- |
| 920 frames, true labels (model3, the one `walk_to` uses) | 0.88 / 0.96 | 0.96 / 0.91 | 0.93 / 0.81 |
| 230 frames, true labels | 0.91 / 0.94 | 0.95 / 0.83 | 0.85 / 0.64 |
| The same 230 frames, Claude's labels ($6.44) | **0.92 / 0.95** | **0.96 / 0.78** | 0.96 / 0.39 |

Packages and people come out as well as from true labels. Counters lag: fewer examples (161 boxes) and
Claude's weaker boxes for them; more frames are the cheap fix. mAP50 over all sizes: 0.69 from Claude's
labels, 0.75 from true labels on the same frames.

**Apache-licensed alternatives to YOLO** (same 230 frames of Claude's labels, `rtdetr.py`, 40 epochs;
speed through the server's onnxruntime path on an M-series Mac):

| Model | ms a frame | package P / R | person P / R | counter P / R |
| --- | --- | --- | --- | --- |
| YOLO11n (AGPL) | 8 (CoreML) | 0.92 / 0.95 | 0.96 / 0.78 | 0.96 / 0.39 |
| RT-DETRv2-r18 | 66 (CoreML), 73 (CPU) | 0.85 / 0.92 | 0.94 / 0.77 | 0.75 / 0.55 |
| D-FINE-N | 19 (CPU; CoreML fails on one layer) | 0.71 / 0.94 | 0.77 / 0.76 | 0.51 / 0.57 |

RT-DETR is accurate but too slow for walking; D-FINE-N is fast enough but less precise at these
settings. YOLO11n is used, with Ultralytics kept to the separate trainer (`trainer/`), which the server
only runs as a program.
