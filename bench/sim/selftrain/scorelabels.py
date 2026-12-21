import json, re, sys
names=['person','package','counter']; import os; L=os.environ['DS']+'/labels/'+sys.argv[1]
def iou(a,b):
    ix=max(0,min(a[2],b[2])-max(a[0],b[0])); iy=max(0,min(a[3],b[3])-max(a[1],b[1])); i=ix*iy
    u=(a[2]-a[0])*(a[3]-a[1])+(b[2]-b[0])*(b[3]-b[1])-i; return i/u if u>0 else 0
st={}
for f in sys.argv[2:]:
    o=json.load(open(f)); m=re.search(r'\{.*\}',o.get('result',''),re.S); allp=json.loads(m.group(0)) if m else {}
    print('cost',o.get('total_cost_usd'))
    for n,P in allp.items():
        T=[]
        for l in open(f"{L}/{n.replace('.jpg','')}.txt"):
            c,x,y,w,h=l.split(); x,y,w,h=map(float,(x,y,w,h)); T.append([names[int(c)],[(x-w/2)*1280,(y-h/2)*590,(x+w/2)*1280,(y+h/2)*590],h,False])
        for p in P:
            c=p.get('class'); s=st.setdefault(c,{'iou50':0,'iou30':0,'n':0,'ious':[]}); s['n']+=1
            best=max([t for t in T if t[0]==c and not t[3]],key=lambda t:iou(p['box'],t[1]),default=None)
            v=iou(p['box'],best[1]) if best else 0
            if best and v>=0.3: best[3]=True
            s['iou50']+=v>=0.5; s['iou30']+=v>=0.3; s['ious'].append(round(v,2))
for c,s in st.items(): print(c,f"boxes {s['n']}: IoU>=0.5 {s['iou50']}, >=0.3 {s['iou30']}")
