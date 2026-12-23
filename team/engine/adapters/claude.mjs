import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const MAX_AGENT_MS = 2 * 60 * 60 * 1000;
// Variables that tie a process to the Claude Code session that started it. Provider settings must stay.
const SESSION_ENV = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_AGENT_SDK_VERSION|CLAUDE_CODE_(CHILD_|SESSION_|MESSAGING_|ENTRYPOINT|EXECPATH|HOST_|ENABLE_SDK_|SDK_|QUESTION_|STARTER_|STARTUP_|EMIT_))/;
const TEAM_DIR = path.join(os.homedir(), '.claude', 'jira-team');
const USES_MCP = new Set(['jt-figma-ux', 'jt-user-tester']);
const KEEP_PLUGIN = /^ponytail@/;

// Plugins and MCP servers add over 20,000 tokens to every agent, and a plugin's dependency gets written into the
// repository's tracked settings file, which would dirty the ticket branch.
export function pluginSettings(files) {
  const plugins = files.flatMap(file => {
    try {
      return Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).enabledPlugins || {});
    } catch {
      return [];
    }
  });
  return { enabledPlugins: Object.fromEntries(plugins.map(name => [name, KEEP_PLUGIN.test(name)])) };
}

export const childEnv = env => Object.fromEntries(Object.entries(env).filter(([name]) => !SESSION_ENV.test(name)));

export function claudeArgs({ role, model, effort, schema, cwd }) {
  return [
    '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto', '--permission-prompts', 'none', '--add-dir', TEAM_DIR,
    '--settings', JSON.stringify(pluginSettings([path.join(os.homedir(), '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.json')])),
    ...(USES_MCP.has(role) ? [] : ['--strict-mcp-config']),
    ...(role ? ['--agent', role] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
    ...(schema ? ['--json-schema', JSON.stringify(schema)] : []),
  ];
}

// Token counts on single messages are placeholders while streaming; only the final event has the real ones.
const totals = (usage = {}, calls) => Object.fromEntries(Object.entries(usage).map(([model, u]) => [model, {
  calls: calls[model]?.size || 0, input: u.inputTokens, write: u.cacheCreationInputTokens, read: u.cacheReadInputTokens, output: u.outputTokens, cost: u.costUSD ?? null,
}]));

export const createClaudeAdapter = ({ command = 'claude' } = {}) => ({
  name: 'claude',
  run({ prompt, schema, cwd, signal, onEntry, ...options }) {
    return new Promise((resolve, reject) => {
      const child = spawn(command, claudeArgs({ ...options, schema, cwd }), { cwd, env: childEnv(process.env), signal, timeout: MAX_AGENT_MS });
      let final = null;
      const calls = {};
      let errors = '';
      const lines = readline.createInterface({ input: child.stdout });
      lines.on('line', line => {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event.type === 'assistant' || event.type === 'user') onEntry({ type: event.type, message: event.message });
        if (event.message?.id) (calls[event.message.model] ||= new Set()).add(event.message.id);
        if (event.type === 'result') {
          final = event;
          onEntry({ type: 'total', models: totals(event.modelUsage, calls), denied: event.permission_denials });
        }
      });
      child.stderr.on('data', data => { errors = (errors + data).slice(-2000); });
      child.on('error', reject);
      child.stdin.on('error', () => {});
      child.on('close', code => {
        if (!final || final.is_error) reject(new Error(final?.result || final?.subtype || errors.trim() || `claude stopped with code ${code}`));
        else if (schema && !final.structured_output) reject(new Error('the agent finished without the structured answer'));
        else resolve(schema ? final.structured_output : final.result);
      });
      child.stdin.end(prompt);
    });
  },
});
