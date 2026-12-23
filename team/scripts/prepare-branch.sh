#!/usr/bin/env bash
# Usage: prepare-branch.sh <REPO> <BRANCH>
# Refuses a dirty tree, then creates BRANCH from the latest base branch (or checks it out if it exists).
set -euo pipefail
. "$(dirname "$0")/config.sh"
REPO="${1:?usage: prepare-branch.sh REPO BRANCH}"
BRANCH="${2:?usage: prepare-branch.sh REPO BRANCH}"
cd "$REPO"
dirty=$(git status --porcelain)
if [ -n "$dirty" ]; then echo "dirty_tree"; echo "$dirty"; exit 4; fi
[ ! -f package.json ] || [ -d node_modules ] || { echo "no_node_modules in $REPO"; exit 5; }
git fetch -q origin "$CFG_baseBranch"
if git show-ref --verify --quiet "refs/heads/$BRANCH"; then
  echo "branch_exists $BRANCH"; git checkout -q "$BRANCH"
else
  git checkout -q --no-track -b "$BRANCH" "origin/$CFG_baseBranch"; echo "branch_created $BRANCH from $(git rev-parse --short "origin/$CFG_baseBranch")"
fi
