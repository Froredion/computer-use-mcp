"""Turn label.mjs captures into a YOLO dataset. Classes are the place's tags, in CLASSES order.

  python toyolo.py OUT_DIR CAPTURE_DIR:train [CAPTURE_DIR:val ...]

An object is labelled when at least MIN_SEEN of it is unblocked; mostly hidden ones are left out (a
detector taught to see through walls would send a walking player into them). Also writes
sizes.jsonl: each labelled box's height and width (as fractions of the view's height; null where cut
  off by the view's edge) and its true distance,
which fit.py turns into a per-class distance estimate.
"""
import json, os, re, sys
import numpy as np
from PIL import Image

CLASSES = ["person", "package", "counter"]
W = 1280
MIN_SEEN = 0.3
LINE = re.compile(r"(\w+):(\w+)=(-?\d+),(-?\d+),(-?\d+),(-?\d+),([\d.]+),([\d.]+)")


def viewport(src):
    a = np.asarray(Image.open(f"{src}/calib.png").convert("RGB")).astype(int)
    ys, xs = np.nonzero((a[:, :, 0] > 230) & (a[:, :, 1] < 40) & (a[:, :, 2] > 230))
    return xs.min(), ys.min(), xs.max() + 1, ys.max() + 1


def convert(src, dst, split, sizes):
    x0v, y0v, x1v, y1v = viewport(src)
    s = W / (x1v - x0v)
    h = round((y1v - y0v) * s)
    os.makedirs(f"{dst}/images/{split}", exist_ok=True)
    os.makedirs(f"{dst}/labels/{split}", exist_ok=True)
    tag = os.path.basename(os.path.normpath(src))
    n = boxes = 0
    for line in open(f"{src}/truth.txt"):
        k = int(re.search(r"k=(\d+)", line).group(1))
        path = next((p for p in (f"{src}/view-{k}.jpg", f"{src}/view-{k}.png") if os.path.exists(p)), None)
        if not path:
            continue
        img = Image.open(path).convert("RGB").crop((x0v, y0v, x1v, y1v)).resize((W, h))
        img.save(f"{dst}/images/{split}/{tag}-{k}.jpg", quality=90)
        rows = []
        for cls, _name, a, b, c, d, seen, dist in LINE.findall(line):
            if cls not in CLASSES or float(seen) < MIN_SEEN:
                continue
            # truth is in viewport points; the screenshot has 2 pixels a point
            bx0, by0, bx1, by1 = [float(v) * 2 * s for v in (a, b, c, d)]
            full_h, full_w = (by1 - by0) / h, (bx1 - bx0) / h
            cut_y, cut_x = by0 <= 0 or by1 >= h, bx0 <= 0 or bx1 >= W
            bx0, by0, bx1, by1 = max(0, bx0), max(0, by0), min(W, bx1), min(h, by1)
            if bx1 - bx0 < 2 or by1 - by0 < 4:
                continue
            i = CLASSES.index(cls)
            rows.append(f"{i} {(bx0 + bx1) / 2 / W:.5f} {(by0 + by1) / 2 / h:.5f} {(bx1 - bx0) / W:.5f} {(by1 - by0) / h:.5f}")
            # A size not cut by the view's edge says how far it is: the height, else the width
            if not cut_y or not cut_x:
                sizes.write(json.dumps({"cls": cls, "h": None if cut_y else full_h, "w": None if cut_x else full_w, "dist": float(dist)}) + "\n")
        open(f"{dst}/labels/{split}/{tag}-{k}.txt", "w").write("\n".join(rows) + ("\n" if rows else ""))
        n += 1
        boxes += len(rows)
    print(f"{src} -> {split}: {n} images, {boxes} boxes")


if __name__ == "__main__":
    dst = sys.argv[1]
    with open(f"{dst}/sizes.jsonl", "a") as sizes:
        for arg in sys.argv[2:]:
            src, split = arg.rsplit(":", 1)
            convert(src, dst, split, sizes)
    names = "".join(f"  {i}: {c}\n" for i, c in enumerate(CLASSES))
    open(f"{dst}/data.yaml", "w").write(f"path: {dst}\ntrain: images/train\nval: images/val\nnames:\n{names}")
