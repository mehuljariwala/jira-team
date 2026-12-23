import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const AsyncFunction = (async () => {}).constructor;
const TRIES = 2;

export const newRunId = (prefix = 'jt') => `${prefix}_${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;

function readJournal(dir) {
  return fs.readFileSync(path.join(dir, 'journal.jsonl'), 'utf8').split('\n').flatMap(line => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

function commitOf(repo) {
  return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
}

// Runs a workflow script (agent, parallel, phase, log, args) with any adapter.
// The run folder has the same layout as a Claude Code workflow run, which is what the dashboard reads.
export async function runWorkflow({ scriptFile, args, runDir, adapter, resumeDir, signal, print = () => {} }) {
  const source = fs.readFileSync(scriptFile, 'utf8').replace(/^export const meta\b/m, 'const meta');
  const workflow = new AsyncFunction('agent', 'parallel', 'phase', 'log', 'args', source);
  const saved = resumeDir ? readJournal(resumeDir) : [];
  const savedResults = new Map(saved.filter(e => e.type === 'result').map(e => [e.agentId, e.result]));
  const savedCalls = saved.filter(e => e.type === 'started');
  const guarded = args?.branch && args?.repo ? commitOf(args.repo) : null;

  fs.mkdirSync(runDir, { recursive: true });
  const journal = entry => fs.appendFileSync(path.join(runDir, 'journal.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  journal({ type: 'launched', key: args?.key, workflow: path.basename(scriptFile), adapter: adapter.name, args });

  let calls = 0;
  // A finished live agent may have changed files that later prompts only name, so saved results after it are stale.
  let reuse = Boolean(resumeDir);
  let broken = null;

  async function agent(prompt, opts = {}) {
    if (broken) throw broken;
    signal?.throwIfAborted();
    const index = calls;
    calls += 1;
    const key = createHash('sha256').update(JSON.stringify([prompt, opts])).digest('hex');
    const agentId = `${String(index + 1).padStart(2, '0')}-${key.slice(0, 10)}`;
    const label = opts.label || opts.agentType || `agent ${index + 1}`;
    const before = savedCalls[index];
    if (!resumeDir || before?.key !== key) reuse = false;
    const started = { type: 'started', key, agentId, label, phase: opts.phase || '' };
    if (reuse && savedResults.has(before.agentId)) {
      const result = savedResults.get(before.agentId);
      journal({ ...started, reused: true });
      journal({ type: 'result', key, agentId, result });
      print(`${label}: reused`);
      return result;
    }
    journal(started);
    print(`${label}: started`);
    const file = path.join(runDir, `agent-${agentId}.jsonl`);
    const onEntry = entry => fs.appendFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
    let failure;
    for (let attempt = 1; attempt <= TRIES; attempt += 1) {
      try {
        const result = await adapter.run({ prompt, role: opts.agentType, model: opts.model, effort: opts.effort, schema: opts.schema, cwd: args?.repo || process.cwd(), signal, onEntry });
        reuse = false;
        if (guarded && commitOf(args.repo) !== guarded) {
          broken = new Error(`${label} changed the branch or its commits; only the ship step may do that`);
          throw broken;
        }
        journal({ type: 'result', key, agentId, result });
        print(`${label}: done`);
        return result;
      } catch (error) {
        failure = error;
        if (broken || signal?.aborted) break;
        print(`${label}: attempt ${attempt} failed: ${error.message}`);
      }
    }
    reuse = false;
    journal({ type: 'failed', key, agentId, error: failure.message });
    if (broken || signal?.aborted) throw failure;
    return null;
  }

  const parallel = async tasks => {
    const results = await Promise.all(tasks.map(async task => {
      try {
        return await task();
      } catch {
        return null;
      }
    }));
    if (broken) throw broken;
    signal?.throwIfAborted();
    return results;
  };
  const log = text => { journal({ type: 'log', text: String(text) }); print(String(text)); };
  const phase = title => { journal({ type: 'phase', title }); print(`== ${title}`); };

  try {
    const result = await workflow(agent, parallel, phase, log, args);
    journal({ type: 'finished', result });
    fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    journal({ type: 'stopped', error: error.message });
    throw error;
  }
}
