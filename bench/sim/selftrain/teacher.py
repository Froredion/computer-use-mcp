# Score an open-vocabulary detector's boxes against the game's own labels (YOLO format).
# usage: teacher.py IMAGES_DIR LABELS_DIR OUT.json  [prompt sets are below]
import sys, json, glob, os, time, torch
from PIL import Image
from transformers import AutoProcessor, AutoModelForZeroShotObjectDetection
imgdir, labdir, out = sys.argv[1:4]
names = ['person', 'package', 'counter']
allc = names + ['other']
PROMPTS = {
  'person': ['person', 'character', 'roblox avatar'],
  'package': ['cardboard box', 'brown cardboard package', 'parcel'],
  'counter': ['market stall', 'counter with awning', 'shop counter'],
  'other': ['box', 'object', 'building', 'stand', 'crate'],
}
M = 'omlab/omdet-turbo-swin-tiny-hf'
proc = AutoProcessor.from_pretrained(M)
model = AutoModelForZeroShotObjectDetection.from_pretrained(M).to('mps').eval()
texts = [p for c in allc for p in PROMPTS[c]]
cls_of = {p: c for c in allc for p in PROMPTS[c]}
res = {}
t0 = time.time()
files = sorted(glob.glob(os.path.join(imgdir, '*.jpg')))
for f in files:
    img = Image.open(f).convert('RGB')
    inp = proc(images=img, text=texts, return_tensors='pt').to('mps')
    with torch.no_grad():
        o = model(**inp)
    r = proc.post_process_grounded_object_detection(o, text_labels=[texts], threshold=0.03, nms_threshold=0.5, target_sizes=[img.size[::-1]])[0]
    labs = r.get('text_labels', r.get('classes'))
    W, H = img.size
    dets = [{'cls': cls_of[l], 'prompt': l, 'score': float(s), 'box': [float(b[0])/W, float(b[1])/H, float(b[2])/W, float(b[3])/H]} for s, l, b in zip(r['scores'], labs, r['boxes'])]
    truth = []
    lf = os.path.join(labdir, os.path.basename(f)[:-4] + '.txt')
    if os.path.exists(lf):
        for line in open(lf):
            c, x, y, w, h = line.split(); x, y, w, h = map(float, (x, y, w, h))
            truth.append({'cls': names[int(c)], 'box': [x-w/2, y-h/2, x+w/2, y+h/2]})
    res[os.path.basename(f)] = {'dets': dets, 'truth': truth}
print(f'{len(files)} frames, {(time.time()-t0)/len(files)*1000:.0f} ms each')
json.dump(res, open(out, 'w'))
