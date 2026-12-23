#!/bin/bash
# Publishes browser test evidence: pushes the chosen screenshots to <KEY>-screenshots, writes a "Browser test evidence" section into the PR description and attaches the same images to the Jira ticket with a comment.
# Usage: publish-evidence.sh <KEY> <PR_NUMBER> [--dry-run] [--max N]
# Reads ~/.claude/jira-team/<KEY>/browser/summary.json and browser-report.md. Prints what it posted (or would post with --dry-run).
set -uo pipefail
. "$(dirname "$0")/config.sh"
shopt -s nullglob

KEY="${1:?usage: publish-evidence.sh KEY PR_NUMBER [--dry-run] [--max N]}"
PR="${2:?usage: publish-evidence.sh KEY PR_NUMBER [--dry-run] [--max N]}"
shift 2
DRY=0; MAX=12
while [ $# -gt 0 ]; do
    case "$1" in --dry-run) DRY=1 ;; --max) MAX="$2"; shift ;; esac
    shift
done
[[ "$KEY" =~ ^[A-Z][A-Z0-9]+-[0-9]+$ ]] || { echo "bad key"; exit 2; }
DIR="${JT_DIR:-$HOME/.claude/jira-team/$KEY}"
REPO_DIR="$CFG_repo"
GH_REPO="$CFG_githubRepo"
BRANCH="$KEY-screenshots"
STAMP=$(date +%Y%m%d%H%M)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
[ -f "$DIR/browser/summary.json" ] || { echo "no_summary ($DIR/browser/summary.json)"; exit 2; }

python3 - "$DIR" "$WORK" "$MAX" "$KEY" "$STAMP" <<'PY' || exit 2
import json, os, re, shutil, sys
dir_, work, max_n, key, stamp = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5]
summary = json.load(open(os.path.join(dir_, 'browser/summary.json')))
order = {'unexpected': 0, 'flaky': 1, 'expected': 2, 'skipped': 3}
seen, picked = set(), []
for c in sorted(summary.get('cases', []), key=lambda c: order.get(c.get('status'), 9)):
    shot = c.get('screenshot')
    if not shot or not os.path.isfile(shot) or shot in seen or re.search(r'inbox|otp|verification-code', shot, re.I):
        continue
    seen.add(shot)
    case_id = (re.match(r'^((?:UC|BC)-\d+[a-z]?)', c.get('title', '')) or [None, 'case'])[1]
    name = f"{key}-{case_id}-{c.get('project', 'desktop')}-{stamp}{os.path.splitext(shot)[1] or '.png'}"
    shutil.copy(shot, os.path.join(work, name))
    picked.append({'file': name, 'title': c.get('title', ''), 'status': c.get('status'), 'project': c.get('project', ''), 'error': c.get('error')})
    if len(picked) >= max_n:
        break
json.dump({'stats': summary.get('stats', {}), 'picked': picked}, open(os.path.join(work, 'evidence.json'), 'w'), indent=2)
print(f"picked {len(picked)} screenshot(s)")
PY

IMAGES=("$WORK"/*.png "$WORK"/*.jpg "$WORK"/*.jpeg)
[ ${#IMAGES[@]} -gt 0 ] || { echo "no_screenshots"; exit 2; }

if [ "$DRY" = 0 ]; then
    cd "$REPO_DIR" || exit 2
    git fetch -q origin "refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2> /dev/null
    PARENT=$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2> /dev/null || true)
    TREE_INPUT=""
    for f in "${IMAGES[@]}"; do
        SHA=$(git hash-object -w "$f")
        TREE_INPUT+="100644 blob $SHA	$(basename "$f")"$'\n'
    done
    TREE=$(printf '%s' "$TREE_INPUT" | git mktree)
    if [ -n "$PARENT" ]; then
        COMMIT=$(git commit-tree "$TREE" -p "$PARENT" -m "$KEY browser test evidence $STAMP")
    else
        COMMIT=$(git commit-tree "$TREE" -m "$KEY browser test evidence $STAMP")
    fi
    git push --no-verify -q origin "${COMMIT}:refs/heads/${BRANCH}" 2>&1 | sed -E 's#https://[^@]*@#https://***@#' | grep -v '^remote:' || true
    echo "pushed $BRANCH at ${COMMIT:0:11}"
else
    COMMIT="DRYRUN"
fi

export GH_TOKEN="$(gh_token 2> /dev/null)"
[ "$DRY" = 0 ] && gh pr view "$PR" --repo "$GH_REPO" --json body --jq .body > "$WORK/body.md" || echo "" > "$WORK/body.md"

python3 - "$WORK" "$COMMIT" "$GH_REPO" "$PR" "$KEY" "$DIR" <<'PY' || exit 2
import json, os, re, sys
work, commit, repo, pr, key, dir_ = sys.argv[1:7]
ev = json.load(open(os.path.join(work, 'evidence.json')))
s = ev['stats']
label = {'expected': 'pass', 'unexpected': 'fail', 'flaky': 'flaky', 'skipped': 'skipped'}
report = open(os.path.join(dir_, 'browser-report.md')).read() if os.path.exists(os.path.join(dir_, 'browser-report.md')) else ''
status_line = next((l.strip() for l in report.splitlines() if l.strip() and not l.startswith('#')), '')
counts = f"{s.get('passed', 0)} passed, {s.get('failed', 0)} failed, {s.get('flaky', 0)} flaky, {s.get('skipped', 0)} skipped of {s.get('total', 0)}"

rows = []
for p in ev['picked']:
    url = f"https://github.com/{repo}/blob/{commit}/{p['file']}?raw=true"
    note = f"<br><sub>{p['error'][:160]}</sub>" if p.get('error') and p['status'] != 'expected' else ''
    rows.append(f"| <img src=\"{url}\" width=\"320\"> | **{label.get(p['status'], p['status'])}** · {p['project']}<br>{p['title']}{note} |")
section = "\n".join([
    "<!-- browser-evidence -->",
    "## Browser test evidence",
    "",
    f"End-to-end run in a real browser against the local server built from this branch: {counts}.",
    f"> {status_line}" if status_line else "",
    "",
    "| Screenshot | Scenario |",
    "| --- | --- |",
    *rows,
    "",
    "<sub>Images render for signed-in repo members. The full report and every screenshot are in the jira-team dashboard.</sub>",
    "<!-- /browser-evidence -->",
])
body = open(os.path.join(work, 'body.md')).read().rstrip()
body = re.sub(r"<!-- browser-evidence -->.*?<!-- /browser-evidence -->", section, body, flags=re.S) if '<!-- browser-evidence -->' in body else (body + "\n\n" + section)
open(os.path.join(work, 'new-body.md'), 'w').write(body + "\n")

jira = [f"h3. Browser test evidence for [PR #{pr}|https://github.com/{repo}/pull/{pr}]", "", f"End-to-end run in a real browser against the local server built from the PR branch: {counts}."]
if status_line:
    jira += ["", f"{{quote}}{status_line}{{quote}}"]
jira.append("")
for p in ev['picked']:
    jira += [f"*{label.get(p['status'], p['status'])}* ({p['project']}): {p['title']}", f"!{p['file']}|thumbnail!", ""]
open(os.path.join(work, 'jira.txt'), 'w').write("\n".join(jira).strip() + "\n")
print(f"prepared PR section ({len(rows)} images) and Jira comment")
PY

if [ "$DRY" = 1 ]; then
    echo "--- PR section (dry run):"; sed -n '/<!-- browser-evidence -->/,/<!-- \/browser-evidence -->/p' "$WORK/new-body.md"
    echo "--- Jira comment (dry run):"; cat "$WORK/jira.txt"
    exit 0
fi

gh pr edit "$PR" --repo "$GH_REPO" --body-file "$WORK/new-body.md" > /dev/null && echo "updated PR #$PR description"

for f in "${IMAGES[@]}"; do
    code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $JIRA_TOKEN" -H "X-Atlassian-Token: no-check" \
        -F "file=@$f" "$CFG_jiraUrl/rest/api/2/issue/$KEY/attachments")
    [ "$code" = "200" ] || echo "attach failed for $(basename "$f") (HTTP $code)"
done
echo "attached screenshots to $KEY"
bash "$HOME/.claude/jira-team/scripts/post-jira-comment.sh" "$KEY" "$WORK/jira.txt"
