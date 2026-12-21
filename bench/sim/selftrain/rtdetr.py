# Fine-tune RT-DETRv2-r18 (Apache-2.0) on a YOLO-format dataset, then score near objects like evalnear.py.
# usage: rtdetr.py DATASET OUT_DIR [EPOCHS]
import sys, os, glob, random, time, json, torch
from PIL import Image
from transformers import RTDetrV2ForObjectDetection, RTDetrImageProcessor
ds, out = sys.argv[1:3]; epochs = int(sys.argv[3]) if len(sys.argv) > 3 else 40
names = ['person', 'package', 'counter']; dev = 'mps'; H, W = 448, 960
base = 'PekingU/rtdetr_v2_r18vd'
proc = RTDetrImageProcessor.from_pretrained(base, size={'height': H, 'width': W}, do_pad=False)
model = RTDetrV2ForObjectDetection.from_pretrained(base, num_labels=3, id2label=dict(enumerate(names)), label2id={n: i for i, n in enumerate(names)}, ignore_mismatched_sizes=True).to(dev)
def load(split):
    items = []
    for f in sorted(glob.glob(f'{ds}/images/{split}/*.jpg')):
        lf = f.replace('/images/', '/labels/')[:-4] + '.txt'
        rows = [list(map(float, l.split())) for l in open(lf)] if os.path.exists(lf) else []
        items.append((f, rows))
    return items
train, val = load('train'), load('val')
def batchify(items, aug):
    imgs, labels = [], []
    for f, rows in items:
        im = Image.open(f).convert('RGB'); flip = aug and random.random() < 0.5
        if flip: im = im.transpose(Image.FLIP_LEFT_RIGHT)
        b = torch.tensor([[1 - r[1] if flip else r[1], r[2], r[3], r[4]] for r in rows], dtype=torch.float32).reshape(-1, 4)
        imgs.append(im); labels.append({'class_labels': torch.tensor([int(r[0]) for r in rows], dtype=torch.long).to(dev), 'boxes': b.to(dev)})
    px = proc(images=imgs, return_tensors='pt')['pixel_values'].to(dev)
    return px, labels
bb = [p for n, p in model.named_parameters() if 'backbone' in n]; rest = [p for n, p in model.named_parameters() if 'backbone' not in n]
opt = torch.optim.AdamW([{'params': bb, 'lr': 1e-5}, {'params': rest, 'lr': 1e-4}], weight_decay=1e-4)
steps = epochs * ((len(train) + 3) // 4); sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=[1e-5, 1e-4], total_steps=steps, pct_start=0.1)
t0 = time.time(); model.train()
for ep in range(epochs):
    random.shuffle(train); tot = 0
    for i in range(0, len(train), 4):
        px, lab = batchify(train[i:i+4], True)
        loss = model(pixel_values=px, labels=lab).loss
        opt.zero_grad(); loss.backward(); torch.nn.utils.clip_grad_norm_(model.parameters(), 0.1); opt.step(); sched.step(); tot += loss.item()
    print(f'epoch {ep+1}/{epochs} loss {tot / ((len(train)+3)//4):.3f} {time.time()-t0:.0f}s', flush=True)
model.save_pretrained(out); proc.save_pretrained(out)
# Score: objects at least 3% of the view tall, IoU 0.5, confidence 0.35
def iou(a, b):
    ix = max(0, min(a[2], b[2]) - max(a[0], b[0])); iy = max(0, min(a[3], b[3]) - max(a[1], b[1])); i = ix*iy
    u = (a[2]-a[0])*(a[3]-a[1]) + (b[2]-b[0])*(b[3]-b[1]) - i; return i/u if u > 0 else 0
model.eval(); st = {c: [0, 0, 0] for c in range(3)}; ms = []
for f, rows in val:
    im = Image.open(f).convert('RGB'); px = proc(images=im, return_tensors='pt')['pixel_values'].to(dev)
    with torch.no_grad():
        t = time.perf_counter(); o = model(pixel_values=px); torch.mps.synchronize(); ms.append((time.perf_counter() - t) * 1000)
    r = proc.post_process_object_detection(o, threshold=0.35, target_sizes=[(1, 1)])[0]
    P = [(int(c), b) for c, b in zip(r['labels'].tolist(), r['boxes'].tolist())]
    T = [(int(x[0]), [x[1]-x[3]/2, x[2]-x[4]/2, x[1]+x[3]/2, x[2]+x[4]/2], x[4]) for x in rows]; used = set()
    for c, b in P:
        j = max(range(len(T)), key=lambda i: iou(b, T[i][1]) if T[i][0] == c and i not in used else -1, default=None)
        if j is not None and T[j][0] == c and j not in used and iou(b, T[j][1]) >= 0.5:
            used.add(j)
            if T[j][2] >= 0.03: st[c][0] += 1
        elif b[3] - b[1] >= 0.03: st[c][1] += 1
    for i, (c, b, h) in enumerate(T):
        if h >= 0.03 and i not in used: st[c][2] += 1
print(out, ' | '.join(f'{names[c]} P {tp/max(1,tp+fp):.2f} R {tp/max(1,tp+fn):.2f}' for c, (tp, fp, fn) in st.items()), f'| {sorted(ms)[len(ms)//2]:.0f} ms/frame (MPS fp32)')
