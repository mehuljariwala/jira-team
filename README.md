# Jira team

A team of AI agents that takes one Jira ticket to a pull request. You approve the plan and the PR; the agents do the reading, planning, coding, reviewing and testing in between.

It runs in [Claude Code](https://claude.com/claude-code) as the `/jira-team` skill. Everything stays on your machine: agents never commit or push, and nothing reaches GitHub or Jira before you approve it.

## How it works

```
Ticket → Understand → Plan → Review → Diff      (plan workflow)
                     ▼
              you approve the plan
                     ▼
Build → Review → Test → Browser → Memory → Wrap-up   (build workflow)
                     ▼
              you approve the PR
                     ▼
       PR comments and QA comments come back as gates too
```

| Agent | Job |
|---|---|
| product manager | reads the ticket, writes the plan and the PR text |
| requirements analyst | turns the ticket into numbered, testable requirements |
| code researcher | finds the code to change and what to reuse, with `file:line` |
| Figma UI/UX | reads the linked designs into exact values |
| implementer | writes the code, fixes findings |
| code reviewer | checks the diff against the repository's own rules |
| end-to-end reviewer | checks the plan and the code against the requirements, triages QA comments |
| tester | writes and runs unit tests, lint and type check |
| user tester / browser tester | uses the change in a real browser / runs a Playwright spec |
| memory keeper | saves lessons that every agent reads before the next ticket |

## Install

Needs macOS, Node 24, Python 3, git, the [GitHub CLI](https://cli.github.com) (logged in) and Claude Code.

```bash
./install.sh
```

Then:

1. Fill in `~/.claude/jira-team/config.json`.
2. Export `JIRA_TOKEN`: a personal access token of **Jira Data Center or Server** (sent as a Bearer token, REST API v2). Jira Cloud uses another sign-in and is not supported yet.
3. Start a new Claude Code session and type `/jira-team ABC-123`.

| Config key | What it is |
|---|---|
| `jiraUrl` | address of your Jira, without a slash at the end |
| `repo`, `baseBranch` | the checkout the team works in and the branch PRs go to |
| `githubRepo`, `githubUser` | `org/name`, and the `gh` account to use (empty: the active one) |
| `githubOrgs` | only repositories of these organisations can be added for reading |
| `localUrl`, `serverCommand` | how to start your app and where it answers |
| `formatCommand` | runs before each commit |
| `reviewStatus`, `qaStatus`, `doneStatuses`, `reopenedStatuses` | the names in your Jira workflow |

### Browser tests (optional)

```bash
cd ~/.claude/jira-team/browser && npm install && npx playwright install chromium
cp accounts.example.json accounts.json && chmod 600 accounts.json   # test accounts only
claude mcp add playwright -- node ~/.claude/jira-team/browser/node_modules/@playwright/mcp/cli.js \
  --cdp-endpoint http://127.0.0.1:9222 --init-script ~/.claude/jira-team/browser/mcp-init.js \
  --output-dir ~/.claude/jira-team/browser/mcp-output
```

Adapt two files to your app: the flag object and tracking function at the top of `browser/mcp-init.js`, and the sign-in steps in `browser/global-setup.ts`.

Check the runner: `bash ~/.claude/jira-team/browser/selftest/run.sh` prints 4 passed, 1 failed (on purpose), 3 skipped of 8.

## Use

```
/jira-team ABC-123            start, or continue from the saved stage
/jira-team ABC-123 status     show the saved state
/jira-team ABC-123 browser    browser tests only
/jira-team resume             first command in a new session
/jira-team dashboard          http://localhost:4317
```

## Dashboard

A local page (127.0.0.1 only, no dependencies): a board of tickets, live runs, gate buttons, plan and code diffs, PR and QA comments, browser results, cost per phase, a code search and a map of all your repositories, and VS Code inside the page.

Code search by symbol and the repository map need the [CodeGraph](https://www.npmjs.com/package/@colbymchenry/codegraph) CLI. The editor needs Visual Studio Code in `/Applications`.

## Without the Workflow tool

Claude Code runs the two workflow scripts itself. Elsewhere, `engine/run.mjs` runs the same two files:

```bash
node ~/.claude/jira-team/engine/run.mjs plan --args '{"key":"ABC-123","dir":"/abs/artifacts","repo":"/abs/repo","base":"main"}'
```

`engine/adapters/<tool>.mjs` decides which agent program does the work; only `claude` exists today.

## Folders

| Path | What |
|---|---|
| `skill/` | the `/jira-team` command and the gates |
| `agents/` | the eleven roles |
| `team/jira-team-plan.js`, `team/jira-team-build.js` | the two workflows |
| `team/engine/` | runner for places without the Workflow tool |
| `team/dashboard/` | the local dashboard |
| `team/scripts/` | Jira, GitHub, branch, server and watcher helpers |
| `team/browser/` | Playwright runner and browser hooks |

## Tests

```bash
cd team/dashboard && node --test *.test.mjs
cd team && node --test engine/engine.test.mjs
```

Fonts in `team/dashboard/fonts/` are under the SIL Open Font License; the licence texts are next to them.
