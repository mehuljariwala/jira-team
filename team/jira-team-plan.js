export const meta = {
  name: 'jira-team-plan',
  description: 'Jira team: read the ticket, research requirements, code and Figma, then write and review an implementation plan',
  whenToUse: 'Started by the /jira-team skill with a Jira key; ends at the plan gate',
  phases: [
    { title: 'Ticket', detail: 'product manager reads the Jira ticket' },
    { title: 'Understand', detail: 'requirements, code research and Figma in parallel' },
    { title: 'Plan', detail: 'product manager writes the plan' },
    { title: 'Review', detail: 'end-to-end reviewer challenges the plan' },
    { title: 'Diff', detail: 'product manager previews the change as a diff' },
  ],
}

const key = args && args.key
const dir = args && args.dir
const repo = args && args.repo
const base = (args && args.base) || 'main'
const feedback = (args && args.feedback) || ''
const MAX_PLAN_REVIEWS = 2

if (!key || !dir || !repo) {
  throw new Error('jira-team-plan needs args { key, dir, repo, base?, feedback? }')
}

const group = (args && Array.isArray(args.group)) ? args.group : []

const ctx = [
  `Jira key: ${key}`,
  `Repository: ${repo}`,
  `Base branch: ${base}`,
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
  'jt-memory-keeper': 'low',
}

const ROLE_MODEL = {
  'jt-requirements-analyst': 'sonnet',
  'jt-code-researcher': 'sonnet',
  'jt-figma-ux': 'sonnet',
  'jt-memory-keeper': 'sonnet',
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

const TICKET = {
  type: 'object',
  properties: {
    blocked: { type: 'boolean' },
    blockedReason: { type: 'string' },
    title: { type: 'string' },
    type: { type: 'string' },
    status: { type: 'string' },
    problem: { type: 'string' },
    acceptanceCriteria: STRINGS,
    scope: { type: 'string' },
    outOfScope: STRINGS,
    figmaLinks: STRINGS,
    linkedIssues: STRINGS,
    openQuestions: STRINGS,
  },
  required: ['blocked', 'title', 'acceptanceCriteria', 'figmaLinks', 'openQuestions'],
}

const REQUIREMENTS = {
  type: 'object',
  properties: {
    requirements: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, text: { type: 'string' }, source: { type: 'string' } },
        required: ['id', 'text', 'source'],
      },
    },
    edgeCases: STRINGS,
    analytics: STRINGS,
    flags: STRINGS,
    copy: STRINGS,
    ambiguities: STRINGS,
  },
  required: ['requirements', 'edgeCases', 'ambiguities'],
}

const RESEARCH = {
  type: 'object',
  properties: {
    projects: STRINGS,
    areas: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, why: { type: 'string' } },
        required: ['path', 'why'],
      },
    },
    reuse: STRINGS,
    flags: STRINGS,
    tests: STRINGS,
    risks: STRINGS,
  },
  required: ['projects', 'areas', 'reuse', 'risks'],
}

const FIGMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['done', 'skipped', 'blocked'] },
    reason: { type: 'string' },
    components: STRINGS,
    tokens: STRINGS,
    a11y: STRINGS,
    copy: STRINGS,
    gaps: STRINGS,
  },
  required: ['status'],
}

const PLAN = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          files: STRINGS,
          covers: STRINGS,
        },
        required: ['id', 'title', 'files', 'covers'],
      },
    },
    flag: { type: 'string' },
    testPlan: STRINGS,
    risks: STRINGS,
    openQuestions: STRINGS,
  },
  required: ['summary', 'steps', 'testPlan', 'openQuestions'],
}

const DIFF_PREVIEW = {
  type: 'object',
  properties: {
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          change: { type: 'string', enum: ['new', 'modified'] },
          step: { type: 'string' },
        },
        required: ['path', 'change'],
      },
    },
  },
  required: ['files'],
}

const PLAN_REVIEW = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['approve', 'revise'] },
    gaps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          where: { type: 'string' },
          issue: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['severity', 'where', 'issue', 'fix'],
      },
    },
  },
  required: ['verdict', 'gaps'],
}

phase('Ticket')
const ticket = await asRole(
  `${ctx}\n\nMode: ticket.\nRead ${key} and write ${dir}/ticket.md as your instructions describe.`,
  { label: 'product manager: ticket', phase: 'Ticket', agentType: 'jt-product-manager', schema: TICKET },
)

if (!ticket) {
  throw new Error(`The product manager could not read ${key}`)
}
if (ticket.blocked) {
  return { key, dir, status: 'blocked', reason: ticket.blockedReason || 'ticket could not be read' }
}

phase('Understand')
const figmaLinks = ticket.figmaLinks || []
const [requirements, research, figma] = await parallel([
  () => asRole(
    `${ctx}\n\nRead ${dir}/ticket.md (and ${dir}/ticket.json for detail). Write ${dir}/requirements.md.`,
    { label: 'requirements analyst', phase: 'Understand', agentType: 'jt-requirements-analyst', schema: REQUIREMENTS },
  ),
  () => asRole(
    `${ctx}\n\nRead ${dir}/ticket.md. Research the repository and write ${dir}/research.md. Context repositories you may read, and only read, are the entries with "use": true in ~/.claude/jira-team/repos.json; your instructions say when.`,
    { label: 'code researcher', phase: 'Understand', agentType: 'jt-code-researcher', schema: RESEARCH },
  ),
  () => figmaLinks.length
    ? asRole(
      `${ctx}\n\nFigma links from the ticket:\n${figmaLinks.join('\n')}\n\nRead ${dir}/ticket.md, review the designs and write ${dir}/figma.md.`,
      { label: 'figma ux', phase: 'Understand', agentType: 'jt-figma-ux', schema: FIGMA },
    )
    : Promise.resolve({ status: 'skipped', reason: 'no Figma links in the ticket' }),
])

const missing = []
if (!requirements) missing.push('requirements')
if (!research) missing.push('research')
if (!figma) missing.push('figma')
if (missing.length) {
  log(`Continuing without: ${missing.join(', ')}`)
}
if (figma && figma.status === 'skipped') {
  log('Figma: skipped, the ticket has no Figma links')
}

const inputs = [
  `${dir}/ticket.md`,
  requirements ? `${dir}/requirements.md` : null,
  research ? `${dir}/research.md` : null,
  figma && figma.status === 'done' ? `${dir}/figma.md` : null,
].filter(Boolean)

phase('Plan')
let plan = await asRole(
  [
    ctx,
    '',
    'Mode: plan.',
    `Inputs: ${inputs.join(', ')}.`,
    missing.length ? `Not available (agent failed): ${missing.join(', ')}. Say in the plan what that leaves unverified.` : '',
    feedback ? `Developer feedback on the previous plan, apply all of it:\n${feedback}` : '',
    `Write ${dir}/plan.md.`,
  ].filter(Boolean).join('\n'),
  { label: 'product manager: plan', phase: 'Plan', agentType: 'jt-product-manager', schema: PLAN },
)

if (!plan) {
  throw new Error('The product manager could not write the plan')
}

let review = null
let revisedUnreviewed = false
for (let round = 1; round <= MAX_PLAN_REVIEWS; round++) {
  review = await asRole(
    `${ctx}\n\nMode: plan.\nReview ${dir}/plan.md against ${inputs.join(', ')}.\nWrite your report to ${dir}/plan-review-${round}.md.`,
    { label: `e2e reviewer: plan r${round}`, phase: 'Review', agentType: 'jt-e2e-reviewer', schema: PLAN_REVIEW },
  )
  const serious = review ? review.gaps.filter(g => g.severity !== 'minor') : []
  if (!review || review.verdict === 'approve' || !serious.length || round === MAX_PLAN_REVIEWS) {
    break
  }
  const revised = await asRole(
    `${ctx}\n\nMode: revise.\nRead ${dir}/plan.md and the review ${dir}/plan-review-${round}.md. Update ${dir}/plan.md.`,
    { label: `product manager: revise r${round}`, phase: 'Plan', agentType: 'jt-product-manager', schema: PLAN },
  )
  if (revised) {
    plan = revised
  }
  if (!serious.some(g => g.severity === 'blocker')) {
    revisedUnreviewed = true
    log(`Plan revised for ${serious.length} major gap(s); no blockers, so it goes to the plan gate without another review`)
    break
  }
}

const openGaps = review ? review.gaps.filter(g => g.severity !== 'minor') : []

const diffPreview = await asRole(
  `${ctx}\n\nMode: diff.\nRead ${dir}/plan.md and ${dir}/research.md. Write ${dir}/plan-diff.md.`,
  { label: 'product manager: diff preview', phase: 'Diff', agentType: 'jt-product-manager', schema: DIFF_PREVIEW },
)
if (!diffPreview) {
  log('Diff preview was not written; the plan gate can still go ahead')
}

return {
  key,
  dir,
  status: 'planned',
  title: ticket.title,
  acceptanceCriteria: ticket.acceptanceCriteria.length,
  figma: figma ? figma.status : 'failed',
  missing,
  plan,
  reviewVerdict: review ? review.verdict : 'not reviewed',
  diffPreviewFiles: diffPreview ? diffPreview.files : [],
  openGaps,
  revisedUnreviewed,
  openQuestions: [
    ...(ticket.openQuestions || []),
    ...(requirements ? requirements.ambiguities : []),
    ...(plan.openQuestions || []),
  ],
}
