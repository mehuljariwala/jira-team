import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EDITOR_PATH } from './editor-proxy.mjs';

const MIN_QUERY = 2;
const MAX_QUERY = 200;
const FILES_PER_REPO = 40;
const LINES_PER_FILE = 5;
const SYMBOLS_PER_REPO = 25;
const MAX_LINKS = 400;
const MAX_NAME_LINKS = 5000;
const MAX_IMPACT = 300;
const IMPACT_DEPTH = 3;
const MAX_FILE_BYTES = 1024 * 1024;
const GREP_BYTES = 8 * 1024 * 1024;
const TEST_RE = /(^|\/)(__tests__|__mocks__|tests?|specs?|androidTest|\w*Tests)\/|\.(spec|test|stories)\.|(Test|Tests|Spec)\.(swift|kt|java)$|(^|\/)test_[^/]+\.py$/;
const CODE_RE = /\.(jsx?|tsx?|mjs|cjs|swift|mm?|h|kts?|java|py)$/;
// Every Swift extension is its own class row, so types count once per qualified name.
const DISTINCT_SYMBOLS = "count(DISTINCT CASE WHEN o.kind IN ('class', 'struct', 'interface', 'protocol', 'enum') THEN o.qualified_name ELSE o.id END)";
const COMMENT_OR_IMPORT_RE = /^\s*(import\b|export .* from\b|from\b|package\b|\/\/|\*|#)|\brequire\(/;
const LINK_KINDS = "('calls', 'references', 'instantiates', 'extends', 'implements')";
// These languages can use a symbol from the same module without importing its file.
const NO_FILE_IMPORTS = new Set(['swift', 'kotlin', 'java', 'objc', 'objective-c']);
const NODE = 'n.id, n.kind, n.name, n.qualified_name AS qualified, n.file_path AS path, n.language, n.start_line AS line, n.end_line AS endLine';

export const isTest = file => TEST_RE.test(file);
const fileRank = file => (isTest(file) ? 2 : 0) + (CODE_RE.test(file) ? 0 : 1);
const stem = file => file.replace(/\.(es6|f|c|r|headScript)?\.?[^./]+$/, '').replace(/\/index$/, '');

export function importMatches(moduleName, fromFile, targetFile) {
  const target = stem(targetFile);
  if (moduleName.startsWith('.') && moduleName.includes('/')) {
    return stem(path.posix.join(path.posix.dirname(fromFile), moduleName) + '.x') === target || path.posix.join(path.posix.dirname(fromFile), moduleName) === target;
  }
  const name = (/\.(py|java|kts?)$/.test(fromFile) ? moduleName.replaceAll('.', '/') : moduleName).replace(/\.(es6|f)?\.?(jsx?|tsx?|mjs)$/, '').replace(/^#/, '');
  return Boolean(name) && (target === name || target.endsWith(`/${name}`));
}

export function createCode({ loadRepos, editorDir, editorPort, readOnlyFolder, codeCli }) {
  const git = (repo, args, options = {}) => new Promise((resolve, reject) => {
    execFile('git', ['-C', repo, ...args], { maxBuffer: GREP_BYTES, timeout: 15000, ...options }, (error, stdout) => {
      if (error && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && error.code !== 1) reject(new Error(error.message.split('\n')[0]));
      else resolve(stdout);
    });
  });
  const repoOf = id => {
    const repo = loadRepos().find(r => r.id === id);
    if (!repo) throw Object.assign(new Error('This repository is not in the list.'), { status: 404 });
    return repo;
  };
  const withIndex = (repo, read) => {
    const file = path.join(repo.path, '.codegraph', 'codegraph.db');
    if (!fs.existsSync(file)) return null;
    const db = new DatabaseSync(file, { readOnly: true, timeout: 3000 });
    try {
      return read(db);
    } finally {
      db.close();
    }
  };

  async function searchText(repo, query) {
    const out = await git(repo.path, ['grep', '-nIiFz', `--max-count=${LINES_PER_FILE}`, '-e', query, '--', '.', ':(exclude)*.min.js', ':(exclude)*.svg', ':(exclude)*package-lock.json']);
    const files = new Map();
    out.split('\n').forEach(row => {
      const [file, line, text] = row.split('\0');
      if (text === undefined) return;
      if (!files.has(file)) files.set(file, []);
      const at = Math.max(0, text.toLowerCase().indexOf(query.toLowerCase()) - 80);
      files.get(file).push({ line: Number(line), text: text.slice(at, at + 240).trim() });
    });
    const sorted = [...files].sort((a, b) => fileRank(a[0]) - fileRank(b[0]) || a[0].length - b[0].length);
    return { total: files.size, files: sorted.slice(0, FILES_PER_REPO).map(([file, lines]) => ({ path: file, test: isTest(file), lines })) };
  }

  function searchSymbols(repo, query) {
    return withIndex(repo, db => {
      const like = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
      const rows = db.prepare(`SELECT ${NODE} FROM nodes n WHERE n.name LIKE ? ESCAPE '\\' AND n.kind NOT IN ('import', 'file') LIMIT 3000`).all(like);
      const q = query.toLowerCase();
      const rank = n => (n.name === query ? 0 : n.name.toLowerCase() === q ? 1 : n.name.toLowerCase().startsWith(q) ? 2 : 3) * 4 + fileRank(n.path);
      return { total: rows.length, symbols: rows.sort((a, b) => rank(a) - rank(b) || a.name.length - b.name.length).slice(0, SYMBOLS_PER_REPO) };
    }) || { total: 0, symbols: [], noIndex: true };
  }

  async function search({ query, mode, ids }) {
    const q = String(query || '').trim();
    if (q.length < MIN_QUERY || q.length > MAX_QUERY || /[\n\0]/.test(q)) throw Object.assign(new Error(`Type ${MIN_QUERY} to ${MAX_QUERY} characters.`), { status: 400 });
    const repos = loadRepos().filter(r => !ids.length || ids.includes(r.id));
    return Promise.all(repos.map(async repo => {
      try {
        return { repo: repo.id, ...(mode === 'symbol' ? searchSymbols(repo, q) : await searchText(repo, q)) };
      } catch (error) {
        return { repo: repo.id, total: 0, error: error.message };
      }
    }));
  }

  async function trackedFile(repo, file) {
    const full = path.resolve(repo.path, String(file || ''));
    const inside = full.startsWith(repo.path + path.sep);
    const tracked = inside && (await git(repo.path, ['ls-files', '-z', '--', `:(literal)${path.relative(repo.path, full)}`])).split('\0').includes(path.relative(repo.path, full));
    if (!tracked || !fs.realpathSync(full).startsWith(fs.realpathSync(repo.path) + path.sep)) throw Object.assign(new Error('This file is not part of the repository.'), { status: 404 });
    return full;
  }

  async function file(id, name) {
    const repo = repoOf(id);
    const full = await trackedFile(repo, name);
    if (fs.statSync(full).size > MAX_FILE_BYTES) throw Object.assign(new Error('This file is too big to show here. Open it in the editor.'), { status: 413 });
    const outline = withIndex(repo, db => db.prepare(`SELECT ${NODE} FROM nodes n WHERE n.file_path = ? AND n.kind NOT IN ('import', 'file') ORDER BY n.start_line`).all(name)) || [];
    return { repo: id, path: name, text: fs.readFileSync(full, 'utf8'), outline };
  }

  function linkReader(db, root, everywhere) {
    const importRows = db.prepare("SELECT file_path AS path, name, signature FROM nodes WHERE kind = 'import'").all();
    const importsByFile = Map.groupBy(importRows, i => i.path);
    const importsByLast = Map.groupBy(importRows, i => i.name.split(/[/.]/).filter(part => part && !/^(es6|f|jsx?|tsx?|mjs)$/.test(part)).pop() || '');
    const inFile = db.prepare(`SELECT ${NODE} FROM nodes n WHERE n.file_path = ? AND n.kind NOT IN ('import', 'file', 'property') ORDER BY n.start_line`);
    const symbolCache = new Map();
    const lineCache = new Map();
    const importerCache = new Map();
    const sameName = db.prepare(`SELECT ${DISTINCT_SYMBOLS} AS n FROM nodes o WHERE o.name = ? AND o.kind NOT IN ('import', 'file', 'property')`);
    const importCache = new Map();
    const nameCache = new Map();
    const cached = (cache, key, make) => {
      if (!cache.has(key)) cache.set(key, make());
      return cache.get(key);
    };
    // The index links many calls by name only, so a link counts as sure only when the calling file can actually see the target.
    const sure = (from, to) => from.path === to.path
      || cached(importCache, from.path, () => (importsByFile.get(from.path) || []).map(i => i.name)).some(name => importMatches(name, from.path, to.path))
      || (NO_FILE_IMPORTS.has(from.language) && cached(nameCache, to.name, () => sameName.get(to.name).n) === 1);
    // A call can be linked to the wrong function of the same name, so both directions also look at every same-named node.
    const intoName = db.prepare(`SELECT ${NODE}, e.kind AS rel, min(e.line) AS callLine, max(e.target = ?) AS direct FROM nodes t JOIN edges e ON e.target = t.id AND e.kind IN ${LINK_KINDS} JOIN nodes n ON n.id = e.source WHERE t.name = ? AND n.id <> ? GROUP BY n.id LIMIT ${MAX_NAME_LINKS}`);
    const outOf = db.prepare(`SELECT ${NODE}, e.kind AS rel, min(e.line) AS callLine FROM edges e JOIN nodes n ON n.id = e.target WHERE e.source = ? AND e.kind IN ${LINK_KINDS} AND n.id <> ? GROUP BY n.id LIMIT ${MAX_LINKS}`);
    const named = db.prepare(`SELECT ${NODE} FROM nodes n WHERE n.name = ? AND n.kind NOT IN ('import', 'file') LIMIT 200`);
    const linesOf = file => cached(lineCache, file, () => {
      const full = path.join(root, file);
      return fs.existsSync(full) && fs.statSync(full).size < MAX_FILE_BYTES ? fs.readFileSync(full, 'utf8').split('\n') : [];
    });
    const importersOf = file => cached(importerCache, file, () => {
      const parts = stem(file).split('/');
      const rows = [parts.at(-1), parts.at(-2)].flatMap(last => importsByLast.get(last) || []).concat(/\/index\.[^/]+$/.test(file) ? importsByLast.get('') || [] : []);
      return rows.filter(i => i.path !== file && importMatches(i.name, i.path, file));
    });
    // The index has no edge for calls such as actions.save(), so callers are also read from the text of the files that import this one.
    const textCallers = node => {
      if (!/^[\w$]{2,}$/.test(node.name)) return [];
      const found = new Map();
      const add = (file, line) => {
        const owner = cached(symbolCache, file, () => inFile.all(file)).filter(n => n.line <= line && n.endLine >= line && n.kind !== 'variable').at(-1);
        const from = owner || { id: `file:${file}`, kind: 'file', name: file.split('/').pop(), path: file, language: node.language, line, endLine: line };
        if (from.id !== node.id && !found.has(from.id)) found.set(from.id, { ...from, rel: 'uses', callLine: line, direct: 0, test: isTest(file), sure: true });
      };
      importersOf(node.path).forEach(i => {
        const word = node.name.replaceAll('$', '\\$');
        const use = new RegExp(new RegExp(`(?<![\\w$])${word}(?![\\w$])`).test(i.signature || '') ? `(?<![\\w$])${word}(?![\\w$])` : `\\.${word}(?![\\w$])`);
        linesOf(i.path).forEach((text, index) => {
          if (use.test(text) && !COMMENT_OR_IMPORT_RE.test(text)) add(i.path, index + 1);
        });
      });
      if (everywhere.id === node.id) everywhere.rows.forEach(([file, line]) => add(file, Number(line)));
      return [...found.values()];
    };
    const linkedCallers = node => intoName.all(node.id, node.name, node.id)
      .map(({ direct, ...n }) => ({ ...n, direct, test: isTest(n.path), sure: n.path === node.path ? Boolean(direct) : sure(n, node) }))
      .filter(n => n.sure || n.direct);
    const callers = node => {
      const all = new Map(textCallers(node).map(n => [n.id, n]));
      linkedCallers(node).forEach(n => { if (n.sure || !all.has(n.id)) all.set(n.id, n); });
      return [...all.values()].slice(0, MAX_LINKS);
    };
    const callees = node => {
      const found = outOf.all(node.id, node.id).map(n => {
        if (sure(node, n)) return { ...n, sure: true };
        const real = named.all(n.name).find(other => other.id !== node.id && other.path !== node.path && sure(node, other));
        return real ? { ...n, ...real, sure: true } : { ...n, sure: false };
      });
      return [...new Map(found.map(n => [n.id, { ...n, test: isTest(n.path) }])).values()];
    };
    return { callers, callees };
  }

  async function connections(id, nodeId) {
    const repo = repoOf(id);
    const target = withIndex(repo, db => db.prepare(`SELECT ${NODE}, (SELECT ${DISTINCT_SYMBOLS} FROM nodes o WHERE o.name = n.name AND o.kind NOT IN ('import', 'file', 'property')) AS same FROM nodes n WHERE n.id = ?`).get(String(nodeId || '')));
    const everywhere = target?.same === 1 && NO_FILE_IMPORTS.has(target.language) && /^\w{3,}$/.test(target.name)
      ? (await git(repo.path, ['grep', '-nIwFz', '--max-count=20', '-e', target.name, '--', '*.swift', '*.m', '*.mm', '*.kt', '*.kts', '*.java'])).split('\n').map(row => row.split('\0')).filter(row => row.length === 3 && row[0] !== target.path && !COMMENT_OR_IMPORT_RE.test(row[2]))
      : [];
    const result = withIndex(repo, db => {
      const node = db.prepare(`SELECT ${NODE}, n.signature FROM nodes n WHERE n.id = ?`).get(String(nodeId || ''));
      if (!node) return null;
      const links = linkReader(db, repo.path, { id: String(nodeId), rows: everywhere });
      const order = (a, b) => b.sure - a.sure || a.test - b.test || a.path.localeCompare(b.path);
      const callers = links.callers(node).sort(order);
      const reached = new Map([[node.id, node]]);
      let edge = [node];
      for (let depth = 0; depth < IMPACT_DEPTH && edge.length && reached.size < MAX_IMPACT; depth += 1) {
        edge = edge.flatMap(n => (n === node ? callers : links.callers(n))).filter(n => n.sure && !reached.has(n.id) && reached.set(n.id, n));
      }
      reached.delete(node.id);
      const files = [...new Set([...reached.values()].map(n => n.path))].filter(f => f !== node.path);
      return { node, callers, callees: links.callees(node).sort(order), impact: { files: files.filter(f => !isTest(f)), tests: files.filter(isTest), capped: reached.size >= MAX_IMPACT } };
    });
    if (!result) throw Object.assign(new Error('Not in the index. Update the index on Repos & context.'), { status: 404 });
    return result;
  }

  async function folders(id) {
    const repo = repoOf(id);
    return (await git(repo.path, ['worktree', 'list', '--porcelain'])).split('\n\n').filter(Boolean).map(block => {
      const folder = block.match(/^worktree (.*)$/m)[1];
      return { folder, branch: block.match(/^branch refs\/heads\/(.*)$/m)?.[1] || 'no branch', readOnly: folder === readOnlyFolder };
    }).filter(f => fs.existsSync(f.folder));
  }

  const listening = () => new Promise(resolve => {
    const socket = net.connect(editorPort, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });

  const tokenFile = path.join(editorDir || '', 'token');

  let starting = null;

  async function startEditor() {
    if (await listening()) return;
    const settingsFile = path.join(editorDir, 'data', 'data', 'Machine', 'settings.json');
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    let saved = {};
    try {
      saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    } catch {
      // first start, or a file with comments: use the defaults
    }
    fs.writeFileSync(settingsFile, JSON.stringify({ 'files.autoSave': 'off', 'workbench.secondarySideBar.defaultVisibility': 'hidden', ...saved, 'files.readonlyInclude': { [`${readOnlyFolder}/**`]: true }, 'telemetry.telemetryLevel': 'off' }, null, 2));
    fs.writeFileSync(tokenFile, randomBytes(24).toString('hex'), { mode: 0o600 });
    const child = spawn(codeCli, ['serve-web', '--host', '127.0.0.1', '--port', String(editorPort), '--server-base-path', EDITOR_PATH, '--connection-token-file', tokenFile, '--accept-server-license-terms', '--server-data-dir', path.join(editorDir, 'data'), '--disable-telemetry'], { stdio: 'ignore' });
    let failed = '';
    child.on('error', error => { failed = error.message; });
    child.on('exit', code => { failed = failed || `it stopped with code ${code}`; });
    process.once('exit', () => child.kill());
    // A signal ends the process without an 'exit' event, which would leave the editor running.
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => process.exit(0));
    for (let i = 0; i < 40 && !failed; i += 1) {
      if (await listening()) return;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error(`The editor did not start: ${failed || 'no answer after 10 seconds'}`);
  }

  async function openEditor(body, host) {
    const all = await folders(body.repo);
    const known = body.folder ? all.find(f => f.folder === body.folder) : all[0];
    if (!known) return [400, 'Choose one of the listed folders.'];
    // Two clicks must not start two editors: the second start would replace the first one's token.
    starting ||= startEditor().finally(() => { starting = null; });
    await starting;
    const url = new URL(`http://${host}${EDITOR_PATH}/`);
    url.searchParams.set('tkn', fs.readFileSync(tokenFile, 'utf8').trim());
    url.searchParams.set('folder', known.folder);
    const full = body.path ? path.resolve(known.folder, String(body.path)) : '';
    const found = full.startsWith(known.folder + path.sep) && fs.existsSync(full);
    if (found) url.searchParams.set('payload', JSON.stringify([['openFile', `vscode-remote://${host}${full}:${Number(body.line) || 1}:1`], ['gotoLineMode', 'true']]));
    return [200, JSON.stringify({ url: url.pathname + url.search, folder: known.folder, missing: Boolean(body.path) && !found })];
  }

  return { search, file, connections, folders, openEditor };
}
