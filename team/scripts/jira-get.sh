#!/usr/bin/env bash
# Usage: jira-get.sh <KEY> <OUT_DIR>
# Writes <OUT_DIR>/ticket.json (fields, rendered fields, field names) and <OUT_DIR>/remotelinks.json.
set -euo pipefail
. "$(dirname "$0")/config.sh"
KEY="${1:?usage: jira-get.sh KEY OUT_DIR}"
OUT="${2:?usage: jira-get.sh KEY OUT_DIR}"
[ -n "${JIRA_TOKEN:-}" ] || { echo "JIRA_TOKEN is not set" >&2; exit 2; }
mkdir -p "$OUT"
BASE="$CFG_jiraUrl/rest/api/2/issue/$KEY"
code=$(curl -sS -o "$OUT/ticket.json" -w '%{http_code}' --max-time 30 \
  -H "Authorization: Bearer $JIRA_TOKEN" -H "Accept: application/json" \
  "$BASE?expand=renderedFields,names")
[ "$code" = "200" ] || { echo "Jira returned HTTP $code for $KEY (VPN on? key right?)" >&2; exit 3; }
curl -sS -o "$OUT/remotelinks.json" --max-time 30 \
  -H "Authorization: Bearer $JIRA_TOKEN" -H "Accept: application/json" \
  "$BASE/remotelink" || echo "[]" > "$OUT/remotelinks.json"
echo "ok $KEY -> $OUT/ticket.json"
