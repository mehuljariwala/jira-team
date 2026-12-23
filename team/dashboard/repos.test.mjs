import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRepos } from './repos.mjs';

const codegraph = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'codegraph.sh');
const skip = spawnSync('bash', [codegraph, '--version']).status !== 0 && 'CodeGraph is not installed';
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jt-repos-')));

function makeRepo(name, remote) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args]);
  git('init', '-q', '-b', 'develop');
  git('remote', 'add', 'origin', remote);
  fs.writeFileSync(path.join(dir, 'Cart.swift'), 'class Cart {\n  func total() -> Int { return 1 }\n}\n');
  fs.writeFileSync(path.join(dir, 'basket.py'), 'def total():\n    return 1\n');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init', '--no-verify');
  return dir;
}

test('repos: add, coverage, index, context and remove', { skip }, async () => {
  const main = makeRepo('main', 'https://github.com/acme/main.git');
  const ios = makeRepo('ios', 'https://user:sekret@github.com/acme/ios-app.git');
  const other = makeRepo('other', 'https://github.com/someone-else/app.git');
  const file = path.join(tmp, 'repos.json');
  const repos = createRepos({ file, codegraph, primaryPath: main, lessonsDir: tmp, orgs: ['acme'] });
  const status = async body => (await repos.act(body))[0];

  assert.equal(await status({ action: 'add', path: main }), 200);
  assert.equal(await status({ action: 'add', path: ios }), 200);
  assert.equal(await status({ action: 'add', path: ios }), 409);
  assert.equal(await status({ action: 'add', path: other }), 400);
  assert.equal(await status({ action: 'add', path: tmp }), 400);
  assert.equal(await status({ action: 'add', path: '--help' }), 400);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('sekret'));

  let [, app] = await repos.list();
  assert.deepEqual([app.use, app.base, app.files, app.indexed, app.index], [false, 'develop', 2, 0, null]);

  assert.equal(await status({ action: 'index', id: 'ios-app' }), 200);
  assert.equal(await status({ action: 'index', id: 'ios-app' }), 409);
  for (let i = 0; i < 100 && (await repos.list())[1].job; i += 1) await new Promise(r => setTimeout(r, 200));
  [, app] = await repos.list();
  assert.equal(app.job, null);
  assert.deepEqual([app.files, app.indexed], [2, 2]);
  assert.ok(app.index.symbols > 0);
  assert.equal(app.index.changed, 0);
  assert.equal(execFileSync('git', ['-C', ios, 'status', '--short']).toString(), '');

  assert.equal(await status({ action: 'use', id: 'ios-app', use: true }), 200);
  assert.equal(await status({ action: 'note', id: 'ios-app', note: ' chat lives in Features/Chat ' }), 200);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))[1];
  assert.deepEqual([saved.use, saved.note], [true, 'chat lives in Features/Chat']);
  assert.equal((await repos.list())[1].lessons, null);
  fs.writeFileSync(path.join(tmp, 'ios-app.md'), '# lessons');
  assert.equal((await repos.list())[1].lessons.text, '# lessons');
  assert.equal(await status({ action: 'use', id: 'main', use: false }), 400);
  assert.equal(await status({ action: 'remove', id: 'main' }), 400);
  assert.equal(await status({ action: 'remove', id: 'ios-app' }), 200);
  assert.ok(fs.existsSync(path.join(ios, 'Cart.swift')));
});

test('repos: a file edited after indexing shows as changed, and Update index clears it', { skip }, async () => {
  const dir = makeRepo('stale', 'https://github.com/acme/stale.git');
  const file = path.join(tmp, 'stale.json');
  const fresh = () => createRepos({ file, codegraph, primaryPath: '', lessonsDir: tmp, orgs: ['acme'] });
  const update = async () => {
    const repos = fresh();
    await repos.act({ action: 'index', id: 'stale' });
    for (let i = 0; i < 100 && (await repos.list())[0].job; i += 1) await new Promise(r => setTimeout(r, 200));
    return (await repos.list())[0];
  };
  await fresh().act({ action: 'add', path: dir });
  await update();
  await new Promise(r => setTimeout(r, 1100));
  fs.appendFileSync(path.join(dir, 'basket.py'), '\ndef add():\n    return total()\n');
  assert.equal((await fresh().list())[0].index.changed, 1);
  const after = await update();
  assert.equal(after.job, null);
  assert.equal(after.index.changed, 0);
});
