import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { childEnv, claudeArgs, pluginSettings } from './adapters/claude.mjs';
import { runWorkflow } from './engine.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-engine-'));
const script = path.join(root, 'flow.js');
fs.writeFileSync(script, `export const meta = { name: 'flow' }
phase('One')
const first = await agent('first ' + args.word, { label: 'first', phase: 'One' })
const [a, b, c] = await parallel([() => agent('a', { label: 'a' }), () => agent('b', { label: 'b' }), () => { throw new Error('x') }])
const last = await agent('last', { label: 'last' })
log('end')
return { first, a, b, c, last }
`);
let count = 0;
const fake = (fail = () => false) => {
  const seen = [];
  return { name: 'fake', seen, run: async ({ prompt, onEntry }) => { seen.push(prompt); onEntry({ type: 'assistant', message: { content: [] } }); if (fail(prompt)) throw new Error('down'); return { prompt }; } };
};
const run = (adapter, extra = {}) => { count += 1; const runDir = path.join(root, `r${count}`); return { runDir, done: runWorkflow({ scriptFile: script, args: { word: 'x' }, runDir, adapter, ...extra }) }; };

test('a script runs with parallel agents, and a thrown task becomes null', async () => {
  const { runDir, done } = run(fake());
  assert.deepEqual(await done, { first: { prompt: 'first x' }, a: { prompt: 'a' }, b: { prompt: 'b' }, c: null, last: { prompt: 'last' } });
  const journal = fs.readFileSync(path.join(runDir, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(journal.filter(e => e.type === 'started').map(e => e.label), ['first', 'a', 'b', 'last']);
  assert.equal(fs.readdirSync(runDir).filter(f => f.startsWith('agent-')).length, 4);
});

test('a failing agent is tried twice and then gives null', async () => {
  const adapter = fake(p => p === 'b');
  assert.equal((await run(adapter).done).b, null);
  assert.equal(adapter.seen.filter(p => p === 'b').length, 2);
});

test('resume reuses finished agents and repeats the failed one and everything after it', async () => {
  const before = run(fake(p => p === 'b'));
  await before.done;
  const again = fake();
  const result = await run(again, { resumeDir: before.runDir }).done;
  assert.deepEqual(again.seen, ['b', 'last']);
  assert.deepEqual(result.b, { prompt: 'b' });
  const changed = fake();
  await run(changed, { resumeDir: before.runDir, args: { word: 'y' } }).done;
  assert.deepEqual(changed.seen, ['first y', 'a', 'b', 'last']);
});

test('a build stops when an agent commits', async () => {
  const repo = path.join(root, 'repo');
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'KEY');
  git('commit', '-qm', 'one', '--allow-empty', '--no-verify');
  const adapter = { name: 'fake', run: async () => { git('commit', '-qm', 'two', '--allow-empty', '--no-verify'); return {}; } };
  await assert.rejects(run(adapter, { args: { word: 'x', repo, branch: 'KEY' } }).done, /only the ship step/);
});

test('stopping a run ends it instead of carrying on without answers', async () => {
  const stop = new AbortController();
  const adapter = { name: 'fake', run: async ({ prompt }) => { if (prompt === 'a') { stop.abort(new Error('stopped')); throw new Error('killed'); } return {}; } };
  await assert.rejects(run(adapter, { signal: stop.signal }).done, /stopped/);
});

test('agents keep provider settings but not the parent session', () => {
  assert.deepEqual(childEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_CODE_MESSAGING_TOKEN: 'x', CLAUDE_CODE_USE_VERTEX: '1', PATH: '/bin' }), { CLAUDE_CODE_USE_VERTEX: '1', PATH: '/bin' });
});

test('the workflow scripts use only what both Claude Code Workflow and this engine offer', () => {
  const team = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const inRepo = path.join(team, '..', 'agents');
  const agents = fs.existsSync(path.join(inRepo, 'jt-tester.md')) ? inRepo : path.join(os.homedir(), '.claude', 'agents');
  for (const name of ['jira-team-plan.js', 'jira-team-build.js']) {
    const source = fs.readFileSync(path.join(team, name), 'utf8');
    assert.doesNotMatch(source, /\b(pipeline|workflow)\(|\bbudget\.|\brequire\(|^import |\bprocess\./m, name);
    const roles = [...source.matchAll(/agentType: '(jt-[\w-]+)'/g)].map(m => m[1]);
    assert.ok(roles.length && roles.every(role => fs.existsSync(path.join(agents, `${role}.md`))), name);
  }
});

test('agents start without plugins, and with MCP servers only when the role needs them', () => {
  const file = path.join(root, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ enabledPlugins: { 'a@x': true, 'ponytail@ponytail': true } }));
  assert.deepEqual(pluginSettings([file, path.join(root, 'none.json')]), { enabledPlugins: { 'a@x': false, 'ponytail@ponytail': true } });
  assert.ok(claudeArgs({ role: 'jt-implementer', cwd: root }).includes('--strict-mcp-config'));
  assert.ok(!claudeArgs({ role: 'jt-figma-ux', cwd: root }).includes('--strict-mcp-config'));
});

test('background commands: output, exit code, stop, and no second start under the same name', () => {
  const sh = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bg.sh');
  const bg = (...a) => spawnSync('bash', [sh, ...a], { encoding: 'utf8', env: { ...process.env, JT_BG_DIR: path.join(root, 'bg') } });
  bg('start', 'one', 'sh', '-c', 'echo hello world; exit 3');
  assert.match(bg('wait', 'one', '10').stdout, /hello world\n\[ended with code 3\]/);
  bg('start', 'two', 'sleep', '30');
  assert.match(bg('wait', 'two', '1').stdout, /still running/);
  assert.equal(bg('start', 'two', 'true').status, 1);
  bg('stop', 'two');
  assert.match(bg('wait', 'two', '10').stdout, /ended with code 143/);
  assert.equal(bg('start', '../x', 'true').status, 2);
});

test('a single role needs a known role, a folder and a prompt', () => {
  const run2 = (...a) => spawnSync('node', [path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.mjs'), ...a], { encoding: 'utf8' }).status;
  assert.equal(run2('role', 'jt-nobody', '--repo', root, '--prompt', 'x'), 2);
  assert.equal(run2('role', '../jt-tester', '--repo', root, '--prompt', 'x'), 2);
  assert.equal(run2('role', 'jt-tester', '--repo', root), 2);
});
