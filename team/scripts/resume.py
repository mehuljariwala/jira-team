#!/usr/bin/env python3
"""Short status for a new coordinator session: what is open, what waits for the developer, what is loose."""
import glob
import json
import os
import socket

ROOT = os.path.expanduser('~/.claude/jira-team')
rows = {}
for path in sorted(glob.glob(os.path.join(ROOT, '*-*', 'state.json'))):
    s = json.load(open(path))
    if s.get('stage') in ('done', 'folded'):
        continue
    rows.setdefault(s.get('stage') or 'unknown', []).append((os.path.basename(os.path.dirname(path)), s))

with socket.socket() as sock:
    sock.settimeout(1)
    print('dashboard:', 'running' if sock.connect_ex(('127.0.0.1', 4317)) == 0 else 'not running')
for stage in ('planned', 'approved', 'built', 'in-review', 'merged', 'in-qa', 'queued', 'unknown'):
    for key, s in rows.get(stage, []):
        pr = (s.get('pr') or {}).get('number')
        print(f"{stage:10} {key:9} {'WAITS: ' + s['awaiting'] + ' gate  ' if s.get('awaiting') else ''}{'PR #' + str(pr) + '  ' if pr else ''}{(s.get('title') or '')[:60]}")
quiet = os.path.join(ROOT, '.quiet-log.md')
if os.path.exists(quiet):
    print('\nQA comments on finished tickets (record a lesson if one holds a note, then empty .quiet-log.md):\n' + open(quiet).read())
handoff = os.path.join(ROOT, 'HANDOFF.md')
if os.path.exists(handoff):
    print('\n' + open(handoff).read())
