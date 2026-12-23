#!/usr/bin/env node
// Builds one map of every repository in repos.json: areas, how areas depend on each other, and the contracts
// (flags, API paths, message types) whose exact name appears in more than one repository.
// Usage: repo-map.mjs build | repo-map.mjs find TEXT
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { importMatches, isTest } from '../dashboard/code.mjs';

const TEAM = path.join(os.homedir(), '.claude', 'jira-team');
const LIST = path.join(TEAM, 'repos.json');
const OUT = path.join(TEAM, 'ontology', 'repo-map.json');
const CODE_RE = /\.(jsx?|tsx?|mjs|cjs|swift|mm?|kts?|java|py)$/;
const SKIP_RE = /(^|\/)(node_modules|thirdparty|third_party|Pods|vendor|dist|build|locales|\.claude|\.specify|migrations?_data)\/|\.min\.js$|\.d\.ts$/;
const MAX_AREA = 120;
const AREAS_PER_REPO = 8;
const MIN_AREA = 4;
const LINKS_PER_AREA = 14;
const PLACES_PER_REPO = 6;
const NO_FILE_IMPORTS = "('swift', 'kotlin', 'java', 'objc', 'objective-c')";

const PATTERNS = [
  ['flag', /\b(is[A-Z][A-Za-z0-9]{5,}(?:Enabled|Live))\b/g],
  ['message or code', /["'`]([A-Z][A-Z0-9]{2,}(?:_[A-Z0-9]+)+)["'`]/g],
  ['API path', /["'`]((?:https?:\/\/[\w.${}-]+)?\/?(?:[\w.${}():-]+\/)+[\w.${}():-]+)\/?(?:\?[^"'`]*)?["'`]/g],
];
const NOT_SHARED_RE = /^GITHUB_\w+$/;
const CONFIG_USE = name => new RegExp(`["'\`]${name}["'\`]|(?:config|settings|flags)\\??\\.${name}\\b`, 'i');

export function apiPath(raw) {
  const clean = raw.replace(/^https?:\/\/[^/]+/, '').replace(/\$?\{[^}]*\}|\$\w+|:\w+|\\\([^)]*\)/g, '{}').replace(/^\/|\/$/g, '');
  return /(^|\/)(api|v\d+)(\/|$)/.test(clean) && clean.split('/').filter(part => part !== '{}').length >= 3 ? `/${clean}` : null;
}

export function splitAreas(files) {
  const limit = Math.max(12, Math.min(MAX_AREA, files.length / AREAS_PER_REPO));
  const areas = new Map();
  const visit = (dir, list) => {
    const depth = dir ? dir.split('/').length : 0;
    const children = Map.groupBy(list, f => (f.split('/').length > depth + 1 ? f.split('/').slice(0, depth + 1).join('/') : ''));
    const own = children.get('') || [];
    children.delete('');
    if (dir && !own.length && children.size === 1) return visit([...children.keys()][0], list);
    if (dir && list.length <= limit) return areas.set(dir, list);
    const rest = [...own];
    children.forEach((childFiles, child) => (childFiles.length < MIN_AREA ? rest.push(...childFiles) : visit(child, childFiles)));
    if (rest.length) areas.set(dir || '.', rest);
    return undefined;
  };
  visit('', files);
  return areas;
}

function readRepo(repo) {
  const git = (...args) => execFileSync('git', ['-C', repo.path, ...args], { maxBuffer: 64 * 1024 * 1024 }).toString();
  const files = git('ls-files', '-z').split('\0').filter(f => CODE_RE.test(f) && !SKIP_RE.test(f) && !isTest(f));
  const areaFiles = splitAreas(files);
  const areaOf = new Map([...areaFiles].flatMap(([area, list]) => list.map(f => [f, area])));
  const found = new Map();
  files.forEach(file => {
    const full = path.join(repo.path, file);
    if (!fs.lstatSync(full, { throwIfNoEntry: false })?.isFile()) return;
    const text = fs.readFileSync(full, 'utf8');
    if (text.length > 1024 * 1024) return;
    const seen = new Set();
    PATTERNS.forEach(([type, pattern]) => {
      for (const match of text.matchAll(pattern)) {
        const name = type === 'API path' ? apiPath(match[1]) : match[1];
        const key = `${type}\0${name}`;
        if (!name || seen.has(key) || NOT_SHARED_RE.test(name)) continue;
        seen.add(key);
        if (!found.has(key)) found.set(key, { count: 0, config: false, places: [] });
        const entry = found.get(key);
        entry.count += 1;
        if (type === 'flag' && !entry.config) entry.config = CONFIG_USE(name).test(text);
        entry.places.push({ file, line: text.slice(0, match.index).split('\n').length });
      }
    });
  });
  return { repo, git, files, areaFiles, areaOf, found, commit: git('rev-parse', '--short=11', 'HEAD').trim(), date: git('log', '-1', '--format=%cs').trim() };
}

function areaLinks({ repo, files, areaOf }) {
  const dbFile = path.join(repo.path, '.codegraph', 'codegraph.db');
  const links = new Map();
  const add = (from, to, line) => {
    const [a, b] = [areaOf.get(from), areaOf.get(to)];
    if (!a || !b || a === b) return;
    const key = `${a}\0${b}`;
    if (!links.has(key)) links.set(key, { a, b, count: 0, evidence: `${from}:${line}` });
    links.get(key).count += 1;
  };
  const symbols = new Map();
  if (!fs.existsSync(dbFile)) return { links: [], symbols };
  const db = new DatabaseSync(dbFile, { readOnly: true, timeout: 5000 });
  const last = name => name.split(/[/.]/).filter(part => part && !/^(es6|f|jsx?|tsx?|mjs|index)$/.test(part)).pop() || '';
  const byLast = Map.groupBy(files, last_ => last(last_.replace(/\.[^./]+$/, '')));
  db.prepare("SELECT file_path AS file, name, start_line AS line FROM nodes WHERE kind = 'import'").all().forEach(i => {
    const target = (byLast.get(last(i.name)) || []).find(f => importMatches(i.name, i.file, f));
    if (target) add(i.file, target, i.line);
  });
  db.prepare(`WITH once AS (SELECT name FROM nodes WHERE kind IN ('class', 'struct', 'interface', 'protocol', 'enum', 'function') AND language IN ${NO_FILE_IMPORTS} GROUP BY name HAVING count(*) = 1)
    SELECT s.file_path AS file, t.file_path AS target, min(e.line) AS line FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target JOIN once ON once.name = t.name
    WHERE e.kind IN ('calls', 'references', 'instantiates', 'extends', 'implements') AND s.file_path <> t.file_path GROUP BY s.file_path, t.file_path`).all().forEach(e => add(e.file, e.target, e.line || 1));
  db.prepare("SELECT file_path AS file, name FROM nodes WHERE kind IN ('class', 'struct', 'component', 'interface', 'protocol', 'function') AND (end_line - start_line) > 15 ORDER BY end_line - start_line DESC").all().forEach(n => {
    const area = areaOf.get(n.file);
    if (area) symbols.set(area, [...(symbols.get(area) || []), n.name]);
  });
  db.close();
  const perArea = Map.groupBy([...links.values()].sort((x, y) => y.count - x.count), l => l.a);
  return { links: [...perArea.values()].flatMap(list => list.slice(0, LINKS_PER_AREA)), symbols };
}

export function build(repos) {
  const read = repos.map(readRepo);
  const nodes = [];
  const edges = [];
  const areaId = (repo, area) => `area:${repo.id}/${area}`;
  const summary = [];
  read.forEach(r => {
    const { links, symbols } = areaLinks(r);
    r.areaFiles.forEach((list, area) => {
      const main = [...new Set(symbols.get(area) || [])].slice(0, 8);
      nodes.push({ id: areaId(r.repo, area), type: 'area', repo: r.repo.id, name: `${r.repo.id} · ${area.split('/').slice(-2).join('/')}`, path: area, line: 1, summary: `${list.length} code files in ${area}`, facts: { ...(main.length ? { 'main code': main.join(', ') } : {}), files: list.slice(0, 6).join(', ') } });
    });
    links.forEach(l => edges.push({ from: areaId(r.repo, l.a), to: areaId(r.repo, l.b), rel: `uses (${l.count})`, evidence: l.evidence }));
    summary.push({ id: r.repo.id, short: r.repo.id, files: r.files.length, areas: r.areaFiles.size, links: links.length, commit: r.commit, date: r.date, indexed: fs.existsSync(path.join(r.repo.path, '.codegraph', 'codegraph.db')) });
  });
  const keys = new Set(read.flatMap(r => [...r.found.keys()]));
  const contracts = [];
  keys.forEach(key => {
    const [type, name] = key.split('\0');
    const users = read.filter(r => r.found.has(key));
    if (users.length < 2) return;
    if (type === 'flag' && !users.some(r => r.found.get(key).config)) return;
    const id = `${type.replaceAll(' ', '-')}:${name}`;
    const first = users[0].found.get(key).places[0];
    nodes.push({ id, type, repo: users[0].repo.id, shared: users.map(r => r.repo.id), uses: users.map(r => ({ repo: r.repo.id, count: r.found.get(key).count, places: r.found.get(key).places.slice(0, PLACES_PER_REPO).map(p => `${p.file}:${p.line}`) })), name, path: first.file, line: first.line, summary: `Same name in ${users.map(r => r.repo.id).join(', ')}`, facts: {} });
    contracts.push({ type, name, repos: users.map(r => r.repo.id) });
    users.forEach(r => {
      const perArea = Map.groupBy(r.found.get(key).places, p => r.areaOf.get(p.file));
      perArea.forEach((places, area) => edges.push({ from: areaId(r.repo, area), to: id, rel: 'uses', evidence: `${places[0].file}:${places[0].line}` }));
    });
  });
  return { builtAt: new Date().toISOString(), repos: summary, nodes, edges };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , command, text] = process.argv;
  if (command === 'build') {
    const map = build(fs.existsSync(LIST) ? JSON.parse(fs.readFileSync(LIST, 'utf8')) : []);
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(`${OUT}.tmp`, JSON.stringify(map));
    fs.renameSync(`${OUT}.tmp`, OUT);
    console.log(JSON.stringify({ repos: map.repos, types: Object.fromEntries([...Map.groupBy(map.nodes, n => n.type)].map(([t, l]) => [t, l.length])), edges: map.edges.length }));
  } else if (command === 'find' && text) {
    const map = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    const hits = map.nodes.filter(n => `${n.id} ${n.path}`.toLowerCase().includes(text.toLowerCase())).sort((a, b) => a.name.length - b.name.length);
    hits.slice(0, 15).forEach(n => console.log(`${n.id}\n  ${n.summary}\n${(n.uses || []).map(u => `  ${u.repo}: ${u.count} files: ${u.places.join(', ')}`).concat(Object.entries(n.facts).map(([k, v]) => `  ${k}: ${v}`)).join('\n')}`));
    console.log(`${hits.length} found; map built ${map.builtAt.slice(0, 10)}`);
  } else {
    console.error('usage: repo-map.mjs build | find TEXT');
    process.exit(2);
  }
}
