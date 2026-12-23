#!/usr/bin/env bash
# Background commands for tools that have none of their own.
# Usage: bg.sh start NAME COMMAND [ARG...] | wait NAME [SECONDS] | stop NAME | list
# wait prints the output and the exit code when the command has ended, or "still running" after SECONDS (default 90).
set -euo pipefail
DIR="${JT_BG_DIR:-$HOME/.claude/jira-team/bg}"
mkdir -p "$DIR"
ACTION="${1:-}"
NAME="${2:-}"
[ "$ACTION" = list ] || [[ "$NAME" =~ ^[A-Za-z0-9._-]+$ ]] || { sed -n '3,4p' "$0" >&2; exit 2; }
F="$DIR/$NAME"

# The start time is stored with the pid, so a pid that macOS has given to another program is never touched.
alive() {
  [ -f "$1.pid" ] || return 1
  local pid started
  { read -r pid; read -r started; } < "$1.pid"
  [ "$(ps -o lstart= -p "$pid" 2>/dev/null | xargs)" = "$started" ]
}

case "$ACTION" in
  start)
    shift 2
    [ $# -gt 0 ] || { echo "nothing to start" >&2; exit 2; }
    if alive "$F"; then echo "$NAME is already running" >&2; exit 1; fi
    rm -f "$F.pid" "$F.exit" "$F.log"
    # shellcheck disable=SC2016
    nohup bash -c 'out=$1; shift; "$@" & child=$!; trap "kill -TERM $child 2>/dev/null" TERM INT; code=0; wait "$child" || code=$?; while kill -0 "$child" 2>/dev/null; do code=0; wait "$child" || code=$?; done; echo "$code" > "$out"' bg "$F.exit" "$@" > "$F.log" 2>&1 < /dev/null &
    pid=$!
    printf '%s\n%s\n' "$pid" "$(ps -o lstart= -p "$pid" | xargs)" > "$F.pid"
    echo "$NAME started; output: $F.log"
    ;;
  wait)
    [ -f "$F.pid" ] || { echo "$NAME was never started" >&2; exit 1; }
    end=$((SECONDS + ${3:-90}))
    while [ ! -f "$F.exit" ] && alive "$F" && [ "$SECONDS" -lt "$end" ]; do sleep 1; done
    if [ -f "$F.exit" ]; then cat "$F.log"; echo "[ended with code $(cat "$F.exit")]"
    elif alive "$F"; then tail -n 5 "$F.log"; echo "[still running]"
    else cat "$F.log"; echo "[ended without a code]"; fi
    ;;
  stop)
    if alive "$F"; then kill -TERM "$(head -n 1 "$F.pid")"; echo "$NAME stopped"; else echo "$NAME is not running"; fi
    ;;
  list)
    for p in "$DIR"/*.pid; do [ -e "$p" ] || continue; n="${p%.pid}"; echo "$(basename "$n") $(alive "$n" && echo running || echo ended)"; done
    ;;
  *) sed -n '3,4p' "$0" >&2; exit 2 ;;
esac
