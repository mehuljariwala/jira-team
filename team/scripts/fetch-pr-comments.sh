#!/usr/bin/env bash
# Usage: fetch-pr-comments.sh <KEY> <PR_NUMBER>
# Writes <ticket dir>/pr-comments.json with the PR state and its review threads, and prints a one-line summary.
set -euo pipefail
. "$(dirname "$0")/config.sh"
KEY="${1:?usage: fetch-pr-comments.sh KEY PR}"
PR="${2:?usage: fetch-pr-comments.sh KEY PR}"
[[ "$KEY" =~ ^[A-Z][A-Z0-9]+-[0-9]+$ && "$PR" =~ ^[0-9]+$ ]] || { echo "bad key or PR number"; exit 2; }
DIR="$HOME/.claude/jira-team/$KEY"
mkdir -p "$DIR"
GH_TOKEN="$(gh_token)"
export GH_TOKEN
gh api graphql -F pr="$PR" -f owner="${CFG_githubRepo%/*}" -f name="${CFG_githubRepo#*/}" -f query='
query($pr: Int!, $owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      number url state merged headRefName headRefOid
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line originalLine
          comments(first: 30) { nodes { author { login } body createdAt url } }
        }
      }
    }
  }
}' > "$DIR/.pr-raw.json"
python3 - "$DIR" <<'PY'
import json, sys, datetime, os
d = sys.argv[1]
pr = json.load(open(os.path.join(d, '.pr-raw.json')))['data']['repository']['pullRequest']
threads = []
for t in pr['reviewThreads']['nodes']:
    comments = [{'author': (c['author'] or {}).get('login', '?'), 'body': c['body'], 'at': c['createdAt'], 'url': c['url']} for c in t['comments']['nodes']]
    threads.append({'id': t['id'], 'resolved': t['isResolved'], 'outdated': t['isOutdated'], 'path': t['path'], 'line': t['line'] or t['originalLine'], 'comments': comments})
out = {'pr': pr['number'], 'url': pr['url'], 'state': pr['state'], 'merged': pr['merged'], 'branch': pr['headRefName'], 'head': pr['headRefOid'][:10],
       'fetchedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'threads': threads}
json.dump(out, open(os.path.join(d, 'pr-comments.json'), 'w'), indent=2)
os.remove(os.path.join(d, '.pr-raw.json'))
open_threads = [t for t in threads if not t['resolved']]
print(f"pr {out['pr']} {out['state'].lower()} merged={out['merged']} threads={len(threads)} unresolved={len(open_threads)}")
PY
