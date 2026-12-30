import json,glob,os,statistics as st,sys
for d in sys.argv[1:]:
  for f in sorted(glob.glob(d+'/*.json')):
    r=json.load(open(f)); p={}
    for s in r['samples']: p.setdefault(s['round'],{})[s['arm']]=st.median(t['completeMs'] for t in s['turns'])
    x=sorted(v['head']-v['base'] for v in p.values())
    m=r['metrics'][0]['paired']
    ok=max(abs(st.median(x)-m['median']),abs(x[0]-m['low']),abs(x[-1]-m['high']))<1e-9
    print(os.path.basename(f),r['outcome'],'%.2f [%.2f, %.2f]'%(st.median(x),x[0],x[-1]),'n=%d'%len(x),'matches' if ok else 'MISMATCH')
