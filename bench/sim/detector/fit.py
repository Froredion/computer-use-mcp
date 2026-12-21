"""Write the detector's model.json: input size, classes, and per-class distance constants.

distance ≈ k / (box height ÷ view height), and by width likewise (distance_w): for an upright object of fixed size seen by a pinhole
camera, box height × distance is constant. k is the median over the training labels (sizes.jsonl,
from toyolo.py), which the game measured exactly, so it's fitted to this game's camera.

  python fit.py DATASET_DIR MODEL.onnx H W
"""
import json, os, statistics, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from collections import defaultdict
from toyolo import CLASSES

ds, model, h, w = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
out = {"input": [h, w], "classes": CLASSES}
# By height, and by width (for a box cut off at the top or bottom, as something close up is; a
# width varies more with the angle it's seen from, so it's the second choice)
for key, size in (("distance", "h"), ("distance_w", "w")):
    ks = defaultdict(list)
    for line in open(f"{ds}/sizes.jsonl"):
        r = json.loads(line)
        if r.get(size) and r[size] > 0.01 and r["dist"] > 1:
            ks[r["cls"]].append(r[size] * r["dist"])
    out[key] = {}
    for c, v in ks.items():
        v.sort()
        k = statistics.median(v)
        # spread: how far a single estimate is typically off (the middle half of size × dist / k)
        lo, hi = v[len(v) // 4] / k, v[3 * len(v) // 4] / k
        out[key][c] = round(k, 3)
        print(f"{c} by {size}: k={k:.3f} from {len(v)} boxes, middle half within {lo:.2f}-{hi:.2f} of it")
json.dump(out, open(model.replace(".onnx", ".json"), "w"), indent=1)
print("wrote", model.replace(".onnx", ".json"))
