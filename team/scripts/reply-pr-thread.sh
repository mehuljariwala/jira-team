#!/usr/bin/env bash
# Usage: reply-pr-thread.sh <THREAD_ID> <BODY_FILE> [resolve]
# Replies on one PR review thread with the text in BODY_FILE; with "resolve", also resolves the thread.
set -euo pipefail
. "$(dirname "$0")/config.sh"
THREAD="${1:?usage: reply-pr-thread.sh THREAD_ID BODY_FILE [resolve]}"
BODY="${2:?usage: reply-pr-thread.sh THREAD_ID BODY_FILE [resolve]}"
[[ "$THREAD" =~ ^PRRT_[A-Za-z0-9_-]+$ ]] || { echo "bad thread id"; exit 2; }
[ -s "$BODY" ] || { echo "empty body file"; exit 2; }
GH_TOKEN="$(gh_token)"
export GH_TOKEN
gh api graphql -F threadId="$THREAD" -F body=@"$BODY" -f query='
mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) { comment { url } }
}' --jq '.data.addPullRequestReviewThreadReply.comment.url'
if [ "${3:-}" = "resolve" ]; then
  gh api graphql -F threadId="$THREAD" -f query='
mutation($threadId: ID!) { resolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } } }' --jq '"resolved=" + (.data.resolveReviewThread.thread.isResolved | tostring)'
fi
