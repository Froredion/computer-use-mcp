# Precision/recall at IoU 0.5 on objects at least 3% of the view tall (what a walk acts on); smaller ones ignored both ways
import sys, os, glob
from ultralytics import YOLO
names=['person','package','counter']; V=os.environ['DS']
def iou(a,b):
    ix=max(0,min(a[2],b[2])-max(a[0],b[0])); iy=max(0,min(a[3],b[3])-max(a[1],b[1])); i=ix*iy
    u=(a[2]-a[0])*(a[3]-a[1])+(b[2]-b[0])*(b[3]-b[1])-i; return i/u if u>0 else 0
for w in sys.argv[1:]:
    m=YOLO(w); st={c:[0,0,0] for c in range(3)}
    for f in sorted(glob.glob(V+'/images/val/*.jpg')):
        r=m.predict(f,imgsz=960,conf=0.35,verbose=False,device='mps')[0]
        P=[(int(c),b) for c,b in zip(r.boxes.cls.tolist(),r.boxes.xyxyn.tolist())]
        T=[]
        for l in open(f.replace('images','labels')[:-4]+'.txt'):
            c,x,y,ww,h=l.split(); x,y,ww,h=map(float,(x,y,ww,h)); T.append((int(c),[x-ww/2,y-h/2,x+ww/2,y+h/2],h))
        used=set()
        for c,b in P:
            j=max(range(len(T)),key=lambda i:iou(b,T[i][1]) if T[i][0]==c and i not in used else -1,default=None)
            if j is not None and T[j][0]==c and j not in used and iou(b,T[j][1])>=0.5:
                used.add(j)
                if T[j][2]>=0.03: st[c][0]+=1
            elif b[3]-b[1]>=0.03: st[c][1]+=1
        for i,(c,b,h) in enumerate(T):
            if h>=0.03 and i not in used: st[c][2]+=1
    print(w.split('/')[-4] if 'runs' in w else w, ' | '.join(f'{names[c]} P {tp/max(1,tp+fp):.2f} R {tp/max(1,tp+fn):.2f}' for c,(tp,fp,fn) in st.items()))
