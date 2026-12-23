#!/usr/bin/env python3
"""Waits until Jira answers (VPN), then moves merged tickets from reviewStatus to qaStatus (config.json) and posts <KEY>/jira-qa-note.md.

Usage: move-to-qa.py KEY [KEY...]   Leaves a ticket alone when its status is anything other than reviewStatus.
"""
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = os.path.expanduser('~/.claude/jira-team')
CONFIG = json.load(open(f'{ROOT}/config.json'))
API = CONFIG['jiraUrl'] + '/rest/api/2/issue/'


def call(path, body=None):
    data = json.dumps(body).encode() if body else None
    headers = {'Authorization': f"Bearer {os.environ['JIRA_TOKEN']}", 'Content-Type': 'application/json'}
    with urllib.request.urlopen(urllib.request.Request(API + path, data=data, headers=headers), timeout=30) as res:
        text = res.read()
    return json.loads(text) if text else {}


def status(key):
    return call(f'{key}?fields=status')['fields']['status']['name']


for key in sys.argv[1:]:
    while True:
        try:
            before = status(key)
            break
        except (urllib.error.URLError, TimeoutError, ValueError):
            time.sleep(60)
    if before != CONFIG['reviewStatus']:
        print(f'{key}: left alone, status is {before}')
        continue
    move = next(t['id'] for t in call(f'{key}/transitions')['transitions'] if t['to']['name'] == CONFIG['qaStatus'])
    call(f'{key}/transitions', {'transition': {'id': move}})
    note = subprocess.run(['bash', f'{ROOT}/scripts/post-jira-comment.sh', key, f'{ROOT}/{key}/jira-qa-note.md'], capture_output=True, text=True)
    path = f'{ROOT}/{key}/state.json'
    state = json.load(open(path))
    state.update({'stage': 'in-qa', 'updated': time.strftime('%Y-%m-%d')})
    json.dump(state, open(path, 'w'), indent=2)
    print(f'{key}: {before} -> {status(key)} | {(note.stdout or note.stderr).strip()[-200:]}')
