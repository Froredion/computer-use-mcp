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
