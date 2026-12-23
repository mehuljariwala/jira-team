#!/bin/bash
# CodeGraph lives inside one nvm Node version and needs that version to run.
for bin in $(dirname "$(command -v codegraph 2>/dev/null)" 2>/dev/null) "$HOME"/.nvm/versions/node/*/bin; do
  if [ -e "$bin/codegraph" ] && [ -x "$bin/node" ]; then
    exec "$bin/node" "$bin/codegraph" "$@"
  fi
done
echo "codegraph_not_installed" >&2
exit 127
