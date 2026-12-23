import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LANGUAGES = {
  js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript',
  swift: 'Swift', m: 'Objective-C', mm: 'Objective-C', kt: 'Kotlin', kts: 'Kotlin', java: 'Java', py: 'Python',
};
// Credentials can sit in the remote URL, so only the matched "org/name" part ever leaves this module.
const REMOTE_RE = /github\.com[/:](([\w.-]+)\/[\w.-]+?)(?:\.git)?$/i;
const MAX_NOTE_CHARS = 2000;
const STATS_TTL_MS = 60 * 1000;
const MAX_INDEX_MS = 60 * 60 * 1000;

const languageOf = file => LANGUAGES[path.extname(file).slice(1).toLowerCase()];

export function createRepos({ file, codegraph, primaryPath, lessonsDir, orgs }) {
  const stats = new Map();
  const jobs = new Map();
  let queue = Promise.resolve();

  const run = (cmd, args, timeout = 60 * 1000) => new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout }, (error, stdout, stderr) => (error ? reject(new Error((stderr || error.message).trim().split('\n').pop())) : resolve(stdout)));
  });
  const git = (repo, ...args) => run('git', ['-C', repo, ...args]);
  const cg = (args, timeout) => run('bash', [codegraph, ...args], timeout);

  const load = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []);
  const save = repos => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(repos, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  };

  async function inspect(repo) {
    const [branch, tracked, behind, status, codeDate] = await Promise.all([
      git(repo.path, 'rev-parse', '--abbrev-ref', 'HEAD'),
      git(repo.path, 'ls-files', '-z'),
      git(repo.path, 'rev-list', '--count', `HEAD..origin/${repo.base}`).catch(() => null),
      cg(['status', '--json', repo.path]).then(JSON.parse),
      git(repo.path, 'log', '-1', '--format=%ct'),
    ]);
    const indexed = new Set(status.initialized ? JSON.parse(await cg(['files', '--json', '-p', repo.path])).map(f => f.path) : []);
    const indexedAt = status.initialized ? Date.parse(status.lastIndexed) : 0;
    let changed = 0;
    const languages = {};
    tracked.split('\0').forEach(name => {
      const language = languageOf(name);
      if (!language) return;
      languages[language] = languages[language] || { files: 0, indexed: 0 };
      languages[language].files += 1;
      if (!indexed.has(name)) return;
      languages[language].indexed += 1;
      if (fs.statSync(path.join(repo.path, name), { throwIfNoEntry: false })?.mtimeMs > indexedAt) changed += 1;
    });
    const total = Object.values(languages).reduce((t, l) => ({ files: t.files + l.files, indexed: t.indexed + l.indexed }), { files: 0, indexed: 0 });
    return {
      branch: branch.trim(),
      behind: behind === null ? null : Number(behind),
      codeAt: Number(codeDate) * 1000,
      guide: ['CLAUDE.md', 'AGENTS.md'].find(name => fs.existsSync(path.join(repo.path, name))) || null,
      files: total.files,
      indexed: total.indexed,
      languages,
      index: status.initialized ? {
        // CodeGraph's own pendingChanges can say 0 on a months-old index, so staleness comes from file times.
        at: indexedAt, symbols: status.nodeCount, links: status.edgeCount, bytes: status.dbSizeBytes, changed,
      } : null,
    };
  }

  function statsFor(repo) {
    const known = stats.get(repo.id);
    if (known && Date.now() - known.at < STATS_TTL_MS) return known.value;
    const value = inspect(repo).catch(error => ({ error: String(error.message) }));
    stats.set(repo.id, { at: Date.now(), value });
    return value;
  }

  const lessonsFor = id => {
    const lessons = path.join(lessonsDir, `${id}.md`);
    return fs.existsSync(lessons) ? { at: fs.statSync(lessons).mtimeMs, text: fs.readFileSync(lessons, 'utf8') } : null;
  };

  async function list() {
    return Promise.all(load().map(async repo => ({ ...repo, primary: repo.path === primaryPath, job: jobs.get(repo.id) || null, lessons: lessonsFor(repo.id), ...(await statsFor(repo)) })));
  }

  async function add(input) {
    const given = typeof input === 'string' ? input.trim().replace(/^~(?=\/)/, os.homedir()) : '';
    if (!path.isAbsolute(given) || !fs.existsSync(given)) return [400, 'This folder was not found. Paste the full path.'];
    const root = await git(given, 'rev-parse', '--show-toplevel').then(out => out.trim(), () => '');
    if (!root) return [400, 'This folder is not a git repository.'];
    const match = (await git(root, 'remote', 'get-url', 'origin').catch(() => '')).trim().match(REMOTE_RE);
    if (!match || !orgs.some(org => org.toLowerCase() === match[2].toLowerCase())) return [400, `Only GitHub repositories of ${orgs.join(', ')} can be added.`];
    const remote = match[1];
    const repos = load();
    const id = remote.split('/')[1];
    if (repos.some(r => r.id === id)) return [409, `${id} is already in the list.`];
    const head = await git(root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').then(out => out.trim().replace(/^origin\//, ''), () => '');
    const base = head || (await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')).trim();
    repos.push({ id, path: root, remote, base, use: root === primaryPath, note: '' });
    save(repos);
    return [200, `${id} added.`];
  }

  async function index(repo) {
    const ignored = await git(repo.path, 'check-ignore', '-q', '.codegraph').then(() => true, () => false);
    if (!ignored) {
      const exclude = (await git(repo.path, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude')).trim();
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.appendFileSync(exclude, '\n.codegraph/\n');
    }
    const { initialized } = JSON.parse(await cg(['status', '--json', repo.path]));
    await cg([initialized ? 'sync' : 'init', repo.path], MAX_INDEX_MS);
  }

  function startIndex(repo) {
    if (['queued', 'running'].includes(jobs.get(repo.id)?.status)) return [409, `${repo.id} is already being indexed.`];
    jobs.set(repo.id, { status: 'queued', at: Date.now() });
    queue = queue.then(async () => {
      jobs.set(repo.id, { status: 'running', at: Date.now() });
      try {
        await index(repo);
        jobs.delete(repo.id);
      } catch (error) {
        jobs.set(repo.id, { status: 'failed', at: Date.now(), error: String(error.message) });
      }
      stats.delete(repo.id);
    });
    return [200, `Indexing ${repo.id}.`];
  }

  async function act(body) {
    if (body.action === 'add') return add(body.path);
    const repos = load();
    const repo = repos.find(r => r.id === body.id);
    if (!repo) return [404, 'This repository is not in the list.'];
    if (body.action === 'index') return startIndex(repo);
    if (body.action === 'note') {
      if (typeof body.note !== 'string' || body.note.length > MAX_NOTE_CHARS) return [400, `Keep the note under ${MAX_NOTE_CHARS} characters.`];
      repo.note = body.note.trim();
      save(repos);
      return [200, `Note saved for ${repo.id}.`];
    }
    if (repo.path === primaryPath) return [400, 'The main repository always stays on.'];
    if (body.action === 'use') {
      repo.use = body.use === true;
      save(repos);
      return [200, repo.use ? `The team can now read ${repo.id}.` : `The team will no longer read ${repo.id}.`];
    }
    if (body.action === 'remove') {
      save(repos.filter(r => r !== repo));
      return [200, `${repo.id} removed from the list. Its files were not touched.`];
    }
    return [400, 'unknown action'];
  }

  return { list, act, load };
}
