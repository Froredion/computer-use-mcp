#!/usr/bin/env python3
"""
Train a game detector for computer-use-mcp from labelled frames, and export it for the server.

A separate program on purpose: it uses Ultralytics YOLO (AGPL-3.0), which the server never imports or
ships. train_detector runs it as a subprocess with the Python in COMPUTER_USE_MCP_TRAINER_PYTHON; it
can also be run by hand:

    python train.py --frames DIR --labels labels.jsonl --classes package,counter,person --out DIR

labels.jsonl, one frame a line: {"image": "f-0001.jpg", "boxes": [{"class": "package", "box": [x0, y0, x1, y1]}]}
(pixels of that image). Writes OUT/model.onnx and OUT/model.json ({"input": [h, w], "classes": [...]}),
and prints one JSON line per stage and epoch, for the server to follow.
"""
import argparse, json, os, shutil, sys

p = argparse.ArgumentParser()
p.add_argument('--frames', required=True)
p.add_argument('--labels', required=True)
p.add_argument('--classes', required=True, help='comma-separated, in the order the model will number them')
p.add_argument('--out', required=True)
p.add_argument('--epochs', type=int, default=15)
p.add_argument('--imgsz', type=int, default=960)
p.add_argument('--base', default='yolo11n.pt', help='weights to start from (downloaded by Ultralytics if missing)')
a = p.parse_args()

def say(**kw):
    print(json.dumps(kw), flush=True)

try:
    from ultralytics import YOLO
    from PIL import Image
except ImportError as e:
    say(stage='error', error=f'{e}: install ultralytics (pip install ultralytics onnx onnxslim)')
    sys.exit(2)

classes = [c.strip() for c in a.classes.split(',') if c.strip()]
rows = [json.loads(l) for l in open(a.labels) if l.strip()]
if len(rows) < 20:
    say(stage='error', error=f'only {len(rows)} labelled frames: need at least 20')
    sys.exit(2)

# A YOLO dataset beside the output: one run of consecutive frames in ten held out to score the model on
# (neighbouring frames are near copies: holding out single frames would score it on what it trained on)
ds = os.path.join(a.out, 'ds')
shutil.rmtree(ds, ignore_errors=True)
for split in ('train', 'val'):
    os.makedirs(os.path.join(ds, 'images', split))
    os.makedirs(os.path.join(ds, 'labels', split))
rows.sort(key=lambda r: r['image'])
run = max(1, min(12, len(rows) // 40))
held = {i for i in range(len(rows)) if (i // run) % 10 == 9} or set(range(len(rows) - max(2, len(rows) // 10), len(rows)))
boxes = 0
for i, r in enumerate(rows):
    split = 'val' if i in held else 'train'
    src = os.path.join(a.frames, r['image'])
    with Image.open(src) as im:
        w, h = im.size
    os.symlink(os.path.abspath(src), os.path.join(ds, 'images', split, r['image']))
    lines = []
    for b in r.get('boxes', []):
        if b.get('class') not in classes:
            continue
        x0, y0, x1, y1 = [float(v) for v in b['box']]
        x0, x1 = max(0, min(x0, x1)), min(w, max(x0, x1))
        y0, y1 = max(0, min(y0, y1)), min(h, max(y0, y1))
        if x1 - x0 < 2 or y1 - y0 < 2:
            continue
        lines.append(f'{classes.index(b["class"])} {(x0 + x1) / 2 / w:.5f} {(y0 + y1) / 2 / h:.5f} {(x1 - x0) / w:.5f} {(y1 - y0) / h:.5f}')
        boxes += 1
    with open(os.path.join(ds, 'labels', split, os.path.splitext(r['image'])[0] + '.txt'), 'w') as f:
        f.write('\n'.join(lines) + ('\n' if lines else ''))
with open(os.path.join(ds, 'data.yaml'), 'w') as f:
    f.write(f'path: {os.path.abspath(ds)}\ntrain: images/train\nval: images/val\nnames:\n' + ''.join(f'  {i}: {c}\n' for i, c in enumerate(classes)))
say(stage='dataset', frames=len(rows), boxes=boxes)

model = YOLO(a.base)
model.add_callback('on_fit_epoch_end', lambda t: say(stage='epoch', epoch=t.epoch + 1, epochs=a.epochs, map50=round(float(t.metrics.get('metrics/mAP50(B)', 0)), 3)))
device = 'mps' if sys.platform == 'darwin' else ('0' if __import__('torch').cuda.is_available() else 'cpu')
model.train(data=os.path.join(ds, 'data.yaml'), imgsz=a.imgsz, epochs=a.epochs, batch=8, device=device, project=a.out, name='run', exist_ok=True, workers=2, plots=False, verbose=False)

# Exported at the training width, for a view about 2.2:1 like a game window (the height a multiple of 32)
eh = (a.imgsz * 46 // 100 + 31) // 32 * 32
onnx = YOLO(os.path.join(a.out, 'run', 'weights', 'best.pt')).export(format='onnx', imgsz=(eh, a.imgsz), simplify=True, opset=17)
shutil.copy(onnx, os.path.join(a.out, 'model.onnx'))
with open(os.path.join(a.out, 'model.json'), 'w') as f:
    json.dump({'input': [eh, a.imgsz], 'classes': classes}, f, indent=1)
# How well each class came out, on the held-out frames (a weak one needs more frames showing it)
per = {}
try:
    m = YOLO(os.path.join(a.out, 'run', 'weights', 'best.pt')).val(data=os.path.join(ds, 'data.yaml'), imgsz=a.imgsz, device=device, plots=False, verbose=False)
    per = {classes[i]: round(float(v), 3) for i, v in zip(m.box.ap_class_index, m.box.ap50)}
except Exception as e:
    say(stage='warning', warning=f'per-class scores unavailable: {e}')
counts = {}
for r in rows:
    for b in r.get('boxes', []):
        if b.get('class') in classes:
            counts[b['class']] = counts.get(b['class'], 0) + 1
say(stage='done', model=os.path.join(a.out, 'model.onnx'), map50_by_class=per, boxes_by_class=counts)
