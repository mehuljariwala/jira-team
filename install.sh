#!/bin/bash
# Copies the skill, the agents and the team folder into ~/.claude. Your own data there (config, tickets, lessons) is kept.
# Usage: ./install.sh | ./install.sh --update   (--update replaces the code of an existing install)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
C="$HOME/.claude"
if [ -e "$C/jira-team" ] && [ "${1:-}" != "--update" ]; then
    echo "$C/jira-team already exists. Run ./install.sh --update to replace its code; local edits to those files are lost."
    exit 1
fi
mkdir -p "$C/skills/jira-team" "$C/agents" "$C/jira-team"
cp "$HERE/skill/SKILL.md" "$C/skills/jira-team/"
cp "$HERE"/agents/jt-*.md "$C/agents/"
cp -R "$HERE/team/." "$C/jira-team/"
[ -f "$C/jira-team/config.json" ] || cp "$C/jira-team/config.example.json" "$C/jira-team/config.json"
echo "Installed. Next: fill in $C/jira-team/config.json, export JIRA_TOKEN, then start a new Claude Code session."
