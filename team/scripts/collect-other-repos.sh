#!/bin/bash
# Runs collect-pr-reviews.sh for every repository in repos.json except the main one, in parallel.
# Usage: collect-other-repos.sh [DAYS=7]
DAYS="${1:-7}"
. "$(dirname "$0")/config.sh"
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
python3 -c "import json,os; print('\n'.join(r['remote'] for r in json.load(open(os.path.expanduser('~/.claude/jira-team/repos.json')))))" | grep -vxF "$CFG_githubRepo" > "$TMP/repos"
while read -r repo; do
    bash "$HERE/collect-pr-reviews.sh" "$DAYS" 300 "$repo" updated > "$TMP/${repo#*/}.log" 2>&1 < /dev/null &
done < "$TMP/repos"
wait
while read -r repo; do
    echo "== ${repo#*/}"
    cat "$TMP/${repo#*/}.log"
done < "$TMP/repos"
