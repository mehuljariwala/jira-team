import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCode, importMatches } from './code.mjs';

const codegraph = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'codegraph.sh');
const skip = spawnSync('bash', [codegraph, '--version']).status !== 0 && 'CodeGraph is not installed';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jt-code-')));
const repo = path.join(root, 'web');
const write = (name, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
  fs.writeFileSync(path.join(repo, name), text);
};
write('src/utils/basket.js', 'export function total(items) {\n    return items.length;\n}\n');
write('src/other/basket.js', 'export function setBusy() {\n    return 1;\n}\n');
write('src/page.js', "import { total } from 'utils/basket';\n\nexport function page(items, setBusy) {\n    setBusy(true);\n    return total(items);\n}\n");
write('src/app.js', "import { page } from './page';\n\nexport function app() {\n    return page([], () => {});\n}\n");
write('__tests__/page.spec.js', "import { page } from '../src/page';\n\nfunction check() {\n    return page([]);\n}\ncheck();\n");
write('src/a/actions.js', 'function save() {\n    return 1;\n}\nexport default { save };\n');
write('src/b/actions.js', 'function save() {\n    return 2;\n}\nexport default { save };\n');
write('src/useA.js', "import actions from 'a/actions';\n\nexport function useA() {\n    return actions.save();\n}\n");
write('src/useB.js', "import actions from 'b/actions';\n\nexport function useB() {\n    return actions.save();\n}\n");
write('.env.local', 'SECRET=1\n');
write('.gitignore', '.env.local\n.codegraph/\n');
const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
git('init', '-q', '-b', 'dev');
git('add', '.');
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init', '--no-verify');
fs.symlinkSync('/etc/hosts', path.join(repo, 'src/link.js'));
git('add', 'src/link.js');
if (!skip) execFileSync('bash', [codegraph, 'init', repo], { stdio: 'ignore' });
const code = createCode({ loadRepos: () => [{ id: 'web', path: repo }], editorDir: root, editorPort: 1, readOnlyFolder: repo, codeCli: 'false' });

test('text search finds lines and puts tests last', async () => {
  const [web] = await code.search({ query: 'PAGE(', mode: 'text', ids: [] });
  assert.deepEqual(web.files.map(f => [f.path, f.lines[0].line]), [['src/app.js', 4], ['src/page.js', 3], ['__tests__/page.spec.js', 4]]);
  assert.equal((await code.search({ query: '--open-files-in-pager=x', mode: 'text', ids: [] }))[0].total, 0);
  await assert.rejects(code.search({ query: 'a', mode: 'text', ids: [] }), { status: 400 });
});

test('connections separate sure links from name-only guesses', { skip }, async () => {
  const symbol = async name => (await code.search({ query: name, mode: 'symbol', ids: [] }))[0].symbols[0];
  const page = await code.connections('web', (await symbol('page')).id);
  assert.deepEqual(page.callees.map(n => [n.name, n.sure]), [['total', true], ['setBusy', false]]);
  const total = await code.connections('web', (await symbol('total')).id);
  assert.deepEqual(total.callers.map(n => n.name), ['page']);
  assert.deepEqual(total.impact.files, ['src/page.js', 'src/app.js']);
  assert.deepEqual(total.impact.tests, ['__tests__/page.spec.js']);
  await assert.rejects(code.connections('web', 'nope'), { status: 404 });
});

test('two functions with the same name keep their own callers', { skip }, async () => {
  const [{ symbols }] = await code.search({ query: 'save', mode: 'symbol', ids: [] });
  const callers = async file => (await code.connections('web', symbols.find(n => n.path === file && n.kind === 'function').id)).callers.filter(n => n.sure).map(n => n.name);
  assert.deepEqual(await callers('src/a/actions.js'), ['useA']);
  assert.deepEqual(await callers('src/b/actions.js'), ['useB']);
  const useB = await code.connections('web', (await code.search({ query: 'useB', mode: 'symbol', ids: [] }))[0].symbols[0].id);
  assert.ok(useB.node);
});

test('only tracked files inside the repository can be read', async () => {
  assert.match((await code.file('web', 'src/page.js')).text, /setBusy/);
  for (const bad of ['.env.local', '../../../etc/hosts', '/etc/hosts', 'src/link.js', 'src', '', ':(glob)**']) await assert.rejects(code.file('web', bad), { status: 404 }, bad);
  await assert.rejects(code.file('nope', 'src/page.js'), { status: 404 });
});

test('the editor opens only listed folders', async () => {
  assert.deepEqual(await code.folders('web'), [{ folder: repo, branch: 'dev', readOnly: true }]);
  assert.equal((await code.openEditor({ repo: 'web', folder: '/etc' }))[0], 400);
});

test('import names match the file they point to', () => {
  assert.ok(importMatches('ai/hooks/useX', 'projects/ui/src/a.js', 'projects/ui/src/ai/hooks/useX.js'));
  assert.ok(importMatches('components/Box/Box', 'p/src/a.js', 'p/src/components/Box/Box.f.jsx'));
  assert.ok(importMatches('../b', 'src/x/a.js', 'src/b/index.ts'));
  assert.ok(importMatches('src.agent.tools', 'src/a.py', 'src/agent/tools.py'));
  assert.ok(!importMatches('utils/User', 'p/a.js', 'p/services/TestTarget.js'));
  assert.ok(!importMatches('react', 'p/a.js', 'p/utils/preact.js'));
});

test('the editor opens a file at its line, inside the dashboard address', async () => {
  const running = net.createServer(socket => socket.destroy());
  await new Promise(resolve => { running.listen(0, '127.0.0.1', resolve); });
  const editorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-editor-'));
  fs.writeFileSync(path.join(editorDir, 'token'), 'secret');
  const editor = createCode({ loadRepos: () => [{ id: 'web', path: repo }], editorDir, editorPort: running.address().port, readOnlyFolder: repo, codeCli: 'false' });
  const open = async body => JSON.parse((await editor.openEditor({ repo: 'web', ...body }, 'localhost:4317'))[1]);
  const inside = await open({ folder: repo, path: 'src/page.js', line: 3 });
  const outside = await open({ folder: repo, path: '../../etc/hosts', line: 1 });
  const first = await open({});
  running.close();
  const query = new URL(inside.url, 'http://localhost:4317').searchParams;
  assert.match(inside.url, /^\/editor\/\?/);
  assert.equal(query.get('tkn'), 'secret');
  assert.equal(query.get('folder'), repo);
  assert.match(query.get('payload'), /vscode-remote:\/\/localhost:4317\/.*src\/page\.js:3:1/);
  assert.deepEqual([inside.missing, outside.missing, outside.url.includes('payload')], [false, true, false]);
  assert.equal(first.folder, repo);
});
