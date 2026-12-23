#!/bin/bash
# Runs the local dev server (config.json: serverCommand, localUrl) from a checkout for the Browser phase.
# Usage: local-server.sh start <repo> | wait-build | stop | status
# start prints one of: server_ready | server_running | port_busy <cwd> | no_node_modules | server_failed
set -uo pipefail
. "$(dirname "$0")/config.sh"

STATE="$HOME/.claude/jira-team/browser/server"
URL="$CFG_localUrl"
PORT=$(python3 -c 'import sys; from urllib.parse import urlsplit; u = urlsplit(sys.argv[1]); print(u.port or (443 if u.scheme == "https" else 80))' "$URL")
LOG="$STATE/server.log"
mkdir -p "$STATE"

port_owner() {
    local pid
    pid=$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)
    [ -n "$pid" ] && lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'
}

kill_tree() {
    local pid=$1 child
    for child in $(pgrep -P "$pid" 2>/dev/null); do kill_tree "$child"; done
    kill "$pid" 2>/dev/null
}

alive() { [ -f "$STATE/server.pid" ] && kill -0 "$(cat "$STATE/server.pid")" 2>/dev/null; }
answers() { curl -sk -o /dev/null -m 10 -w '%{http_code}' "$URL/" | grep -qE '^[23]'; }

case "${1:-}" in
start)
    REPO=$(cd "${2:?repo path required}" && pwd -P) || exit 2
    OWNER=$(port_owner)
    if [ -n "$OWNER" ]; then
        case "$OWNER/" in "$REPO"/*) echo "server_running $URL repo=$REPO"; exit 0 ;; esac
        echo "port_busy $OWNER"
        exit 3
    fi
    [ ! -f "$REPO/package.json" ] || [ -d "$REPO/node_modules" ] || { echo "no_node_modules"; exit 5; }
    (cd "$REPO" && nohup bash -c "$CFG_serverCommand" > "$LOG" 2>&1 & echo $! > "$STATE/server.pid")
    echo "$REPO" > "$STATE/repo"
    deadline=$((SECONDS + 600))
    until answers; do
        if [ $SECONDS -ge $deadline ] || ! alive; then
            kill_tree "$(cat "$STATE/server.pid")"
            echo "server_failed (see $LOG)"
            exit 7
        fi
        sleep 2
    done
    echo "server_ready $URL repo=$REPO"
    ;;
wait-build)
    # shortcut: a log that is quiet for 6 seconds counts as built; read your bundler's own "compiled" line if builds pause longer.
    quiet=0; size=-1; deadline=$((SECONDS + 600))
    while [ $quiet -lt 3 ]; do
        alive || { echo "build_failed (server exited, see $LOG)"; exit 1; }
        [ $SECONDS -lt $deadline ] || { echo "build_failed (timeout, see $LOG)"; exit 1; }
        now=$(wc -c < "$LOG")
        if [ "$now" = "$size" ]; then quiet=$((quiet + 1)); else quiet=0; fi
        size=$now
        sleep 2
    done
    answers && echo "build_ready" || { echo "build_failed (see $LOG)"; exit 1; }
    ;;
stop)
    alive && kill_tree "$(cat "$STATE/server.pid")"
    rm -f "$STATE/server.pid" "$STATE/repo"
    echo "stopped"
    ;;
status)
    echo "port_owner: $(port_owner || true)"
    alive && echo "server: running ($(cat "$STATE/server.pid"))" || echo "server: not started by jira-team"
    [ ! -f "$STATE/repo" ] || echo "repo: $(cat "$STATE/repo")"
    ;;
*)
    echo "Usage: $0 start <repo> | wait-build | stop | status" >&2
    exit 2
    ;;
esac
