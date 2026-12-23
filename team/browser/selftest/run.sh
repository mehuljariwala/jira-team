#!/bin/bash
# Checks the jira-team browser harness (flags, analytics capture, account skip, failure reporting) against a static page.
# Expected: 4 passed, 1 failed (BC-4 is a deliberate failure), 3 skipped of 8.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
(cd "$HERE/site" && exec python3 -m http.server 8765 --bind 127.0.0.1 > /dev/null 2>&1) &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -rf "$HERE/dir/browser/report" "$HERE/dir/browser/test-results"' EXIT
until curl -s -o /dev/null http://127.0.0.1:8765/index.html; do sleep 1; done
JT_BASE_URL=http://127.0.0.1:8765 bash "$HOME/.claude/jira-team/scripts/run-browser.sh" "$HERE/dir"
