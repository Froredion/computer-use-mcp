import sys, json
res = json.load(open(sys.argv[1]))
def iou(a, b):
    ix = max(0, min(a[2], b[2]) - max(a[0], b[0])); iy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    i = ix*iy; u = (a[2]-a[0])*(a[3]-a[1]) + (b[2]-b[0])*(b[3]-b[1]) - i
    return i/u if u > 0 else 0
for c in ['person', 'package', 'counter']:
    # per prompt and for the class (any prompt), at thresholds
    prompts = sorted({d['prompt'] for r in res.values() for d in r['dets'] if d['cls'] == c})
    for p in prompts + ['ANY']:
        for th in [0.15, 0.25, 0.35, 0.5]:
            tp = fp = fn = 0
            for r in res.values():
                T = [t['box'] for t in r['truth'] if t['cls'] == c]
                D = sorted([d for d in r['dets'] if d['cls'] == c and d['score'] >= th and (p == 'ANY' or d['prompt'] == p)], key=lambda d: -d['score'])
                used = set()
                for d in D:
                    best = max(range(len(T)), key=lambda i: iou(d['box'], T[i]) if i not in used else -1, default=None)
                    if best is not None and best not in used and iou(d['box'], T[best]) >= 0.5:
                        used.add(best); tp += 1
                    else:
                        fp += 1
                fn += len(T) - len(used)
            P = tp/(tp+fp) if tp+fp else 0; R = tp/(tp+fn) if tp+fn else 0
            print(f'{c:8s} {p:26s} th {th:.2f}  P {P:.2f} R {R:.2f}  (tp {tp} fp {fp} fn {fn})')
