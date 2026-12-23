#!/usr/bin/env bash
# Usage: post-jira-comment.sh <KEY> <BODY_FILE>
# Posts BODY_FILE (Jira wiki markup) as a comment on the ticket from the developer's account (JIRA_TOKEN).
set -euo pipefail
. "$(dirname "$0")/config.sh"
KEY="${1:?usage: post-jira-comment.sh KEY BODY_FILE}"
BODY="${2:?usage: post-jira-comment.sh KEY BODY_FILE}"
[[ "$KEY" =~ ^[A-Z][A-Z0-9]+-[0-9]+$ ]] || { echo "bad key"; exit 2; }
[ -s "$BODY" ] || { echo "empty body file"; exit 2; }
[ -n "${JIRA_TOKEN:-}" ] || { echo "JIRA_TOKEN is not set"; exit 2; }
python3 - "$KEY" "$BODY" "$CFG_jiraUrl" <<'PY'
import json, os, sys, urllib.request
key, body_file, jira = sys.argv[1:4]
req = urllib.request.Request(
    f'{jira}/rest/api/2/issue/{key}/comment',
    data=json.dumps({'body': open(body_file).read().strip()}).encode(),
    headers={'Authorization': f"Bearer {os.environ['JIRA_TOKEN']}", 'Content-Type': 'application/json', 'Accept': 'application/json'},
    method='POST')
with urllib.request.urlopen(req, timeout=30) as res:
    data = json.load(res)
print(f"posted comment {data['id']} on {key}")
PY
