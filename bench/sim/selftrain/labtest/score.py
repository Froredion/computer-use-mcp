# python score.py labels.jsonl: per class, label precision (IoU>=0.3 with a true box) and recall of true objects >=3% of view tall
import json, sys
names=['person','package','counter']; import os; L=os.environ['DS']+'/labels/val/'
def iou(a,b):
    ix=max(0,min(a[2],b[2])-max(a[0],b[0])); iy=max(0,min(a[3],b[3])-max(a[1],b[1])); i=ix*iy
    u=(a[2]-a[0])*(a[3]-a[1])+(b[2]-b[0])*(b[3]-b[1])-i; return i/u if u>0 else 0
st={c:[0,0,0,0] for c in names}  # good boxes, boxes, found true, true
for l in open(sys.argv[1]):
    r=json.loads(l); T=[]
    for t in open(L+r['image'][:-4]+'.txt'):
        c,x,y,w,h=t.split(); x,y,w,h=map(float,(x,y,w,h)); T.append([names[int(c)],[(x-w/2)*1280,(y-h/2)*590,(x+w/2)*1280,(y+h/2)*590],h])
    for b in r['boxes']:
        c=b['class']; st[c][1]+=1
        if any(t[0]==c and iou(b['box'],t[1])>=0.3 for t in T): st[c][0]+=1
    for t in T:
        if t[2]>=0.03:
            st[t[0]][3]+=1
            if any(b['class']==t[0] and iou(b['box'],t[1])>=0.3 for b in r['boxes']): st[t[0]][2]+=1
print(' | '.join(f'{c} P {g/max(1,n):.2f} ({n}) R {f/max(1,t):.2f} ({t})' for c,(g,n,f,t) in st.items()))
