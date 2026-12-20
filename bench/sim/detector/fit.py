"""Write the detector's model.json: input size, classes, and per-class distance constants.

distance ≈ k / (box height ÷ view height): for an upright object of fixed size seen by a pinhole
camera, box height × distance is constant. k is the median over the training labels (sizes.jsonl,
from toyolo.py), which the game measured exactly, so it's fitted to this game's camera.

  python fit.py DATASET_DIR MODEL.onnx H W
"""
import json, os, statistics, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from collections import defaultdict
from toyolo import CLASSES

ds, model, h, w = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
ks = defaultdict(list)
for line in open(f"{ds}/sizes.jsonl"):
    r = json.loads(line)
    if r["h"] > 0.01 and r["dist"] > 1:
        ks[r["cls"]].append(r["h"] * r["dist"])
dist = {}
for c, v in ks.items():
    v.sort()
    k = statistics.median(v)
    # spread: how far a single estimate is typically off (the middle half of h × dist / k)
    lo, hi = v[len(v) // 4] / k, v[3 * len(v) // 4] / k
    dist[c] = round(k, 3)
    print(f"{c}: k={k:.3f} from {len(v)} boxes, middle half within {lo:.2f}-{hi:.2f} of it")
json.dump({"input": [h, w], "classes": CLASSES, "distance": dist}, open(model.replace(".onnx", ".json"), "w"), indent=1)
print("wrote", model.replace(".onnx", ".json"))
