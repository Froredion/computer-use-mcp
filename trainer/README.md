# trainer

Trains a detector for the server's `detect` and `walk_to` from frames Claude has labelled
(`train_detector` collects and labels them, then runs this). It is kept apart from the server on
purpose: it uses [Ultralytics YOLO](https://github.com/ultralytics/ultralytics), which is AGPL-3.0, and
the server only runs it as a separate program; nothing here is imported by or shipped in the npm package.

Setup, once: a Python 3.10+ with Ultralytics, and the server pointed at it.

```sh
python3 -m venv ~/.computer-use-mcp/trainer-venv
~/.computer-use-mcp/trainer-venv/bin/pip install ultralytics onnx onnxslim
# in the MCP server's environment:
COMPUTER_USE_MCP_TRAINER_PYTHON=~/.computer-use-mcp/trainer-venv/bin/python
```

Training 15 epochs on about 200 frames takes a few minutes on an Apple-silicon Mac. Ultralytics states
that models trained with it are also covered by its licence; check that before shipping a trained model.

With `COMPUTER_USE_MCP_LEARN=1` as well, walks with a model trained this way keep the frames where the
detector lost what it was following, and once 24 are kept the server starts `computer-use-mcp retrain
ROOT` on its own (detached) to label them and train again; the next walk switches to the new model.
Off by default: it spends labelling in the background, and in a first test it didn't yet score better
(see `bench/sim/selftrain`).
