#!/usr/bin/env bash
# Usage: fetch-jira-comments.sh <KEY>
# Writes <ticket dir>/jira-comments.json (status, the developer's identity, all comments with a "mine" flag)
# and prints a one-line summary.
set -euo pipefail
. "$(dirname "$0")/config.sh"
KEY="${1:?usage: fetch-jira-comments.sh KEY}"
[[ "$KEY" =~ ^[A-Z][A-Z0-9]+-[0-9]+$ ]] || { echo "bad key"; exit 2; }
[ -n "${JIRA_TOKEN:-}" ] || { echo "JIRA_TOKEN is not set"; exit 2; }
DIR="$HOME/.claude/jira-team/$KEY"
mkdir -p "$DIR"
python3 - "$KEY" "$DIR" "$CFG_jiraUrl" <<'PY'
import datetime, json, os, sys, urllib.request
key, d, jira = sys.argv[1:4]
base = jira + '/rest/api/2'
headers = {'Authorization': f"Bearer {os.environ['JIRA_TOKEN']}", 'Accept': 'application/json'}
def get(path):
    with urllib.request.urlopen(urllib.request.Request(base + path, headers=headers), timeout=30) as res:
        return json.load(res)
me = get('/myself')
status = get(f'/issue/{key}?fields=status')['fields']['status']['name']
data = get(f'/issue/{key}/comment?orderBy=created&maxResults=200')
comments = [{
    'id': c['id'], 'author': c['author']['name'], 'authorName': c['author']['displayName'],
    'created': c['created'], 'updated': c.get('updated', c['created']), 'body': c['body'],
    'mine': c['author']['name'] == me['name'],
} for c in data.get('comments', [])]
out = {'key': key, 'status': status, 'me': me['name'], 'fetchedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'comments': comments}
json.dump(out, open(os.path.join(d, 'jira-comments.json'), 'w'), indent=2)
others = [c for c in comments if not c['mine']]
print(f"{key} status={status} comments={len(comments)} from_others={len(others)}")
PY
