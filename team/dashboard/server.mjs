import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config } from '../config.mjs';
import { createCode } from './code.mjs';
import { createEditorProxy, isEditorPath } from './editor-proxy.mjs';
import { createRepos } from './repos.mjs';

const PORT = Number(process.env.JIRA_TEAM_PORT || 4317);
const HOME = os.homedir();
const TEAM_DIR = path.join(HOME, '.claude', 'jira-team');
const PROJECTS_DIR = path.join(HOME, '.claude', 'projects');
const ENGINE_RUNS_DIR = path.join(TEAM_DIR, 'runs');
const FEEDBACK_FILE = path.join(TEAM_DIR, 'feedback-inbox.json');
const FEEDBACK_ROLES = new Set(['All', 'Product manager', 'Requirements', 'Research', 'Figma', 'Implementer', 'Reviewer', 'Tester']);
const MAX_FEEDBACK_CHARS = 2000;
const REQUEST_MODES = new Set(['look', 'fix', 'fix-pr', 'build', 'replan', 'start', 'browser']);
const TEXT_OPTIONAL_MODES = new Set(['fix-pr', 'build', 'start', 'browser']);
const BROWSER_TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', json: 'application/json', png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', webm: 'video/webm', zip: 'application/zip', svg: 'image/svg+xml', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', ts: 'text/plain; charset=utf-8', woff2: 'font/woff2' };
const RERUN_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure']);
const MAX_REQUEST_CHARS = 4000;
const MEMORY_DIR = path.join(PROJECTS_DIR, config.repo.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
const REPOS_ROOT = path.dirname(config.repo) + path.sep;
const MEMORY_FILE_RE = /^[\w.-]+\.md$/;
const BRANCH_RE = /^[\w./-]+$/;
const MAX_UNTRACKED_LINES = 400;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY_RE = /^[A-Z][A-Z0-9]+-\d+$/;
const FILE_RE = /^[\w.-]+\.(md|json)$/;
const RUNNING_WINDOW_MS = 10 * 60 * 1000;
const RUN_DIR_CACHE_MS = 15 * 1000;
const ROLE_LABEL = /^(product manager|requirements analyst|code researcher|figma ux|e2e reviewer|implementer|code reviewer|tester|memory keeper)/;
const TOKEN_FILE = path.join(HERE, '.token');

function loadToken() {
  try {
    const saved = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (/^[a-f0-9]{48}$/.test(saved)) {
      return saved;
    }
  } catch {
    // no saved token yet
  }
  const fresh = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, fresh, { mode: 0o600 });
  return fresh;
}

const TOKEN = loadToken();
const ALLOWED_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);
const GATES = new Set(['plan', 'pr', 'review', 'qa', 'ship']);
const GATE_DECISIONS = { plan: new Set(['approve', 'change', 'stop']), pr: new Set(['approve', 'change', 'stop']), review: new Set(['fix', 'stop']), qa: new Set(['fix', 'reply', 'ignore']), ship: new Set(['approve', 'stop']) };
const THREAD_RE = /^PRRT_[\w-]+$/;
const MAX_THREADS = 100;
const MAX_BODY_BYTES = 20 * 1024;
const MAX_NOTES_CHARS = 4000;
const PHASES = {
  plan: ['Ticket', 'Understand', 'Plan', 'Review', 'Diff'],
  build: ['Build', 'Review', 'Test', 'Browser', 'Memory', 'Wrap-up'],
};

const safeReaddir = dir => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

const readJson = file => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

const readJsonLines = file => {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
};

const statOrNull = file => {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
};

const shortPath = value => String(value).replaceAll(HOME, '~');
const truncate = (value, max) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function listTickets() {
  return safeReaddir(TEAM_DIR)
    .filter(name => KEY_RE.test(name) && statOrNull(path.join(TEAM_DIR, name))?.isDirectory())
    .map(key => {
      const dir = path.join(TEAM_DIR, key);
      const ticket = readJson(path.join(dir, 'ticket.json'));
      const artifacts = safeReaddir(dir)
        .filter(name => FILE_RE.test(name))
        .map(name => {
          const stat = statOrNull(path.join(dir, name));
          return { name, size: stat?.size || 0, mtime: stat?.mtimeMs || 0 };
        })
        .sort((a, b) => a.mtime - b.mtime);
      const state = readJson(path.join(dir, 'state.json'));
      const prComments = readJson(path.join(dir, 'pr-comments.json'));
      const jiraComments = readJson(path.join(dir, 'jira-comments.json'));
      const requests = readJson(path.join(dir, 'requests.json')) || [];
      return {
        key,
        title: ticket?.fields?.summary || state?.title || '',
        state,
        decisions: { plan: readJson(path.join(dir, 'decision-plan.json')), pr: readJson(path.join(dir, 'decision-pr.json')), review: readJson(path.join(dir, 'decision-review.json')), qa: readJson(path.join(dir, 'decision-qa.json')), ship: readJson(path.join(dir, 'decision-ship.json')) },
        requests: { total: requests.length, open: requests.filter(r => r.status === 'pending' || r.status === 'working').length, failed: requests.filter(r => r.status === 'failed').length, flow: (requests.filter(r => ['build', 'replan', 'start'].includes(r.mode) && (r.status === 'pending' || r.status === 'working'))[0] || {}).mode || '' },
        jira: jiraComments ? { status: jiraComments.status, fetchedAt: jiraComments.fetchedAt, total: jiraComments.comments.length, fromOthers: jiraComments.comments.filter(c => !c.mine).length } : null,
        pr: prComments ? { number: prComments.pr, url: prComments.url, state: prComments.state, merged: prComments.merged, fetchedAt: prComments.fetchedAt, unresolved: prComments.threads.filter(t => !t.resolved).length } : null,
        artifacts,
        browser: browserSummary(key, dir, requests),
        updated: Math.max(0, ...artifacts.map(a => a.mtime)),
      };
    })
    .sort((a, b) => b.updated - a.updated);
}

function browserSummary(key, dir, requests) {
  const base = path.join(dir, 'browser');
  const summaryFile = path.join(base, 'summary.json');
  const summary = readJson(summaryFile);
  const request = requests.filter(r => r.mode === 'browser').slice(-1)[0] || null;
  const rel = file => (file && file.startsWith(base + path.sep) ? file.slice(base.length + 1) : null);
  if (!summary && !request) {
    return null;
  }
  return {
    ranAt: statOrNull(summaryFile)?.mtimeMs || 0,
    hasReport: Boolean(statOrNull(path.join(base, 'report', 'index.html'))),
    errors: summary?.errors || [],
    stats: summary?.stats || null,
    cases: (summary?.cases || []).map(c => ({ ...c, screenshot: rel(c.screenshot), trace: rel(c.trace) })),
    request: request && { id: request.id, status: request.status, result: request.result || '', at: request.createdAt || request.at || '' },
  };
}

let runDirCache = { at: 0, dirs: [] };

function findRunDirs() {
  if (Date.now() - runDirCache.at < RUN_DIR_CACHE_MS) {
    return runDirCache.dirs;
  }
  const dirs = safeReaddir(ENGINE_RUNS_DIR).filter(name => name.startsWith('jt_')).map(runId => ({ runId, dir: path.join(ENGINE_RUNS_DIR, runId) }));
  for (const project of safeReaddir(PROJECTS_DIR)) {
    for (const session of safeReaddir(path.join(PROJECTS_DIR, project))) {
      const workflowsDir = path.join(PROJECTS_DIR, project, session, 'subagents', 'workflows');
      for (const runId of safeReaddir(workflowsDir)) {
        if (runId.startsWith('wf_')) {
          dirs.push({ runId, dir: path.join(workflowsDir, runId) });
        }
      }
    }
  }
  runDirCache = { at: Date.now(), dirs };
  return dirs;
}

const transcriptCache = new Map();
const EVENTS_PER_AGENT = 25;
const ACTIVITY_PER_RUN = 60;

function describeTool(name, input) {
  const file = value => shortPath(String(value || '')).split('/').slice(-3).join('/');
  const clip = value => truncate(String(value || '').replace(/\s+/g, ' '), 90);
  if (name === 'Read') return `Reading ${file(input.file_path)}`;
  if (name === 'Edit' || name === 'MultiEdit') return `Editing ${file(input.file_path)}`;
  if (name === 'Write') return `Writing ${file(input.file_path)}`;
  if (name === 'Grep') return `Searching for "${clip(input.pattern)}"${input.path ? ` in ${file(input.path)}` : ''}`;
  if (name === 'Glob') return `Listing ${clip(input.pattern)}`;
  if (name === 'Bash') return `Running ${clip(input.description || input.command)}`;
  if (name === 'StructuredOutput') return 'Returning its result';
  if (name === 'ToolSearch') return 'Loading tools';
  if (name === 'Skill') return `Using the ${clip(input.skill)} skill`;
  if (name === 'Agent') return `Asking a helper agent: ${clip(input.description)}`;
  if (name === 'WebFetch') return `Fetching ${clip(input.url)}`;
  if (name.startsWith('mcp__figma__')) return `Figma: ${name.slice('mcp__figma__'.length).replace(/_/g, ' ')}`;
  if (name.startsWith('mcp__')) return `${name.split('__')[1]}: ${name.split('__').slice(2).join(' ').replace(/_/g, ' ')}`;
  return name;
}

const PRICING_FILE = path.join(HERE, 'pricing.json');
let pricing = { mtime: 0, value: { models: {} } };

function loadPricing() {
  const mtime = statOrNull(PRICING_FILE)?.mtimeMs || 0;
  if (mtime !== pricing.mtime) pricing = { mtime, value: mtime ? JSON.parse(fs.readFileSync(PRICING_FILE, 'utf8')) : { models: {} } };
  return pricing.value;
}

// One API response is logged once per content block with the same id and usage, so calls are counted by message id.
function usageByModel(calls) {
  const { models } = loadPricing();
  const total = {};
  for (const { model, usage } of calls.values()) {
    const input = usage.input_tokens || 0;
    const read = usage.cache_read_input_tokens || 0;
    const write = usage.cache_creation_input_tokens || 0;
    const write1h = usage.cache_creation?.ephemeral_1h_input_tokens || 0;
    const output = usage.output_tokens || 0;
    const base = models[model];
    const rate = base?.longPrompt && input + read + write > base.longPrompt.over ? base.longPrompt : base;
    const row = total[model] || (total[model] = { calls: 0, input: 0, write: 0, read: 0, output: 0, cost: base && usage.speed !== 'fast' ? 0 : null });
    row.calls += 1;
    row.input += input;
    row.write += write;
    row.read += read;
    row.output += output;
    if (row.cost !== null && usage.speed !== 'fast') row.cost += (input * rate.input + (write - write1h) * rate.write5m + write1h * rate.write1h + read * rate.read + output * rate.output) / 1e6;
    else row.cost = null;
  }
  return total;
}

function readTranscript(file) {
  const stat = statOrNull(file);
  if (!stat) {
    return null;
  }
  const cached = transcriptCache.get(file);
  loadPricing();
  if (cached && cached.mtime === stat.mtimeMs && cached.pricing === pricing.mtime) {
    return cached.value;
  }
  let firstAt = 0;
  let lastAt = 0;
  let toolCalls = 0;
  let lastTool = null;
  let lastText = '';
  const events = [];
  const calls = new Map();
  const totals = {};
  for (const entry of readJsonLines(file)) {
    if (entry.type === 'total') {
      for (const [model, use] of Object.entries(entry.models)) {
        const row = totals[model] ||= { calls: 0, input: 0, write: 0, read: 0, output: 0, cost: 0 };
        for (const name of Object.keys(row)) row[name] = row[name] === null || use[name] === null ? null : row[name] + use[name];
      }
      continue;
    }
    if (entry.message?.usage && entry.message.id && entry.message.model !== '<synthetic>') {
      calls.set(entry.message.id, { model: entry.message.model, usage: entry.message.usage });
    }
    const at = Date.parse(entry.timestamp || '') || 0;
    if (at) {
      firstAt = firstAt || at;
      lastAt = at;
    }
    const parts = Array.isArray(entry.message?.content) ? entry.message.content : [];
    for (const part of parts) {
      if (part.type === 'tool_use') {
        toolCalls += 1;
        const input = part.input || {};
        const target = input.file_path || input.path || input.pattern || input.command || input.query || input.url || input.description || '';
        lastTool = { name: part.name, target: truncate(shortPath(target).replace(/\s+/g, ' '), 110) };
        events.push({ at, kind: 'tool', tool: part.name, text: describeTool(part.name, input) });
      } else if (part.type === 'text' && entry.type === 'assistant' && part.text?.trim()) {
        lastText = truncate(part.text.trim().replace(/\s+/g, ' '), 180);
        events.push({ at, kind: 'note', text: truncate(part.text.trim().replace(/\s+/g, ' '), 160) });
      }
    }
  }
  const value = { firstAt, lastAt: lastAt || stat.mtimeMs, toolCalls, lastTool, lastText, usage: Object.keys(totals).length ? totals : usageByModel(calls), events: events.slice(-EVENTS_PER_AGENT) };
  transcriptCache.set(file, { mtime: stat.mtimeMs, pricing: pricing.mtime, value });
  return value;
}

function summarizeResult(result) {
  if (!result || typeof result !== 'object') {
    return [];
  }
  return Object.entries(result).slice(0, 8).map(([name, value]) => {
    if (Array.isArray(value)) {
      return [name, `${value.length} item${value.length === 1 ? '' : 's'}`];
    }
    if (value && typeof value === 'object') {
      return [name, '{…}'];
    }
    return [name, truncate(String(value), 160)];
  });
}

function readRun({ runId, dir }) {
  const agents = new Map();
  let titleSeen = '';
  let key = null;
  let open = false;
  for (const entry of readJsonLines(path.join(dir, 'journal.jsonl'))) {
    if (entry.type === 'launched' && entry.adapter) {
      key = entry.key || null;
      open = true;
    } else if (entry.type === 'finished' || entry.type === 'stopped') {
      open = false;
      for (const agent of agents.values()) if (agent.status === 'running') agent.status = 'failed';
    }
    if (!entry.agentId) {
      continue;
    }
    if (entry.type === 'started') {
      agents.set(entry.agentId, { id: entry.agentId, label: entry.label || '', phase: entry.phase || '', status: 'running', ...(entry.at ? { firstAt: Date.parse(entry.at), lastAt: Date.parse(entry.at) } : {}) });
    } else if (entry.type === 'result' && agents.has(entry.agentId)) {
      Object.assign(agents.get(entry.agentId), { status: 'done', result: summarizeResult(entry.result) });
      titleSeen = titleSeen || entry.result?.title || '';
    } else if (entry.type === 'failed' && agents.has(entry.agentId)) {
      agents.get(entry.agentId).status = 'failed';
    }
  }
  const list = [...agents.values()];
  if (!list.some(agent => ROLE_LABEL.test(agent.label))) {
    return null;
  }
  const now = Date.now();
  for (const agent of list) {
    Object.assign(agent, readTranscript(path.join(dir, `agent-${agent.id}.jsonl`)) || {});
    if (agent.status === 'running' && now - (agent.lastAt || 0) > RUNNING_WINDOW_MS) {
      agent.status = 'stalled';
    }
  }
  const kind = list.some(agent => agent.phase === 'Ticket') ? 'plan' : 'build';
  const activity = list
    .flatMap(agent => (agent.events || []).map(event => ({ ...event, agent: agent.label, phase: agent.phase })))
    .filter(event => event.at)
    .sort((a, b) => b.at - a.at)
    .slice(0, ACTIVITY_PER_RUN);
  list.forEach(agent => { delete agent.events; });
  const phases = PHASES[kind].map(title => ({ title, agents: list.filter(agent => agent.phase === title) }));
  const extra = list.filter(agent => !PHASES[kind].includes(agent.phase));
  if (extra.length) {
    phases.push({ title: 'Other', agents: extra });
  }
  const betweenAgents = open && list.every(a => a.status === 'done') && now - Math.max(0, ...list.map(a => a.lastAt || 0)) < RUNNING_WINDOW_MS;
  const status = betweenAgents || list.some(a => a.status === 'running') ? 'running' : list.some(a => a.status === 'stalled') ? 'stalled' : list.some(a => a.status === 'failed') ? 'finished with failures' : 'finished';
  return {
    runId,
    kind,
    status,
    titleSeen,
    key,
    startedAt: Math.min(...list.map(a => a.firstAt || Infinity)),
    updatedAt: Math.max(0, ...list.map(a => a.lastAt || 0)),
    phases,
    activity,
  };
}

function overview() {
  const tickets = listTickets();
  const byRunId = new Map();
  for (const ticket of tickets) {
    for (const field of ['planRunId', 'buildRunId']) {
      const runId = ticket.state?.[field];
      if (runId) {
        byRunId.set(runId, ticket.key);
      }
    }
  }
  const byTitle = new Map(tickets.filter(t => t.title).map(t => [t.title, t.key]));
  const runs = findRunDirs()
    .map(readRun)
    .filter(Boolean)
    .map(run => ({ ...run, key: run.key || byRunId.get(run.runId) || byTitle.get(run.titleSeen) || null }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const { source, checked } = loadPricing();
  return { now: Date.now(), tickets, runs, pricing: { source, checked } };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const sameToken = value => {
  const given = Buffer.from(String(value || ''));
  const expected = Buffer.from(TOKEN);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
};

async function readJsonRequest(req) {
  if (!ALLOWED_ORIGINS.has(req.headers.origin || '')) {
    return [403, 'origin not allowed'];
  }
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
    return [415, 'json only'];
  }
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return [400, 'bad body'];
  }
  if (!sameToken(body.token)) {
    return [403, 'bad token; reload the page'];
  }
  return [200, body];
}

async function recordFeedback(req) {
  const [status, body] = await readJsonRequest(req);
  if (status !== 200) {
    return [status, body];
  }
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const role = FEEDBACK_ROLES.has(body.role) ? body.role : 'All';
  if (!text || text.length > MAX_FEEDBACK_CHARS) {
    return [400, `write between 1 and ${MAX_FEEDBACK_CHARS} characters`];
  }
  const inbox = readJson(FEEDBACK_FILE) || [];
  const id = `fb-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  inbox.push({ id, at: new Date().toISOString(), role, text, status: 'pending' });
  fs.writeFileSync(FEEDBACK_FILE, JSON.stringify(inbox, null, 2));
  return [200, id];
}

async function startTicket(req) {
  const [status, body] = await readJsonRequest(req);
  if (status !== 200) {
    return [status, body];
  }
  const input = String(body.ticket || '').trim();
  const key = (input.match(/browse\/([A-Z][A-Z0-9]+-\d+)/) || input.toUpperCase().match(/^([A-Z][A-Z0-9]+-\d+)$/) || [])[1];
  if (!key) {
    return [400, 'enter a Jira key like ABC-123 or a Jira browse link'];
  }
  const pat = process.env.JIRA_TOKEN;
  if (!pat) {
    return [500, 'JIRA_TOKEN is not set in the dashboard server environment'];
  }
  const res = await fetch(`${JIRA_BASE}/issue/${key}?fields=summary,status`, { headers: { Authorization: `Bearer ${pat}`, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (res.status === 404) {
    return [404, `${key} was not found in Jira`];
  }
  if (!res.ok) {
    return [502, `Jira returned HTTP ${res.status} (VPN on?)`];
  }
  const issue = await res.json();
  const dir = path.join(TEAM_DIR, key);
  const statePath = path.join(dir, 'state.json');
  const state = readJson(statePath) || {};
  if (state.stage && !['queued', 'new'].includes(state.stage)) {
    return [409, `${key} already started (${state.stage}); open it from the list`];
  }
  const file = path.join(dir, 'requests.json');
  const requests = readJson(file) || [];
  if (requests.some(r => r.mode === 'start' && (r.status === 'pending' || r.status === 'working'))) {
    return [409, `${key} is already starting`];
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ ...state, key, stage: 'queued', title: issue.fields.summary, repo: state.repo || config.repo }, null, 2));
  requests.push({ id: `rq-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`, at: new Date().toISOString(), mode: 'start', text: `Start the jira-team flow for ${key}`, status: 'pending' });
  fs.writeFileSync(file, JSON.stringify(requests, null, 2));
  return [200, JSON.stringify({ key, title: issue.fields.summary, status: issue.fields.status.name })];
}

async function recordRequest(req) {
  const [status, body] = await readJsonRequest(req);
  if (status !== 200) {
    return [status, body];
  }
  const mode = String(body.mode || '');
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!REQUEST_MODES.has(mode) || text.length > MAX_REQUEST_CHARS || (!TEXT_OPTIONAL_MODES.has(mode) && !text)) {
    return [400, `pick look or fix and write between 1 and ${MAX_REQUEST_CHARS} characters`];
  }
  let key = String(body.key || '');
  let threads = [];
  let pr = null;
  if (mode === 'fix-pr') {
    pr = home.github.prs.find(item => item.number === Number(body.pr));
    threads = Array.isArray(body.threads) ? body.threads.map(String) : [];
    if (!pr) {
      return [404, 'that PR is not in your open PR list; refresh Home first'];
    }
    if (!threads.length || threads.length > MAX_THREADS || !threads.every(id => THREAD_RE.test(id) && pr.threads.some(t => t.id === id))) {
      return [400, 'pick at least one open comment on that PR'];
    }
    key = pr.jiraKey || `PR-${pr.number}`;
  }
  if (!KEY_RE.test(key)) {
    return [400, 'bad ticket key'];
  }
  const dir = path.join(TEAM_DIR, key);
  if (mode === 'fix-pr' && !statOrNull(dir)?.isDirectory()) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ key, stage: 'in-review', title: pr.title, branch: pr.branch, repoName: pr.repo, pr: { number: pr.number, url: pr.url } }, null, 2));
  }
  const assigned = home.jira.issues.find(issue => issue.key === key);
  if (mode === 'look' && !statOrNull(dir)?.isDirectory() && assigned) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ key, stage: 'queued', title: assigned.title }, null, 2));
  }
  if (!statOrNull(dir)?.isDirectory()) {
    return [404, 'unknown ticket'];
  }
  const statePath = path.join(dir, 'state.json');
  const state = readJson(statePath) || {};
  if (mode === 'fix-pr' && !state.pr) {
    fs.writeFileSync(statePath, JSON.stringify({ ...state, pr: { number: pr.number, url: pr.url }, branch: state.branch || pr.branch, repoName: pr.repo }, null, 2));
  }
  if (mode === 'browser' && !(state.repo && state.branch)) {
    return [409, `${key} has no build checkout yet (state.repo and state.branch); build it first or start from a worktree with the branch`];
  }
  if (mode === 'browser' && (readJson(path.join(dir, 'requests.json')) || []).some(r => r.mode === 'browser' && ['pending', 'working'].includes(r.status))) {
    return [409, `browser tests for ${key} are already queued or running`];
  }
  if (mode === 'fix' && !(state.repo && state.branch)) {
    return [409, 'no build branch yet; approve the plan and start the build first, or use Look into it'];
  }
  if (mode === 'build' && !['planned', 'approved'].includes(state.stage)) {
    return [409, `the build starts after the plan; ${key} is ${state.stage || 'not planned yet'}`];
  }
  if (['build', 'replan'].includes(mode)) {
    const live = overview().runs.find(r => r.key === key && r.status === 'running');
    if (live) {
      return [409, `${key} ${live.kind} is already running (${live.runId})`];
    }
  }
  if (mode === 'replan' && state.stage !== 'planned') {
    return [409, `${key} is ${state.stage || 'not planned yet'}; a new plan is only possible at the plan stage`];
  }
  if (mode === 'start' && state.stage && !['queued', 'new'].includes(state.stage)) {
    return [409, `${key} already started (${state.stage})`];
  }
  const file = path.join(dir, 'requests.json');
  const requests = readJson(file) || [];
  if (['build', 'replan', 'start'].includes(mode) && requests.some(r => ['build', 'replan', 'start'].includes(r.mode) && (r.status === 'pending' || r.status === 'working'))) {
    return [409, `${key} already has a ${requests.find(r => ['build', 'replan', 'start'].includes(r.mode) && (r.status === 'pending' || r.status === 'working')).mode} request in progress`];
  }
  if (requests.some(r => r.mode === mode && r.text === text && JSON.stringify(r.threads || []) === JSON.stringify((pr && threads) || []) && (r.status === 'pending' || r.status === 'working'))) {
    return [409, 'the same request is already open for ' + key];
  }
  const id = `rq-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  requests.push({ id, at: new Date().toISOString(), mode, text, status: 'pending', ...(pr ? { pr: pr.number, threads } : {}) });
  fs.writeFileSync(file, JSON.stringify(requests, null, 2));
  return [200, id];
}

async function retryFailedChecks(req) {
  const [status, body] = await readJsonRequest(req);
  if (status !== 200) {
    return [status, body];
  }
  const pr = home.github.prs.find(item => item.number === Number(body.pr));
  if (!pr) {
    return [404, 'that PR is not in your open PR list; refresh Home first'];
  }
  const token = (await runCommand('gh', ['auth', 'token', ...(config.githubUser ? ['--user', config.githubUser] : [])])).trim();
  const runs = JSON.parse(await runCommand('gh', ['run', 'list', '--repo', pr.repo, '--branch', pr.branch, '--limit', '50', '--json', 'databaseId,headSha,conclusion,status,workflowName'], { GH_TOKEN: token }));
  const failed = runs.filter(run => run.headSha === pr.head && RERUN_CONCLUSIONS.has(String(run.conclusion).toLowerCase()));
  if (!failed.length) {
    return [409, 'no failed workflow runs on the latest commit (approval checks clear with code-owner approval, not a rerun)'];
  }
  const rerun = [];
  for (const run of failed) {
    await runCommand('gh', ['run', 'rerun', String(run.databaseId), '--failed', '--repo', pr.repo], { GH_TOKEN: token });
    rerun.push(run.workflowName);
  }
  setTimeout(refreshGithub, 20000);
  return [200, `rerunning failed jobs in: ${rerun.join(', ')}`];
}

async function recordDecision(req) {
  if (!ALLOWED_ORIGINS.has(req.headers.origin || '')) {
    return [403, 'origin not allowed'];
  }
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
    return [415, 'json only'];
  }
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return [400, 'bad body'];
  }
  if (!sameToken(body.token)) {
    return [403, 'bad token; reload the page'];
  }
  const { key, gate, decision } = body;
  const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
  const threads = Array.isArray(body.threads) ? body.threads : [];
  if (!KEY_RE.test(key || '') || !GATES.has(gate) || !GATE_DECISIONS[gate].has(decision) || notes.length > MAX_NOTES_CHARS) {
    return [400, 'bad decision'];
  }
  if (threads.length > MAX_THREADS || !threads.every(id => THREAD_RE.test(String(id)))) {
    return [400, 'bad thread ids'];
  }
  if (decision === 'fix' && !threads.length) {
    return [400, 'pick at least one comment to fix'];
  }
  if (decision === 'change' && !notes) {
    return [400, 'write what to change'];
  }
  const dir = path.join(TEAM_DIR, key);
  const state = readJson(path.join(dir, 'state.json'));
  if (state?.awaiting !== gate) {
    return [409, `the ${gate} gate is not open for ${key}`];
  }
  const file = path.join(dir, `decision-${gate}.json`);
  if (statOrNull(file)) {
    return [409, 'a decision was already sent'];
  }
  fs.writeFileSync(file, JSON.stringify({ key, gate, decision, notes, threads, at: new Date().toISOString(), via: 'dashboard' }, null, 2));
  return [200, 'ok'];
}

function frontmatter(text) {
  const block = text.match(/^---\n([\s\S]*?)\n---/);
  const field = name => (block?.[1].match(new RegExp(`^\\s*${name}:\\s*(.*)$`, 'm'))?.[1] || '').trim();
  return { name: field('name'), description: field('description'), type: field('type') };
}

function learning() {
  const lessonsPath = path.join(TEAM_DIR, 'team-lessons.md');
  const keys = safeReaddir(TEAM_DIR).filter(name => KEY_RE.test(name));
  const feedback = [];
  const logs = [];
  for (const key of keys) {
    for (const gate of GATES) {
      const decision = readJson(path.join(TEAM_DIR, key, `decision-${gate}.json`));
      if (decision) {
        feedback.push({ key, gate, decision: decision.decision, notes: decision.notes || '', at: decision.at, via: decision.via || '' });
      }
    }
    const logPath = path.join(TEAM_DIR, key, 'lessons.md');
    const logStat = statOrNull(logPath);
    if (logStat) {
      logs.push({ key, mtime: logStat.mtimeMs, text: fs.readFileSync(logPath, 'utf8') });
    }
  }
  const memory = safeReaddir(MEMORY_DIR)
    .filter(name => MEMORY_FILE_RE.test(name) && name !== 'MEMORY.md')
    .map(file => {
      const full = path.join(MEMORY_DIR, file);
      return { file, mtime: statOrNull(full)?.mtimeMs || 0, ...frontmatter(fs.readFileSync(full, 'utf8')) };
    })
    .filter(item => item.type === 'feedback')
    .sort((a, b) => b.mtime - a.mtime);
  return {
    inbox: (readJson(FEEDBACK_FILE) || []).slice().reverse(),
    teamLessons: { text: statOrNull(lessonsPath) ? fs.readFileSync(lessonsPath, 'utf8') : '', mtime: statOrNull(lessonsPath)?.mtimeMs || 0 },
    feedback: feedback.sort((a, b) => String(b.at).localeCompare(String(a.at))),
    logs: logs.sort((a, b) => b.mtime - a.mtime),
    memory,
  };
}

const git = (repo, args) => new Promise((resolve, reject) => {
  execFile('git', ['-C', repo, ...args], { maxBuffer: 8 * 1024 * 1024, timeout: 20000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

async function codeDiff(key) {
  const state = readJson(path.join(TEAM_DIR, key, 'state.json'));
  const repo = state?.repo ? path.resolve(state.repo) : '';
  const branch = state?.branch || '';
  if (!repo || !branch) {
    return { available: false, reason: 'No branch yet. The code diff appears once the build starts.' };
  }
  if (!repo.startsWith(REPOS_ROOT) || !statOrNull(path.join(repo, '.git')) || !BRANCH_RE.test(branch)) {
    return { available: false, reason: 'The repository or branch in state.json is not allowed.' };
  }
  const current = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  const base = (await git(repo, ['merge-base', `origin/${config.baseBranch}`, branch])).trim();
  let diff;
  let untracked = [];
  if (current === branch) {
    diff = await git(repo, ['diff', '--no-color', '--no-ext-diff', base]);
    untracked = (await git(repo, ['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean);
  } else {
    diff = await git(repo, ['diff', '--no-color', '--no-ext-diff', base, branch]);
  }
  const added = untracked.map(file => {
    let lines = [];
    try {
      lines = fs.readFileSync(path.join(repo, file), 'utf8').split('\n');
    } catch {
      lines = ['(unreadable)'];
    }
    const shown = lines.slice(0, MAX_UNTRACKED_LINES);
    return [`diff --git a/${file} b/${file}`, 'new file (untracked)', '--- /dev/null', `+++ b/${file}`, `@@ -0,0 +1,${shown.length} @@`, ...shown.map(line => `+${line}`)].join('\n');
  });
  return {
    available: true,
    branch,
    current,
    base: base.slice(0, 10),
    workingTree: current === branch,
    diff: [diff, ...added].filter(Boolean).join('\n'),
  };
}

const HOME_REFRESH_MS = 5 * 60 * 1000;
const JIRA_BASE = `${config.jiraUrl}/rest/api/2`;
const KEY_IN_TEXT = /\b([A-Z][A-Z0-9]+-\d+)\b/;
const APPROVAL_CHECK = /code-owner-approval|approval/i;
const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

function checkSummary(rollup) {
  const checks = (rollup?.contexts?.nodes || []).map(c => (c.name !== undefined
    ? { name: c.name, failed: FAILED.has(c.conclusion || ''), pending: c.status !== 'COMPLETED' }
    : { name: c.context, failed: FAILED.has(c.state || ''), pending: c.state === 'PENDING' || c.state === 'EXPECTED' }));
  const ci = checks.filter(c => !APPROVAL_CHECK.test(c.name));
  const approvals = checks.filter(c => APPROVAL_CHECK.test(c.name));
  const failing = ci.filter(c => c.failed).map(c => c.name);
  return {
    ci: !checks.length ? 'NONE' : failing.length ? 'FAILURE' : ci.some(c => c.pending) ? 'PENDING' : 'SUCCESS',
    failing,
    needsApproval: approvals.some(c => c.failed || c.pending),
  };
}
const home = { github: { at: 0, prs: [], error: '' }, jira: { at: 0, issues: [], me: '', error: '' }, refreshing: false };

const runCommand = (cmd, args, env = {}) => new Promise((resolve, reject) => {
  execFile(cmd, args, { env: { ...process.env, ...env }, maxBuffer: 8 * 1024 * 1024, timeout: 30000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

const PR_QUERY = `query {
  search(query: "is:pr is:open author:@me", type: ISSUE, first: 40) {
    nodes {
      ... on PullRequest {
        number title url isDraft createdAt updatedAt headRefName headRefOid reviewDecision
        repository { nameWithOwner }
        commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 60) { nodes {
          ... on CheckRun { name status conclusion }
          ... on StatusContext { context state }
        } } } } } }
        reviewThreads(first: 100) { nodes { id isResolved path line originalLine comments(first: 1) { nodes { author { login } body url } } } }
        latestReviews(first: 10) { nodes { author { login } state } }
      }
    }
  }
}`;

async function refreshGithub() {
  try {
    const token = (await runCommand('gh', ['auth', 'token', ...(config.githubUser ? ['--user', config.githubUser] : [])])).trim();
    const out = JSON.parse(await runCommand('gh', ['api', 'graphql', '-f', `query=${PR_QUERY}`], { GH_TOKEN: token }));
    home.github = {
      at: Date.now(),
      error: '',
      prs: out.data.search.nodes.filter(pr => pr.number).map(pr => ({
        number: pr.number,
        title: pr.title,
        url: pr.url,
        repo: pr.repository.nameWithOwner,
        draft: pr.isDraft,
        createdAt: pr.createdAt,
        updatedAt: pr.updatedAt,
        branch: pr.headRefName,
        review: pr.reviewDecision || 'REVIEW_REQUIRED',
        ...checkSummary(pr.commits.nodes[0]?.commit.statusCheckRollup),
        head: pr.headRefOid,
        unresolved: pr.reviewThreads.nodes.filter(t => !t.isResolved).length,
        threads: pr.reviewThreads.nodes.filter(t => !t.isResolved).map(t => {
          const first = t.comments.nodes[0] || {};
          return { id: t.id, path: t.path, line: t.line || t.originalLine, author: first.author?.login || '?', body: (first.body || '').slice(0, 600), url: first.url || '' };
        }),
        reviews: pr.latestReviews.nodes.map(r => `${r.author?.login || '?'}: ${r.state.toLowerCase()}`),
        jiraKey: (pr.title.match(KEY_IN_TEXT) || pr.headRefName.match(KEY_IN_TEXT) || [])[1] || '',
      })),
    };
  } catch (error) {
    home.github = { ...home.github, error: String(error?.message || error).split('\n')[0] };
  }
}

async function refreshJira() {
  try {
    const pat = process.env.JIRA_TOKEN;
    if (!pat) {
      throw new Error('JIRA_TOKEN is not set in the dashboard server environment');
    }
    const headers = { Authorization: `Bearer ${pat}`, Accept: 'application/json' };
    const getJson = async url => {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
      if (!res.ok) {
        throw new Error(`Jira returned HTTP ${res.status}`);
      }
      return res.json();
    };
    const me = await getJson(`${JIRA_BASE}/myself`);
    const params = new URLSearchParams({ jql: 'assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC', maxResults: '40', fields: 'summary,status,updated,comment,issuetype' });
    const data = await getJson(`${JIRA_BASE}/search?${params}`);
    home.jira = {
      at: Date.now(),
      error: '',
      me: me.name,
      issues: data.issues.map(issue => {
        const comments = issue.fields.comment?.comments || [];
        const last = comments[comments.length - 1];
        const lastOther = [...comments].reverse().find(c => c.author.name !== me.name);
        return {
          key: issue.key,
          title: issue.fields.summary,
          type: issue.fields.issuetype?.name || '',
          status: issue.fields.status.name,
          updated: issue.fields.updated,
          comments: comments.length,
          lastComment: last ? { author: last.author.displayName, mine: last.author.name === me.name, at: last.created, body: last.body.slice(0, 280) } : null,
          lastOther: lastOther ? { author: lastOther.author.displayName, at: lastOther.created, body: lastOther.body.slice(0, 280) } : null,
          needsReply: Boolean(last && last.author.name !== me.name),
        };
      }),
    };
  } catch (error) {
    home.jira = { ...home.jira, error: String(error?.message || error).split('\n')[0] };
  }
}

async function refreshHome() {
  if (home.refreshing) {
    return;
  }
  home.refreshing = true;
  try {
    await Promise.all([refreshGithub(), refreshJira()]);
  } finally {
    home.refreshing = false;
  }
}

const CDP_URL = 'http://127.0.0.1:9222';
const LIVE_FRAME_MS = 200;
const live = { clients: new Set(), ws: null, targetId: null, lastSent: 0, frame: null, status: { up: false }, timer: null };

const liveSend = (event, data) => {
  for (const res of live.clients) {
    res.write(`event: ${event}\ndata: ${data}\n\n`);
  }
};

function liveClose() {
  if (live.ws) {
    try { live.ws.close(); } catch { /* already closed */ }
  }
  live.ws = null;
  live.targetId = null;
}

async function liveRefresh() {
  let target = null;
  try {
    const list = await (await fetch(`${CDP_URL}/json`, { signal: AbortSignal.timeout(1500) })).json();
    target = list.find(t => t.type === 'page' && /^https?:|^about:blank/.test(t.url)) || null;
  } catch {
    target = null;
  }
  const status = target ? { up: true, url: target.url, title: target.title } : { up: false };
  if (JSON.stringify(status) !== JSON.stringify(live.status)) {
    live.status = status;
    liveSend('status', JSON.stringify(status));
  }
  if (!target) {
    liveClose();
    return;
  }
  if (live.ws && live.targetId === target.id) {
    return;
  }
  liveClose();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const cdp = (method, params = {}) => ws.send(JSON.stringify({ id: ++id, method, params }));
  live.ws = ws;
  live.targetId = target.id;
  ws.onopen = () => cdp('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 1000, maxHeight: 1000 });
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method !== 'Page.screencastFrame') {
      return;
    }
    cdp('Page.screencastFrameAck', { sessionId: message.params.sessionId });
    const now = Date.now();
    if (now - live.lastSent >= LIVE_FRAME_MS) {
      live.lastSent = now;
      live.frame = message.params.data;
      liveSend('frame', live.frame);
    }
  };
  ws.onclose = () => {
    if (live.ws === ws) {
      live.ws = null;
      live.targetId = null;
    }
  };
  ws.onerror = () => {};
}

function liveStream(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  live.clients.add(res);
  res.write(`event: status\ndata: ${JSON.stringify(live.status)}\n\n`);
  if (live.frame) {
    res.write(`event: frame\ndata: ${live.frame}\n\n`);
  }
  if (!live.timer) {
    liveRefresh();
    live.timer = setInterval(liveRefresh, 2000);
  }
  req.on('close', () => {
    live.clients.delete(res);
    if (!live.clients.size) {
      clearInterval(live.timer);
      live.timer = null;
      live.frame = null;
      live.status = { up: false };
      liveClose();
    }
  });
}

function send(res, status, type, body) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

const repos = createRepos({ file: path.join(TEAM_DIR, 'repos.json'), codegraph: path.join(TEAM_DIR, 'scripts', 'codegraph.sh'), primaryPath: config.repo, orgs: config.githubOrgs, lessonsDir: path.join(TEAM_DIR, 'repo-lessons') });
const EDITOR_PORT = 4320;
const editorProxy = createEditorProxy({ port: EDITOR_PORT, hosts: new Set([...ALLOWED_ORIGINS].map(o => new URL(o).host)), origins: ALLOWED_ORIGINS });
const code = createCode({
  loadRepos: repos.load,
  editorDir: path.join(TEAM_DIR, 'editor'),
  editorPort: EDITOR_PORT,
  readOnlyFolder: config.repo,
  codeCli: '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code-tunnel',
});
const REPO_MAP = path.join(TEAM_DIR, 'ontology', 'repo-map.json');
let ontologyCache = { key: '', value: null };

const buildRepoMap = () => runCommand(process.execPath, [path.join(TEAM_DIR, 'scripts', 'repo-map.mjs'), 'build']);

async function ontology() {
  if (!statOrNull(REPO_MAP)) await buildRepoMap();
  const key = String(statOrNull(REPO_MAP)?.mtimeMs);
  if (ontologyCache.key === key) return ontologyCache.value;
  const map = readJson(REPO_MAP) || { repos: [], nodes: [], edges: [] };
  const paths = Object.fromEntries(repos.load().map(r => [r.id, r.path]));
  ontologyCache = { key, value: { builtAt: map.builtAt, repos: map.repos, paths, nodes: map.nodes, edges: map.edges } };
  return ontologyCache.value;
}

const server = http.createServer((req, res) => {
  if (isEditorPath(req.url)) return editorProxy.request(req, res);
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === '/') {
      const html = fs.readFileSync(path.join(HERE, 'index.html'), 'utf8').replace('__JT_TOKEN__', TOKEN).replace('__JIRA_URL__', () => config.jiraUrl).replace('__MAIN_REPO__', () => config.githubRepo.split('/')[1]).replaceAll('__BASE_BRANCH__', () => config.baseBranch);
      return send(res, 200, 'text/html; charset=utf-8', html);
    }
    if (url.pathname === '/api/start' && req.method === 'POST') {
      startTicket(req)
        .then(([status, message]) => send(res, status, status === 200 ? 'application/json' : 'text/plain', message))
        .catch(error => send(res, 500, 'text/plain', String(error?.message || error).split('\n')[0]));
      return undefined;
    }
    if (url.pathname === '/api/pr/retry' && req.method === 'POST') {
      retryFailedChecks(req)
        .then(([status, message]) => send(res, status, 'text/plain', message))
        .catch(error => send(res, 500, 'text/plain', String(error?.message || error).split('\n')[0]));
      return undefined;
    }
    if (url.pathname === '/api/request' && req.method === 'POST') {
      recordRequest(req)
        .then(([status, message]) => send(res, status, 'text/plain', message))
        .catch(error => send(res, 500, 'text/plain', String(error?.message || error)));
      return undefined;
    }
    if (url.pathname === '/api/feedback' && req.method === 'POST') {
      recordFeedback(req)
        .then(([status, message]) => send(res, status, 'text/plain', message))
        .catch(error => send(res, 500, 'text/plain', String(error?.message || error)));
      return undefined;
    }
    if (url.pathname === '/api/decision' && req.method === 'POST') {
      recordDecision(req)
        .then(([status, message]) => send(res, status, 'text/plain', message))
        .catch(error => send(res, 500, 'text/plain', String(error?.message || error)));
      return undefined;
    }
    if (url.pathname.startsWith('/fonts/')) {
      const name = url.pathname.slice('/fonts/'.length);
      const file = path.join(HERE, 'fonts', name);
      if (!/^[\w.-]+\.woff2$/.test(name) || !statOrNull(file)) {
        return send(res, 404, 'text/plain', 'not found');
      }
      res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'max-age=86400' });
      return res.end(fs.readFileSync(file));
    }
    if (url.pathname === '/api/live') {
      return liveStream(req, res);
    }
    if (url.pathname.startsWith('/browser/')) {
      const [, , key, ...parts] = url.pathname.split('/');
      const base = path.join(TEAM_DIR, key || '', 'browser');
      const file = path.resolve(base, decodeURIComponent(parts.join('/')));
      const type = BROWSER_TYPES[path.extname(file).slice(1).toLowerCase()];
      if (!KEY_RE.test(key || '') || !file.startsWith(base + path.sep) || !type || !statOrNull(file)?.isFile()) {
        return send(res, 404, 'text/plain', 'not found');
      }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(file));
    }
    if (url.pathname === '/favicon.ico') {
      return send(res, 204, 'text/plain', '');
    }
    if (url.pathname === '/api/overview') {
      return send(res, 200, 'application/json', JSON.stringify(overview()));
    }
    if (url.pathname === '/api/home') {
      return send(res, 200, 'application/json', JSON.stringify({ github: home.github, jira: home.jira, refreshing: home.refreshing }));
    }
    if (url.pathname === '/api/home/refresh' && req.method === 'POST') {
      readJsonRequest(req)
        .then(async ([status, body]) => {
          if (status !== 200) {
            return send(res, status, 'text/plain', body);
          }
          await refreshHome();
          return send(res, 200, 'text/plain', 'ok');
        })
        .catch(error => send(res, 500, 'text/plain', String(error?.message || error)));
      return undefined;
    }
    if (url.pathname === '/api/ontology/build' && req.method === 'POST') {
      readJsonRequest(req)
        .then(([status, body]) => (status === 200 ? buildRepoMap().then(() => [200, 'Map rebuilt from the code on this Mac.']) : [status, body]))
        .then(([status, message]) => send(res, status, 'text/plain', message))
        .catch(error => send(res, 500, 'text/plain', String(error?.message || error).split('\n')[0]));
      return undefined;
    }
    if (url.pathname === '/api/ontology') {
      ontology()
        .then(result => send(res, 200, 'application/json', JSON.stringify(result)))
        .catch(error => send(res, 500, 'text/plain', String(error?.message || error)));
      return undefined;
    }
    if (url.pathname === '/api/repos') {
      const reply = req.method === 'POST'
        ? readJsonRequest(req).then(([status, body]) => (status === 200 ? repos.act(body) : [status, body]))
        : repos.list().then(list => [200, JSON.stringify(list)]);
      reply
        .then(([status, message]) => send(res, status, req.method === 'POST' || status !== 200 ? 'text/plain' : 'application/json', message))
        .catch(error => send(res, 500, 'text/plain', String(error?.message || error)));
      return undefined;
    }
    if (url.pathname.startsWith('/api/code/')) {
      const action = url.pathname.slice('/api/code/'.length);
      const param = name => url.searchParams.get(name) || '';
      const reads = {
        search: () => code.search({ query: param('q'), mode: param('mode'), ids: url.searchParams.getAll('repo') }),
        file: () => code.file(param('repo'), param('path')),
        connections: async () => code.connections(param('repo'), param('id')),
        folders: () => code.folders(param('repo')),
      };
      const reply = req.method === 'POST' && action === 'open'
        ? readJsonRequest(req).then(([status, body]) => (status === 200 ? code.openEditor(body, req.headers.host) : [status, body]))
        : Object.hasOwn(reads, action) ? reads[action]().then(result => [200, JSON.stringify(result)]) : Promise.resolve([404, 'not found']);
      reply
        .then(([status, message]) => send(res, status, status === 200 ? 'application/json' : 'text/plain', message))
        .catch(error => send(res, error?.status || 500, 'text/plain', String(error?.message || error)));
      return undefined;
    }
    if (url.pathname === '/api/learning') {
      return send(res, 200, 'application/json', JSON.stringify(learning()));
    }
    if (url.pathname === '/api/memory') {
      const name = url.searchParams.get('name') || '';
      if (!MEMORY_FILE_RE.test(name)) {
        return send(res, 400, 'text/plain', 'bad file name');
      }
      const file = path.join(MEMORY_DIR, name);
      return statOrNull(file) ? send(res, 200, 'text/plain; charset=utf-8', fs.readFileSync(file)) : send(res, 404, 'text/plain', 'not found');
    }
    if (url.pathname === '/api/diff') {
      const key = url.searchParams.get('key') || '';
      if (!KEY_RE.test(key)) {
        return send(res, 400, 'text/plain', 'bad key');
      }
      codeDiff(key)
        .then(result => send(res, 200, 'application/json', JSON.stringify(result)))
        .catch(error => send(res, 200, 'application/json', JSON.stringify({ available: false, reason: String(error?.message || error).split('\n')[0] })));
      return undefined;
    }
    if (url.pathname === '/api/file') {
      const key = url.searchParams.get('key') || '';
      const name = url.searchParams.get('name') || '';
      if (!KEY_RE.test(key) || !FILE_RE.test(name)) {
        return send(res, 400, 'text/plain', 'bad key or file name');
      }
      const file = path.join(TEAM_DIR, key, name);
      return statOrNull(file) ? send(res, 200, 'text/plain; charset=utf-8', fs.readFileSync(file)) : send(res, 404, 'text/plain', 'not found');
    }
    return send(res, 404, 'text/plain', 'not found');
  } catch (error) {
    return send(res, 500, 'text/plain', String(error?.message || error));
  }
});

server.on('upgrade', editorProxy.upgrade);
server.listen(PORT, '127.0.0.1', () => {
  console.log(`jira-team dashboard: http://localhost:${PORT}`);
  refreshHome();
  setInterval(refreshHome, HOME_REFRESH_MS);
});
