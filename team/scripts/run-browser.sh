#!/bin/bash
# Runs the Playwright specs in <artifacts-dir>/browser against the local server and writes summary.json and the HTML report.
# Usage: run-browser.sh <artifacts-dir> [extra playwright args, e.g. --grep BC-3]
# Prints: no_specs | server_down | browser: <counts> + report path. Exit code is Playwright's (1 when a case failed).
set -uo pipefail
. "$(dirname "$0")/config.sh"

DIR="${1:?artifacts dir required}"
shift
B="$HOME/.claude/jira-team/browser"
OUT="$DIR/browser"
BASE="${JT_BASE_URL:-$CFG_localUrl}"

ls "$OUT"/*.spec.ts > /dev/null 2>&1 || { echo "no_specs ($OUT/*.spec.ts)"; exit 2; }
curl -sk -o /dev/null -m 15 -w '%{http_code}' "$BASE/" | grep -qE '^[23]' || { echo "server_down"; exit 3; }

rm -rf "$OUT/report" "$OUT/test-results" "$OUT/results.json" "$OUT/summary.json"
cd "$B" || exit 2
JT_BASE_URL="$BASE" JT_SPEC_DIR="$OUT" JT_OUT_DIR="$OUT" npx playwright test --config "$B/playwright.config.ts" "$@" > "$OUT/run.log" 2>&1
STATUS=$?

if [ -f "$OUT/results.json" ]; then
    node "$B/summarize.mjs" "$OUT/results.json" "$OUT/summary.json"
else
    echo "browser: no results (see $OUT/run.log)"
    tail -20 "$OUT/run.log"
fi
echo "report: $OUT/report/index.html (open: cd $B && npx playwright show-report $OUT/report)"
exit $STATUS
