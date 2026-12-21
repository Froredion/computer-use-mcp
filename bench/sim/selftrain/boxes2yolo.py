import json, re, glob, os
# Claude's boxes (label.sh answers) -> YOLO labels. usage: boxes2yolo.py TRUTH_DS OUT_DS ANSWER.out...
# OUT_DS is TRUTH_DS (its frames, its val split) with the train labels of the frames Claude answered for replaced.
import sys, shutil
names=['person','package','counter']; W,H=1280,590; src,out=sys.argv[1:3]
shutil.rmtree(out, ignore_errors=True)
shutil.copytree(src, out, symlinks=True)
open(f'{out}/data.yaml','w').write(open(f'{src}/data.yaml').read().replace(src, out))
n=0
for f in sys.argv[3:]:
    m=re.search(r'\{.*\}',json.load(open(f)).get('result',''),re.S)
    for k,P in (json.loads(m.group(0)) if m else {}).items():
        k=k.replace('.jpg','')
        lines=[]
        for p in P:
            if p.get('class') not in names or len(p.get('box',[]))!=4: continue
            x0,y0,x1,y1=[max(0,v) for v in p['box']]; x1=min(W,x1); y1=min(H,y1)
            if x1-x0<2 or y1-y0<2: continue
            lines.append(f"{names.index(p['class'])} {(x0+x1)/2/W:.5f} {(y0+y1)/2/H:.5f} {(x1-x0)/W:.5f} {(y1-y0)/H:.5f}"); n+=1
        open(f'{out}/labels/train/{k}.txt','w').write('\n'.join(lines)+('\n' if lines else ''))
print('boxes', n)
