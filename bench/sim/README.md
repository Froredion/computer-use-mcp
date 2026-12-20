# First-person simulation benchmark (Roblox Studio, macOS)

Can an agent do a first-person job that needs walking, not just aiming: find things in a busy
3D scene, walk up to them, interact, carry them somewhere? This bench answers it in a Roblox place
it builds itself, and checks results with the game's own log, never with what the model says.

The job: a village with houses, trees, lamps, a red car, wooden crates (decoys), people walking
about, cardboard packages lying around, and a DROP-OFF counter. Pick up three packages (walk up, press
E) and deliver them at the counter (walk up, press E).

## The pieces

- `place.mjs` writes the place. Everything the detector should know carries a CollectionService
  tag (`person`, `package`, `counter`), so the place can label its own training images. Two modes:
  **label** (a scripted camera visits random views and prints, for each tagged object, its on-screen
  box, how much of it is unblocked and how far it is) and **play** (first person, walking, a
  "Pick up" / "Drop off" prompt on E, NPCs wandering, and a log of pick-ups and deliveries).
- `label.mjs` captures a training set from label mode: a screenshot per view plus the game's
  ground truth. No hand labelling.
- `detector/` turns captures into a YOLO dataset (`toyolo.py`), trains and exports an ONNX model
  (`train.sh`), and fits per-class distance constants from the game's exact distances (`fit.py`).
- `probes.mjs` is the stability test, with no model: it calls the real server's `walk_to` exactly
  as a model would, round after round, on new layouts, and counts what the game logged.
- `job.mjs` has Claude (`claude -p`, only this server) do the whole job, with or without the
  detector, scored by deliveries in the game's log.

## How walking works

With `COMPUTER_USE_MCP_DETECTOR` set to a model, the server offers two more actions:

- `detect`: what is in view, as text (class, box, centre, rough distance), in milliseconds.
- `walk_to` (`text`: the class; `coordinate`: which one, else the nearest; `distance`; `press`):
  a loop on the server finds the object, turns to it, holds forward, re-centres it every frame,
  steps aside when it stops getting closer, and stops when the box's size says it's close; then
  presses the key and says whether the object is still there. One call for what otherwise takes a
  screenshot and a turn or walk per step.

The loop (`src/utils/walk.ts`) measures the game's turn rate on the first turn and remembers it,
waits for the screen to show a turn before trusting the next frame (games lag input by a few
frames), tracks the target from where its own turn should have moved it, and takes short steps
once close so it doesn't walk past. Input goes through long-lived helpers: on macOS the perception
helper's `input` command (0.16 ms a call, where a process per move cost 59 ms), on Windows the input
helper's player with `keep` so a key stays down between calls.

`src/utils/walk.test.ts` runs it against a simulated world with a deliberately bad detector: 300
random worlds with 15% of frames missed, boxes jittered 6%, 80 ms of lag, unknown turn rates,
moving targets and obstacles.

## Running it

Needs macOS, Roblox Studio signed in, Accessibility and Screen Recording for the terminal, and for
training a Python with `ultralytics onnx onnxslim`. The server needs `onnxruntime-node`
(`npm install onnxruntime-node`; it's optional, loaded only when a detector is set).

```sh
npm run build
# 1. Self-labelled data: 3 layouts to train on, 1 to test on
for s in 21 22 23; do node bench/sim/label.mjs caps/lab-$s $s 230; done
node bench/sim/label.mjs caps/lab-24 24 60
# 2. Train, export, fit distances -> out/sim-detector.onnx + .json
PY=python sh bench/sim/detector/train.sh out caps/lab-21 caps/lab-22 caps/lab-23 -- caps/lab-24
# 3. Stability: walk_to with no model, 2 rounds of 3 packages + a delivery per layout
COMPUTER_USE_MCP_DETECTOR=out/sim-detector.onnx node bench/sim/probes.mjs --launches 5
# 4. The job with Claude, with and without the detector
COMPUTER_USE_MCP_DETECTOR=out/sim-detector.onnx node bench/sim/job.mjs --label detector --reps 3
node bench/sim/job.mjs --label screenshots --reps 3
```

It takes over the screen and kills Studio between runs; it won't start while Studio is open.
