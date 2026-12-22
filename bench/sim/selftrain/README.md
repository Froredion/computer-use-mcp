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

## End to end: `train_detector` in a session

`node bench/sim/job.mjs --train` starts the job with no detector and tells Claude to train one first
(`COMPUTER_USE_MCP_TRAINER_PYTHON` set, each run in a fresh training folder):

| Layout | Frames | Labelling | mAP50 package / counter / person | Whole run | Calls (screenshots) | Claude's cost | Result |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 202 | 144 | $0.78 | 0.75 / 0.17 / 0.99 | 342 s | 7 (0) | $0.04 | 3/3 delivered |
| 203 | 191 | $1.01 | 0.94 / 0.58 / 0.95 | 739 s | 51 (16) | $0.41 | 3/3 delivered |
| 205 | 191 | $1.01 | 1.00 / – / 1.00 | 447 s | 19 (2) | $0.12 | 3/3 delivered |

(– : no counter in that run's held-out frames.) What it took to get there:
- Labelling with the frames inside the message, one turn, `--tools ""`: $0.07 for 12 frames. Having
  Claude read each frame with the Read tool cost about 15 times as much.
- Holding out runs of consecutive frames for scoring: neighbouring frames are near copies, so a random
  split scored counters 0.88 while they were found a tenth of the time in play.
- A model trained on a couple of hundred frames has seen few close-ups, and the game's "E Pick up"
  prompt covers a package once it's in reach: the detector loses it in the last steps. Walks used to
  look for it by walking on, past it; now a big thing that vanishes right ahead ends the walk there and
  the press is tried, counted only if it brings up text ("Picked up a package (carrying 1)"). Before
  that, layout 202 took 126 calls and 42 screenshots, and once failed outright.

## Learning during the job (`COMPUTER_USE_MCP_LEARN=1`, opt-in)

With it on, walks with a self-trained model keep the frames where the detector lost or barely saw what
it was following (in `<training root>/pending`). Once 24 are kept, `computer-use-mcp retrain ROOT` starts
on its own, detached so it outlives the session: Claude labels them, the trainer trains on them plus all
the earlier frames, and the next walk or `detect` switches to the new model.

Six sessions one after another (layouts 206–211), starting from a 144-frame model, ran three retrains
($0.12–0.23 of labelling each, 25–64 new frames). Jobs: 5 of 6 passed, but too unevenly (198–1236 s) to
show a trend. Scored on the game's true labels (60 frames, objects at least 3% of the view tall), the
four model generations stayed about the same: package recall 0.90–0.94, person 0.65–0.74, counter
0.13–0.22. So it is off by default.

Why counters lag: on those 60 frames, Claude's counter boxes were right 90–94% of the time, but it
found only about half the counters (`labtest/`: 0.48 with "the DROP-OFF counter", 0.54 described by its
look: "a market stall: a wooden table top on a white front, two wooden posts, a striped awning above and
a white DROP-OFF sign"). The ones it missed were almost all small and far (3–10% of the view tall); it
found the close ones. With few counters in a couple of hundred frames, the detector learns them least.
The tool's description now asks for things described by their look, and the labelling prompt asks for
ones cut off at the edge or filling the frame.
