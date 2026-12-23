#!/usr/bin/env node
// Usage: run.mjs plan|build --args JSON|@FILE [--resume RUN_ID]
//        run.mjs role jt-NAME --repo FOLDER --prompt TEXT|@FILE [--branch NAME]
// Prints progress on stderr and { runId, result } on stdout. With --branch, an agent that commits stops the run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createClaudeAdapter } from './adapters/claude.mjs';
import { newRunId, runWorkflow } from './engine.mjs';

const ENGINE_DIR = path.dirname(fileURLToPath(import.meta.url));
const TEAM_DIR = path.join(ENGINE_DIR, '..');
const AGENTS_DIR = path.join(os.homedir(), '.claude', 'agents');
const text = { type: 'string' };
const { values, positionals } = parseArgs({ allowPositionals: true, options: { args: text, resume: text, repo: text, prompt: text, branch: text } });
const [kind, role] = positionals;
const content = value => (value.startsWith('@') ? fs.readFileSync(value.slice(1), 'utf8') : value);
const isRole = kind === 'role';
const valid = isRole
  ? /^jt-[a-z0-9-]+$/.test(role || '') && fs.existsSync(path.join(AGENTS_DIR, `${role}.md`)) && values.repo && values.prompt
  : ['plan', 'build'].includes(kind) && values.args && (!values.resume || /^jt_[a-z0-9-]+$/.test(values.resume));
if (!valid) {
  console.error('Usage: run.mjs plan|build --args JSON|@FILE [--resume RUN_ID]\n       run.mjs role jt-NAME --repo FOLDER --prompt TEXT|@FILE [--branch NAME]');
  process.exit(2);
}
const args = isRole ? { role, repo: path.resolve(values.repo), prompt: content(values.prompt), branch: values.branch } : JSON.parse(content(values.args));
// Single roles are left out of the dashboard's workflow list, like agents started from the chat.
const runId = isRole ? newRunId('role') : newRunId();
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop.abort(new Error('stopped')));

console.error(`run ${runId}`);
try {
  const result = await runWorkflow({
    scriptFile: isRole ? path.join(ENGINE_DIR, 'role.js') : path.join(TEAM_DIR, `jira-team-${kind}.js`),
    args,
    runDir: path.join(TEAM_DIR, 'runs', runId),
    adapter: createClaudeAdapter(),
    resumeDir: values.resume && path.join(TEAM_DIR, 'runs', values.resume),
    signal: stop.signal,
    print: line => console.error(`${new Date().toTimeString().slice(0, 8)} ${line}`),
  });
  if (isRole && result === null) throw new Error(`${role} did not finish`);
  console.log(JSON.stringify({ runId, result }, null, 2));
} catch (error) {
  console.error(`${runId} stopped: ${error.message}`);
  process.exitCode = 1;
}
