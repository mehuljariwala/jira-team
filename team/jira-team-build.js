export const meta = {
  name: 'jira-team-build',
  description: 'Jira team: implement the approved plan, review it against the repository's rules and the requirements, test it, record lessons and draft the PR',
  whenToUse: 'Started by the /jira-team skill after the plan gate; ends at the PR gate',
  phases: [
    { title: 'Build', detail: 'implementer writes the code from the approved plan' },
    { title: 'Review', detail: 'code reviewer and end-to-end reviewer, then fixes' },
    { title: 'Test', detail: 'tester writes and runs the tests, then fixes' },
    { title: 'Browser', detail: 'user tester walks every use case in the built-in browser with the test accounts, then fixes' },
    { title: 'Memory', detail: 'memory keeper records the lessons' },
    { title: 'Wrap-up', detail: 'product manager writes the summary and the PR draft' },
  ],
}

if (args && args.dryRun) {
  return { ok: true, dryRun: true, phases: ['Build', 'Review', 'Test', 'Browser', 'Memory', 'Wrap-up'] }
}

const key = args && args.key
const dir = args && args.dir
const repo = args && args.repo
const base = (args && args.base) || 'main'
const branch = args && args.branch
const MAX_REVIEW_ROUNDS = (args && args.maxReviewRounds) || 2
const MAX_TEST_ROUNDS = (args && args.maxTestRounds) || 2
const MAX_BROWSER_ROUNDS = (args && args.maxBrowserRounds) || 2
const RUN_BROWSER = !(args && args.browser === false)

if (!key || !dir || !repo || !branch) {
  throw new Error('jira-team-build needs args { key, dir, repo, branch, base? }')
}

const group = (args && Array.isArray(args.group)) ? args.group : []

const ctx = [
  `Jira key: ${key}`,
  `Repository: ${repo}`,
  `Base branch: ${base}`,
  `Branch (already checked out, do not switch): ${branch}`,
  `Artifacts directory: ${dir}`,
  ...(group.length ? [`Grouped tickets (one branch, one PR): ${key} (primary), ${group.join(', ')}. Read every one of them in Jira; the requirements, plan, code, tests and PR must cover all of them, and the PR title starts with every key, e.g. [${[key, ...group].join('][')}].`] : []),
].join('\n')

const AGENT_DIR = '~/.claude/agents'
const announcedRoles = new Set()
const ROLE_EFFORT = {
  'jt-product-manager': 'medium',
  'jt-requirements-analyst': 'low',
  'jt-code-researcher': 'low',
  'jt-figma-ux': 'low',
  'jt-e2e-reviewer': 'medium',
  'jt-implementer': 'medium',
  'jt-code-reviewer': 'medium',
  'jt-tester': 'medium',
  'jt-browser-tester': 'medium',
  'jt-user-tester': 'medium',
  'jt-memory-keeper': 'low',
}

const ROLE_MODEL = {
  'jt-requirements-analyst': 'sonnet',
  'jt-code-researcher': 'sonnet',
  'jt-figma-ux': 'sonnet',
  'jt-memory-keeper': 'sonnet',
  'jt-user-tester': 'sonnet',
  'jt-browser-tester': 'sonnet',
}
const MODE_MODEL = { 'product manager: ticket': 'sonnet' }

const asRole = async (prompt, roleOpts) => {
  const model = MODE_MODEL[roleOpts.label] || ROLE_MODEL[roleOpts.agentType]
  const opts = { ...roleOpts, effort: ROLE_EFFORT[roleOpts.agentType], ...(model ? { model } : {}) }
  try {
    return await agent(prompt, opts)
  } catch (error) {
    const role = opts && opts.agentType
    if (!role || !String(error && error.message).includes(`agent type '${role}' not found`)) {
      throw error
    }
    if (!announcedRoles.has(role)) {
      announcedRoles.add(role)
      log(`${role} is not registered in this session; running it from ${AGENT_DIR}/${role}.md`)
    }
    const { agentType, ...rest } = opts
    return agent(`Your role instructions are in ${AGENT_DIR}/${role}.md. Read that file first and follow it exactly. Use only the tools its frontmatter "tools:" line lists, when it has one.\n\n${prompt}`, rest)
  }
}

const STRINGS = { type: 'array', items: { type: 'string' } }

const BUILD = {
  type: 'object',
  properties: {
    blocked: { type: 'boolean' },
    blockedReason: { type: 'string' },
    changedFiles: STRINGS,
    stepsDone: STRINGS,
    stepsSkipped: STRINGS,
    eslint: { type: 'string', enum: ['pass', 'fail', 'not run'] },
    tsc: { type: 'string', enum: ['pass', 'fail', 'not run'] },
    notes: { type: 'string' },
  },
  required: ['blocked', 'changedFiles', 'stepsDone', 'stepsSkipped', 'eslint', 'tsc'],
}

const FINDINGS = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          file: { type: 'string' },
          line: { type: 'number' },
          issue: { type: 'string' },
          fix: { type: 'string' },
          citation: { type: 'string' },
        },
        required: ['severity', 'file', 'issue', 'fix'],
      },
    },
  },
  required: ['findings'],
}

const FIX = {
  type: 'object',
  properties: {
    fixed: STRINGS,
    rejected: {
      type: 'array',
      items: {
        type: 'object',
        properties: { issue: { type: 'string' }, reason: { type: 'string' } },
        required: ['issue', 'reason'],
      },
    },
    changedFiles: STRINGS,
    eslint: { type: 'string', enum: ['pass', 'fail', 'not run'] },
    tsc: { type: 'string', enum: ['pass', 'fail', 'not run'] },
  },
  required: ['fixed', 'rejected', 'changedFiles'],
}

const TEST = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['pass', 'fail'] },
    testFiles: STRINGS,
    summary: { type: 'string' },
    eslint: { type: 'string', enum: ['pass', 'fail', 'not run'] },
    tsc: { type: 'string', enum: ['pass', 'fail', 'not run'] },
    failures: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          test: { type: 'string' },
          error: { type: 'string' },
          cause: { type: 'string', enum: ['code', 'test', 'environment'] },
          where: { type: 'string' },
        },
        required: ['test', 'error', 'cause'],
      },
    },
  },
  required: ['status', 'testFiles', 'summary', 'failures'],
}

const BROWSER = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['pass', 'fail', 'not run'] },
    summary: { type: 'string' },
    positive: { type: 'object', properties: { passed: { type: 'number' }, total: { type: 'number' } } },
    negative: { type: 'object', properties: { passed: { type: 'number' }, total: { type: 'number' } } },
    skipped: STRINGS,
    flaky: STRINGS,
    failures: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          case: { type: 'string' },
          req: { type: 'string' },
          viewport: { type: 'string' },
          error: { type: 'string' },
          cause: { type: 'string', enum: ['code', 'test', 'environment'] },
          where: { type: 'string' },
          screenshot: { type: 'string' },
        },
        required: ['case', 'error', 'cause'],
      },
    },
    reportPath: { type: 'string' },
  },
  required: ['status', 'summary', 'failures'],
}

const MEMORY = {
  type: 'object',
  properties: {
    added: STRINGS,
    merged: STRINGS,
    skipped: STRINGS,
    memoryFiles: STRINGS,
  },
  required: ['added', 'merged', 'skipped'],
}

const WRAP = {
  type: 'object',
  properties: {
    prTitle: { type: 'string' },
    acCovered: { type: 'number' },
    acTotal: { type: 'number' },
    followUps: STRINGS,
  },
  required: ['prTitle', 'acCovered', 'acTotal', 'followUps'],
}

phase('Build')
const build = await asRole(
  `${ctx}\n\nMode: build.\nImplement the approved plan ${dir}/plan.md. Also read ${dir}/research.md and ${dir}/figma.md when they exist. Write a short build report to ${dir}/build.md.`,
  { label: 'implementer: build', phase: 'Build', agentType: 'jt-implementer', schema: BUILD },
)

if (!build) {
  throw new Error('The implementer did not finish the build')
}
if (build.blocked) {
  return { key, dir, status: 'blocked', reason: build.blockedReason || 'build blocked' }
}

const allFindings = []
const rejected = []
let openFindings = []
let lastFixUnreviewed = false
let reviewRounds = 0

for (let round = 1; round <= MAX_REVIEW_ROUNDS; round++) {
  reviewRounds = round
  const [code, e2e] = await parallel([
    () => asRole(
      `${ctx}\n\nReview round ${round}. Review the branch change and write ${dir}/review-code-${round}.md.`,
      { label: `code reviewer r${round}`, phase: 'Review', agentType: 'jt-code-reviewer', schema: FINDINGS },
    ),
    () => asRole(
      `${ctx}\n\nMode: code. Review round ${round}. Check the change against ${dir}/requirements.md and ${dir}/plan.md and write ${dir}/review-e2e-${round}.md.`,
      { label: `e2e reviewer r${round}`, phase: 'Review', agentType: 'jt-e2e-reviewer', schema: FINDINGS },
    ),
  ])

  const found = [
    ...(code ? code.findings.map(f => ({ ...f, reviewer: 'code', round })) : []),
    ...(e2e ? e2e.findings.map(f => ({ ...f, reviewer: 'e2e', round })) : []),
  ]
  if (!code || !e2e) {
    log(`Review round ${round}: ${!code ? 'Code reviewer' : 'end-to-end reviewer'} did not return`)
  }
  allFindings.push(...found)
  openFindings = found.filter(f => f.severity !== 'minor')
  log(`Review round ${round}: ${openFindings.length} blocker/major, ${found.length - openFindings.length} minor`)

  if (!openFindings.length) {
    lastFixUnreviewed = false
    break
  }

  const fix = await asRole(
    `${ctx}\n\nMode: fix.\nFix or reject each blocker and major finding below; minors are optional.\n${JSON.stringify(found, null, 1)}`,
    { label: `implementer: fix r${round}`, phase: 'Review', agentType: 'jt-implementer', schema: FIX },
  )
  if (fix) {
    rejected.push(...fix.rejected.map(r => ({ ...r, round })))
  }
  lastFixUnreviewed = round === MAX_REVIEW_ROUNDS || !openFindings.some(f => f.severity === 'blocker')
  if (lastFixUnreviewed) {
    break
  }
}

if (lastFixUnreviewed) {
  log(`The fixes after review round ${reviewRounds} were not reviewed again${reviewRounds < MAX_REVIEW_ROUNDS ? ' (no blockers, only majors)' : ''}`)
}

let test = null
const testFailures = []

for (let round = 1; round <= MAX_TEST_ROUNDS; round++) {
  test = await asRole(
    `${ctx}\n\nTest round ${round}. Write or update the tests for the change, run them with eslint and tsc, and write ${dir}/test-${round}.md.`,
    { label: `tester r${round}`, phase: 'Test', agentType: 'jt-tester', schema: TEST },
  )
  if (!test || test.status === 'pass') {
    break
  }
  testFailures.push(...test.failures.map(f => ({ ...f, round })))
  const codeFailures = test.failures.filter(f => f.cause === 'code')
  if (!codeFailures.length || round === MAX_TEST_ROUNDS) {
    break
  }
  await asRole(
    `${ctx}\n\nMode: fix.\nThese tests fail because of the source code. Fix the code, not the tests:\n${JSON.stringify(codeFailures, null, 1)}`,
    { label: `implementer: fix t${round}`, phase: 'Test', agentType: 'jt-implementer', schema: FIX },
  )
}

let browser = null
const browserFailures = []

const SMALL_CHANGE_FILES = 3
const sourceFiles = build.changedFiles.filter(f => !/__tests__|\/tests?\/|\.(test|spec)\./.test(f))
const browserScope = (args && args.browserScope) || (args && args.issueType === 'Bug' && sourceFiles.length <= SMALL_CHANGE_FILES ? 'repro' : 'full')

if (RUN_BROWSER) {
  phase('Browser')
  log(browserScope === 'repro' ? `Browser: short check (bug, ${sourceFiles.length} source files): the ticket repro and its closest regressions` : 'Browser: full exploration')
  let browserRole = 'jt-user-tester'
  for (let round = 1; round <= MAX_BROWSER_ROUNDS; round++) {
    const firstRound = browserScope === 'repro'
      ? 'SHORT CHECK, not a full exploration. Run only: (1) the exact steps to reproduce from the ticket, at desktop width, with the expected result; (2) the same steps once at 390x844 when the change is visible on mobile; (3) the one or two closest regressions named in the plan. At most 6 cases, signed out unless the repro needs an account. Take one screenshot per case. If the repro fails or something looks broken near the change, say so with evidence; do not widen the exploration yourself.'
      : browserRole === 'jt-user-tester'
      ? 'Write charters for the change, then explore it in the dedicated Chrome like an intelligent user: vary real inputs from what you observe, judge relevance, copy, layout, speed and accessibility, follow anything odd, and cover signed out and each test account, desktop and mobile, flag on and off, and errors.'
      : 'Write the positive and negative browser cases for the change, then run them.'
    const laterRound = browserRole === 'jt-user-tester'
      ? 'The source code was fixed for the findings. Re-explore around each fix, confirm it with fresh variations, and recheck the checklist.'
      : 'The source code was fixed for the failing cases. Change the spec only where a failure was caused by the test, then run every case again.'
    browser = await asRole(
      `${ctx}\n\nBrowser round ${round}. ${round === 1 ? firstRound : laterRound} Write ${dir}/browser-report.md.`,
      { label: `${browserRole === 'jt-user-tester' ? 'user tester' : 'browser tester'} r${round}`, phase: 'Browser', agentType: browserRole, schema: BROWSER },
    )
    if (round === 1 && browserRole === 'jt-user-tester' && browser && browser.status === 'not run' && /mcp/i.test(browser.summary || '')) {
      log('The built-in browser (Playwright MCP) is not connected; falling back to the scripted Chromium runner')
      browserRole = 'jt-browser-tester'
      round = 0
      continue
    }
    if (!browser || browser.status !== 'fail') {
      break
    }
    browserFailures.push(...browser.failures.map(f => ({ ...f, round })))
    const codeFailures = browser.failures.filter(f => f.cause === 'code')
    if (!codeFailures.length || round === MAX_BROWSER_ROUNDS) {
      break
    }
    await asRole(
      `${ctx}\n\nMode: fix.\nThese browser cases fail because of the source code. The report is ${dir}/browser-report.md and the screenshots are under ${dir}/browser/test-results. Fix the code, not the tests:\n${JSON.stringify(codeFailures, null, 1)}`,
      { label: `implementer: fix b${round}`, phase: 'Browser', agentType: 'jt-implementer', schema: FIX },
    )
    test = await asRole(
      `${ctx}\n\nTest round after browser fix ${round}. Run the related tests with eslint and tsc again; update a test only when the fix changed intended behavior. Write ${dir}/test-b${round}.md.`,
      { label: `tester b${round}`, phase: 'Browser', agentType: 'jt-tester', schema: TEST },
    )
  }
  if (!browser) {
    log('The browser tester did not return')
  }
}

phase('Memory')
const memory = await asRole(
  [
    `Artifacts directory: ${dir}`,
    `Jira key: ${key}`,
    '',
    'Record the lessons from this run.',
    `Review findings:\n${JSON.stringify(allFindings, null, 1)}`,
    `Findings the implementer rejected:\n${JSON.stringify(rejected, null, 1)}`,
    `Test failures:\n${JSON.stringify(testFailures, null, 1)}`,
    `Browser case failures:\n${JSON.stringify(browserFailures, null, 1)}`,
    'Developer corrections: none in this run.',
  ].join('\n\n'),
  { label: 'memory keeper', phase: 'Memory', agentType: 'jt-memory-keeper', schema: MEMORY },
)

phase('Wrap-up')
const reports = [
  `${dir}/build.md`,
  ...Array.from({ length: MAX_REVIEW_ROUNDS }, (_, i) => `${dir}/review-code-${i + 1}.md`),
  ...Array.from({ length: MAX_REVIEW_ROUNDS }, (_, i) => `${dir}/review-e2e-${i + 1}.md`),
  ...Array.from({ length: MAX_TEST_ROUNDS }, (_, i) => `${dir}/test-${i + 1}.md`),
  ...Array.from({ length: MAX_BROWSER_ROUNDS }, (_, i) => `${dir}/test-b${i + 1}.md`),
  `${dir}/browser-report.md`,
]
const wrap = await asRole(
  `${ctx}\n\nMode: summary.\nRead ${dir}/plan.md and whichever of these reports exist: ${reports.join(', ')}.${lastFixUnreviewed ? ' The last review fixes were not reviewed again; say so.' : ''} Write ${dir}/summary.md and ${dir}/pr.md. When ${dir}/browser-report.md exists, add a short "Browser tests" section to both: positive and negative passed/total, skipped with the reason, and any failing case with its cause (no screenshots, no local paths in pr.md).`,
  { label: 'product manager: summary', phase: 'Wrap-up', agentType: 'jt-product-manager', schema: WRAP },
)

return {
  key,
  dir,
  status: 'built',
  branch,
  changedFiles: build.changedFiles,
  stepsSkipped: build.stepsSkipped,
  review: {
    rounds: reviewRounds,
    total: allFindings.length,
    openAtLastReview: openFindings,
    rejected,
    lastFixUnreviewed,
  },
  test: test ? { status: test.status, summary: test.summary, testFiles: test.testFiles, failures: test.failures } : { status: 'not run' },
  browser: browser
    ? { status: browser.status, summary: browser.summary, positive: browser.positive, negative: browser.negative, skipped: browser.skipped, flaky: browser.flaky, failures: browser.failures, reportPath: browser.reportPath }
    : { status: RUN_BROWSER ? 'not run' : 'skipped by args' },
  memory,
  pr: wrap,
}
