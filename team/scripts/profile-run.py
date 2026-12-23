#!/usr/bin/env python3
# Per-agent wall time, tool calls, tool wait, tokens and model for workflow runs.
# Usage: profile-run.py <run dir> [<run dir> ...]  (run dir: ~/.claude/projects/<project>/<session>/subagents/workflows/<runId>)
import json, sys, os, glob, collections
from datetime import datetime
def ts(s): return datetime.fromisoformat(s.replace('Z','+00:00'))
for d in sys.argv[1:]:
    print("="*110); print(os.path.basename(d))
    rows=[]
    for meta in sorted(glob.glob(f"{d}/agent-*.meta.json")):
        m=json.load(open(meta)); jl=meta.replace('.meta.json','.jsonl')
        times=[]; tools=collections.Counter(); reads=collections.Counter(); model=set(); out_tok=0; in_tok=0; gaps=[]
        prev=None; tool_wall=0.0; pending={}
        for line in open(jl):
            try: e=json.loads(line)
            except: continue
            t=e.get('timestamp')
            if t: times.append(ts(t))
            msg=e.get('message') or {}
            if msg.get('model'): model.add(msg['model'])
            u=msg.get('usage') or {}
            out_tok+=u.get('output_tokens',0) or 0
            in_tok+=(u.get('input_tokens',0) or 0)+(u.get('cache_read_input_tokens',0) or 0)+(u.get('cache_creation_input_tokens',0) or 0)
            c=msg.get('content')
            if isinstance(c,list):
                for b in c:
                    if b.get('type')=='tool_use':
                        tools[b['name']]+=1
                        if t: pending[b['id']]=ts(t)
                        inp=b.get('input',{})
                        if b['name']=='Read': reads[inp.get('file_path','')]+=1
                        if b['name']=='Bash': reads['$ '+inp.get('command','')[:70]]+=0
                    if b.get('type')=='tool_result' and b.get('tool_use_id') in pending and t:
                        tool_wall+=(ts(t)-pending.pop(b['tool_use_id'])).total_seconds()
        dur=(max(times)-min(times)).total_seconds() if times else 0
        rows.append((min(times) if times else None, m.get('description') or m.get('label') or os.path.basename(meta), dur, sum(tools.values()), tools, reads, model, in_tok, out_tok, tool_wall))
    rows.sort(key=lambda r: r[0] or datetime.max.astimezone())
    t0=rows[0][0]
    for start,label,dur,n,tools,reads,model,it,ot,tw in rows:
        print(f"+{(start-t0).total_seconds()/60:5.1f}m  {dur/60:5.1f}m  tools={n:3d} toolwall={tw/60:4.1f}m  in={it/1e6:5.2f}M out={ot/1e3:5.1f}k  {','.join(sorted(model))[:24]:24} {label[:40]}")
        print("        ", dict(tools.most_common(6)))
        big=[(f,c) for f,c in reads.most_common(40) if not f.startswith('$')]
        print("         reads:", len(big), "files;", ", ".join(os.path.basename(f) for f,_ in big[:12]))
