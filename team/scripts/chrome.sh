#!/bin/bash
# Runs the dedicated Google Chrome the jira-team user tester drives (Playwright MCP --cdp-endpoint) and the dashboard streams.
# Usage: chrome.sh start | stop | status
# start prints chrome_ready <endpoint> | chrome_running <endpoint> | port_busy | chrome_failed
set -uo pipefail

PORT=9222
ENDPOINT="http://127.0.0.1:$PORT"
DIR="$HOME/.claude/jira-team/browser"
PROFILE="$DIR/.chrome-profile"
PID_FILE="$DIR/server/chrome.pid"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
mkdir -p "$DIR/server"

up() { curl -s -m 2 "$ENDPOINT/json/version" | grep -q webSocketDebuggerUrl; }
ours() { [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; }

case "${1:-}" in
start)
    if up; then
        if ours; then echo "chrome_running $ENDPOINT"; exit 0; fi
        echo "port_busy (something else serves CDP on $PORT)"; exit 3
    fi
    [ -x "$CHROME" ] || { echo "chrome_failed (Google Chrome not found)"; exit 4; }
    nohup "$CHROME" --remote-debugging-port=$PORT --user-data-dir="$PROFILE" --ignore-certificate-errors \
        --no-first-run --no-default-browser-check --window-size=1280,900 about:blank > "$DIR/server/chrome.log" 2>&1 &
    echo $! > "$PID_FILE"
    for _ in $(seq 1 30); do up && { echo "chrome_ready $ENDPOINT"; exit 0; }; sleep 1; done
    echo "chrome_failed (see $DIR/server/chrome.log)"; exit 5
    ;;
stop)
    ours && kill "$(cat "$PID_FILE")"
    rm -f "$PID_FILE"
    echo "stopped"
    ;;
status)
    up && echo "cdp: up at $ENDPOINT" || echo "cdp: down"
    ours && echo "chrome: started by jira-team ($(cat "$PID_FILE"))" || echo "chrome: not started by jira-team"
    ;;
*)
    echo "Usage: $0 start | stop | status" >&2
    exit 2
    ;;
esac
