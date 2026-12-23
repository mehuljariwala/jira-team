#!/usr/bin/env python3
"""One watcher for the whole jira-team. Exits only when there is something to act on, never on a timeout.

Every wake-up makes the coordinator re-read its whole conversation, so quiet periods must stay silent.
Prints one JSON list of events: request, feedback, decision, pr_comments, pr_closed, jira_comments, jira_reopened.
Comments on tickets that are already done go to .quiet-log.md instead; resume.py shows them.
Usage: watch-all.py [--once]   (--once checks everything a single time and prints [] when nothing is new)
"""
import glob
import json
import os
import subprocess
import sys
import time

ROOT = os.path.expanduser('~/.claude/jira-team')
SCRIPTS = os.path.join(ROOT, 'scripts')
SEEN_FILE = os.path.join(ROOT, '.watch-seen.json')
QUIET_LOG = os.path.join(ROOT, '.quiet-log.md')
LOCAL_EVERY, PR_EVERY, JIRA_EVERY, SETTLE = 5, 300, 600, 20
PR_STAGES = {'in-review'}
JIRA_STAGES = {'in-review', 'merged', 'in-qa'}
with open(os.path.join(ROOT, 'config.json')) as f:
    CONFIG = json.load(f)
DONE = {s.lower() for s in CONFIG['doneStatuses']}
REOPENED = {s.lower() for s in CONFIG['reopenedStatuses']}


def load(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save(path, value):
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(value, f, indent=2)
    os.replace(tmp, path)


def tickets():
    for path in sorted(glob.glob(os.path.join(ROOT, '*-*', 'state.json'))):
        yield os.path.basename(os.path.dirname(path)), os.path.dirname(path), load(path, {})


def local_events(seen):
    events = []
    for path in sorted(glob.glob(os.path.join(ROOT, '*', 'requests.json'))):
        key = os.path.basename(os.path.dirname(path))
        events += [{'event': 'request', 'key': key, **r} for r in load(path, []) if r.get('status') == 'pending']
    events += [{'event': 'feedback', **e} for e in load(os.path.join(ROOT, 'feedback-inbox.json'), []) if e.get('status') == 'pending']
    for key, folder, state in tickets():
        gate = state.get('awaiting')
        decision = load(os.path.join(folder, f'decision-{gate}.json'), None) if gate else None
        if decision and seen['decisions'].get(f'{key}/{gate}') != decision.get('at'):
            seen['decisions'][f'{key}/{gate}'] = decision.get('at')
            events.append({'event': 'decision', 'key': key, 'gate': gate, **decision})
    return events


def fetch(script, *args):
    try:
        return subprocess.run(['bash', os.path.join(SCRIPTS, script), *args], capture_output=True, timeout=90).returncode == 0
    except subprocess.TimeoutExpired:
        return False


def pr_events(seen):
    events = []
    for key, folder, state in tickets():
        number = str((state.get('pr') or {}).get('number') or '')
        if state.get('stage') not in PR_STAGES or not number or number in seen['closedPrs'] or not fetch('fetch-pr-comments.sh', key, number):
            continue
        pr = load(os.path.join(folder, 'pr-comments.json'), {})
        if pr.get('state') and pr['state'] != 'OPEN':
            seen['closedPrs'].append(number)
            events.append({'event': 'pr_closed', 'key': key, 'pr': number, 'merged': pr.get('merged')})
            continue
        notified_path = os.path.join(folder, 'pr-notified.json')
        notified = set(load(notified_path, []))
        fresh = [t for t in pr.get('threads', []) if not t['resolved'] and t['id'] not in notified]
        if fresh:
            save(notified_path, sorted(notified | {t['id'] for t in fresh}))
            events.append({'event': 'pr_comments', 'key': key, 'pr': number, 'threads': [
                {'id': t['id'], 'path': t['path'], 'line': t['line'], 'author': (t['comments'] or [{}])[0].get('author'), 'body': ((t['comments'] or [{}])[0].get('body') or '')[:400]} for t in fresh]})
    return events


def jira_events():
    events = []
    for key, folder, state in tickets():
        if state.get('stage') not in JIRA_STAGES or not fetch('fetch-jira-comments.sh', key):
            continue
        jira = load(os.path.join(folder, 'jira-comments.json'), {})
        notified_path = os.path.join(folder, 'jira-notified.json')
        first_look = not os.path.exists(notified_path)
        known = load(notified_path, {'comments': [], 'status': None})
        status = jira.get('status') or ''
        fresh = [] if first_look else [c for c in jira.get('comments', []) if not c['mine'] and c['id'] not in known['comments']]
        save(notified_path, {'comments': sorted(set(known['comments']) | {c['id'] for c in jira.get('comments', [])}), 'status': status})
        if fresh and status.lower() in DONE:
            with open(QUIET_LOG, 'a') as log:
                log.writelines(f"- {time.strftime('%Y-%m-%d')} {key} ({status}) {c['authorName']}: {' '.join(c['body'].split())[:600]}\n" for c in fresh)
        elif fresh:
            events.append({'event': 'jira_comments', 'key': key, 'status': status, 'comments': [{'id': c['id'], 'author': c['authorName'], 'created': c['created'], 'body': c['body'][:1500]} for c in fresh]})
        if status.lower() in REOPENED and known['status'] != status and not first_look:
            events.append({'event': 'jira_reopened', 'key': key})
        if status.lower() in DONE and state.get('stage') in ('merged', 'in-qa'):
            latest = load(os.path.join(folder, 'state.json'), {})
            latest.update({'stage': 'done', 'updated': time.strftime('%Y-%m-%d')})
            save(os.path.join(folder, 'state.json'), latest)
    return events


def main():
    once = '--once' in sys.argv
    last_pr = last_jira = 0
    while True:
        seen = {'decisions': {}, 'closedPrs': [], **load(SEEN_FILE, {})}
        events = local_events(seen)
        now = time.time()
        if once or now - last_pr >= PR_EVERY:
            events += pr_events(seen)
            last_pr = now
        if once or now - last_jira >= JIRA_EVERY:
            events += jira_events()
            last_jira = now
        if events and not once:
            time.sleep(SETTLE)
            known = {json.dumps(e, sort_keys=True) for e in events}
            events += [e for e in local_events(seen) if json.dumps(e, sort_keys=True) not in known]
        save(SEEN_FILE, seen)
        if events or once:
            print(json.dumps(events, indent=2, ensure_ascii=False))
            return
        time.sleep(LOCAL_EVERY)


main()
