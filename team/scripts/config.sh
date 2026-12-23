# Sourced by the other scripts: turns config.json into CFG_* variables and picks the GitHub account.
CONFIG="$HOME/.claude/jira-team/config.json"
[ -f "$CONFIG" ] || { echo "no_config (copy config.example.json to $CONFIG and fill it in)"; exit 2; }
eval "$(python3 -c '
import json, shlex, sys
for key, value in json.load(open(sys.argv[1])).items():
    if key.isidentifier() and isinstance(value, str):
        print(f"CFG_{key}={shlex.quote(value)}")
' "$CONFIG")"

gh_token() { gh auth token ${CFG_githubUser:+--user "$CFG_githubUser"}; }
