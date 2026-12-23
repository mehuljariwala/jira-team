#!/usr/bin/env bash
# Usage: preflight.sh <KEY>
# Checks the key, Jira reachability and the token, creates the artifacts directory and prints the saved state.
set -uo pipefail
. "$(dirname "$0")/config.sh"
KEY="${1:?usage: preflight.sh KEY}"
[[ "$KEY" =~ ^[A-Z][A-Z0-9]+-[0-9]+$ ]] || { echo "bad_key $KEY"; exit 2; }
DIR="$HOME/.claude/jira-team/$KEY"
mkdir -p "$DIR"
[ -n "${JIRA_TOKEN:-}" ] && echo "jira_token ok" || echo "jira_token missing"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$CFG_jiraUrl/status" 2>/dev/null || true)
[ "$code" = "200" ] && echo "jira_reachable ok" || echo "jira_reachable no (HTTP ${code:-none}; VPN?)"
echo "dir $DIR"
[ -f "$DIR/state.json" ] && echo "state $(cat "$DIR/state.json")" || echo "state none"
