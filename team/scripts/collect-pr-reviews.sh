#!/bin/bash
# Collects new PR review comments (Copilot inline threads, review bodies, human comments) from recently updated PRs into a dated file for the memory keeper.
# Usage: collect-pr-reviews.sh [DAYS=7] [LIMIT=40] [OWNER/REPO=config.json githubRepo] [updated|created]
# For any other repository it also writes what each PR is about (description, folders) the first time it sees the PR.
# Prints the output path and counts; prints "no_new_comments" when nothing new was found. Seen thread/review ids are kept in learning-sources/.seen-ids.
set -uo pipefail
. "$(dirname "$0")/config.sh"
DAYS="${1:-7}"
LIMIT="${2:-40}"
MAIN="$CFG_githubRepo"
R="${3:-$MAIN}"
FIELD="${4:-updated}"
PREFIX=""
[ "$R" = "$MAIN" ] || PREFIX="${R#*/}-"
DIR="$HOME/.claude/jira-team/learning-sources"
SEEN="$DIR/.seen-ids"
OUT="$DIR/${PREFIX}pr-reviews-$(date +%Y%m%d).md"
[ ! -e "$OUT" ] || OUT="${OUT%.md}-$(date +%H%M%S).md"
mkdir -p "$DIR"
touch "$SEEN"
export GH_TOKEN="$(gh_token 2> /dev/null)"
SINCE=$(date -v-"${DAYS}"d +%Y-%m-%d 2> /dev/null || date -d "-${DAYS} days" +%Y-%m-%d)
TMP=$(mktemp -d)
LIST="$TMP/list"
trap 'rm -rf "$TMP"' EXIT
gh pr list --repo "$R" --state all --limit "$LIMIT" --search "$FIELD:>=$SINCE" --json number,title,author --jq '.[] | "\(.number)\t\(.author.login)\t\(.title)"' > "$LIST"
fetch() {
    gh api graphql -f query="query{repository(owner:\"${2%/*}\",name:\"${2#*/}\"){pullRequest(number:$1){state body additions deletions files(first:60){nodes{path}} reviews(first:40){nodes{id author{login} state body}} reviewThreads(first:100){nodes{id isResolved comments(first:10){nodes{author{login} path line body}}}} comments(first:50){nodes{id author{login} body}}}}}" > "$3/$1.json" 2> /dev/null || rm -f "$3/$1.json"
}
export -f fetch
cut -f1 "$LIST" | xargs -P 6 -I{} bash -c 'fetch "$@"' _ {} "$R" "$TMP"
: > "$OUT"
while IFS=$'\t' read -r n author title; do
    [ -s "$TMP/$n.json" ] || { echo "fetch_failed: PR #$n" >&2; continue; }
    python3 - "$n" "$author" "$title" "$TMP/$n.json" "$SEEN" "$PREFIX" >> "$OUT" << 'PY'
import json, re, sys
n, author, title, path, seen_path, prefix = sys.argv[1:7]
seen = set(open(seen_path).read().split())
try:
    d = json.load(open(path))['data']['repository']['pullRequest']
except Exception:
    sys.exit()
def clean(b, lim):
    b = re.sub(r'<!--.*?-->', '', b or '', flags=re.S)
    b = re.sub(r'<picture>.*?</picture>|<img[^>]*>|<sub>.*?</sub>', '', b, flags=re.S)
    b = re.sub(r'</?(details|summary|strong|p|br|a)[^>]*>', ' ', b)
    return re.sub(r'\s+', ' ', b).strip()[:lim]
bots = {'github-actions', 'sonarcloud', 'codecov'}
lines, new_ids = [], []
for r in d['reviews']['nodes']:
    a = (r.get('author') or {}).get('login', '?')
    if r['id'] in seen or not r.get('body') or a in bots:
        continue
    new_ids.append(r['id'])
    if prefix and a.startswith('copilot'):
        continue
    lines.append(f"- REVIEW [{a}] {r['state']}: {clean(r['body'], 900)}")
for t in d['reviewThreads']['nodes']:
    cs = t['comments']['nodes']
    if t['id'] in seen or not cs:
        continue
    a = (cs[0].get('author') or {}).get('login', '?')
    if a in bots:
        continue
    new_ids.append(t['id'])
    reply = ' | '.join(f"{(c.get('author') or {}).get('login', '?')}: {clean(c['body'], 250)}" for c in cs[1:])
    lines.append(f"- THREAD [{a}] {cs[0].get('path')}:{cs[0].get('line')} resolved={t['isResolved']}: {clean(cs[0]['body'], 900)}" + (f" || replies: {reply}" if reply else ''))
for c in d['comments']['nodes']:
    a = (c.get('author') or {}).get('login', '?')
    b = c.get('body') or ''
    if c['id'] in seen or a in bots or not b.strip():
        continue
    new_ids.append(c['id'])
    lines.append(f"- COMMENT [{a}]: {clean(b, 600)}")
about_id = f'about:{prefix}{n}'
first = bool(prefix) and about_id not in seen
if lines or first:
    print(f"## PR #{n} ({author}) {title}")
    if first:
        new_ids.append(about_id)
        files = [f['path'] for f in (d.get('files') or {}).get('nodes', [])]
        print(f"- ABOUT {d['state']} +{d['additions']}/-{d['deletions']}: {clean(d['body'], 700)}")
        folders = list(dict.fromkeys('/'.join(f.split('/')[:-1][:9]) or f for f in files))
        print(f"- FOLDERS ({len(files)}{'+' if len(files) == 60 else ''} files): {', '.join(folders[:6])}")
    if lines:
        print('\n'.join(lines))
    print()
    with open(seen_path, 'a') as f:
        f.write('\n'.join(new_ids) + '\n')
PY
done < "$LIST"
if [ ! -s "$OUT" ]; then
    rm -f "$OUT"
    echo "no_new_comments (PRs scanned: $(wc -l < "$LIST" | tr -d ' '), since $SINCE)"
    exit 0
fi
echo "file: $OUT"
echo "PRs scanned: $(wc -l < "$LIST" | tr -d ' ') since $SINCE; PRs with new comments: $(grep -c '^## PR' "$OUT"); threads: $(grep -c '^- THREAD' "$OUT"); reviews: $(grep -c '^- REVIEW' "$OUT"); comments: $(grep -c '^- COMMENT' "$OUT")"
