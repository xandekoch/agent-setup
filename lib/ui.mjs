import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, relative, resolve, sep } from 'node:path';
import { collectBoard, waitingDependencies } from './board.mjs';
import { loadProject, loadProjectConfig, taskContext } from './project.mjs';
import { getField, getSection, readTask } from './task.mjs';
import { assertEpicActive } from './epic.mjs';
import { readLive } from './live.mjs';
import { loadAgents } from './config.mjs';
import { newTask } from './commands/new.mjs';
import { acceptTask } from './commands/accept.mjs';
import { researchTask } from './commands/research.mjs';
import { approvePlan } from './commands/approve-plan.mjs';
import { runTask } from './commands/run.mjs';
import { syncPr } from './commands/sync-pr.mjs';

const git = (cwd, args) => {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 });
  } catch {
    return '';
  }
};

/** Status line → the lifecycle phase the page groups by (the ag cycle, in order). */
const PHASES = ['rascunho', 'pronta', 'implementando', 'verificada', 'revisada', 'aceite', 'aguardando pr', 'bloqueada', 'concluída', 'cancelada'];
const phaseOf = (status) => PHASES.find((phase) => status.toLowerCase().startsWith(phase)) ?? 'outro';

/** "### Rodada 2 — codex (reviewer) · `c1f338b5` · aprovada" → one entry per round and reviewer. */
function reviews(text) {
  return [...(getSection(text, 'Revisão') ?? '').matchAll(/^### Rodada (\d+) — (.+?) · `([0-9a-f]+)` · (.+)$/gm)].map(([, round, reviewer, commit, verdict]) => ({ round: Number(round), reviewer, commit, verdict: verdict.trim() }));
}

/** The body of an `ag:<name>` block the cycle owns under Evidência (never a quoted example elsewhere), or null. */
const ownedBlock = (text, name) => (getSection(text, 'Evidência') ?? '').match(new RegExp(`<!-- ag:${name} -->([\\s\\S]*?)<!-- \\/ag:${name} -->`))?.[1]?.trim() || null;

/**
 * What closed the review cycle, after the rounds: the human's decisions under Pendências
 * ("- Decidido…", as the captain records them), the acceptance and merge blocks and the status.
 */
function closure(text) {
  const decisions = (getSection(text, 'Pendências') ?? '').split('\n').filter((line) => line.startsWith('- Decidido')).map((line) => line.slice(2).trim());
  return { status: getField(text, 'Status') ?? '', decisions, acceptance: ownedBlock(text, 'aceite'), merge: ownedBlock(text, 'merge') };
}

/** The ag:gates block → its rows and the commit it ran on. */
function gates(text) {
  const block = ownedBlock(text, 'gates') ?? '';
  const at = block.match(/\*\*Gates\*\*(?: de \S+)? em `([0-9a-f]+)` \(([^)]+)\)/);
  const rows = [...block.matchAll(/^\|\s*([^|]+?)\s*\|\s*(✓|✗|–)[^|]*\|/gm)].map(([, gate, mark]) => ({ gate, result: mark === '✓' ? 'ok' : mark === '✗' ? 'falhou' : 'não rodou' }));
  return rows.length ? { commit: at?.[1] ?? null, at: at?.[2] ?? null, rows } : null;
}

const criteria = (text) => [...(getSection(text, 'Critérios de aceite') ?? '').matchAll(/^- \[( |x)\] (A\d+)/gm)].map(([, done, id]) => ({ id, done: done === 'x' }));

function listFiles(dir, limit = 400) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      if (out.length >= limit || name.startsWith('.')) continue;
      const path = join(current, name);
      if (lstatSync(path).isSymbolicLink()) continue;
      const info = statSync(path);
      if (info.isDirectory()) walk(path);
      else out.push({ path: relative(dir, path).split(sep).join('/'), size: info.size });
    }
  };
  walk(dir);
  return out;
}

/** Task commits ("…(T-106): …") in a range, newest first. */
function taskCommits(cwd, range, id = null) {
  return git(cwd, ['log', ...range, '-n', '800', '--format=%at\x1f%h\x1f%s', `--grep=(${id ?? 'T-[0-9]'}`])
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [t, sha, subject] = line.split('\x1f');
      return { t: Number(t), sha, subject, id: subject.match(/\((T-\d{3,})\)/)?.[1] ?? null };
    })
    .filter((entry) => entry.id && (!id || entry.id === id));
}

function worktreeCommits(cwd, range, id) {
  return git(cwd, ['log', ...range, '-n', '800', '--format=%at\x1f%h\x1f%s'])
    .split('\n').filter(Boolean).map((line) => {
      const [t, sha, subject] = line.split('\x1f');
      return { t: Number(t), sha, subject, id };
    });
}

function spaceCommits(home, key, id = null) {
  const space = join(home, '.agent-setup');
  const path = id ? `tasks/${key}/${id}.md` : `tasks/${key}`;
  return git(space, ['log', '-n', '800', '--format=%at\x1f%h\x1f%s', '--', path])
    .split('\n').filter(Boolean).map((line) => {
      const [t, sha, subject] = line.split('\x1f');
      const match = subject.match(/\((?:[a-z][a-z0-9-]*\/)?(T-\d{3,})\)/);
      return { t: Number(t), sha, subject, id: id ?? match?.[1] ?? null };
    }).filter((entry) => entry.id);
}

const kindOf = (subject) => {
  const s = subject.toLowerCase();
  if (s.includes('check verde')) return 'check-ok';
  if (s.includes('check vermelho')) return 'check-fail';
  if (s.includes('revisão rodada')) return 'review';
  if (s.includes('aceite')) return 'accept';
  if (s.includes('concluída')) return 'done';
  if (s.includes('implementando')) return 'start';
  if (s.includes('task pronta')) return 'ready';
  if (/^(feat|fix|test|refactor|perf)/.test(s)) return 'code';
  return 'docs';
};

const projectPaths = (projects, home, key) => loadProject(projects, key, home);

const titleOf = (path) => readFileSync(path, 'utf8').match(/^#\s+(.+)$/m)?.[1]?.trim() ?? null;
/** A docs folder of the project (decisions, audits) for the page's archive tab. */
const docList = (dir) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => !name.startsWith('.') && !lstatSync(join(dir, name)).isSymbolicLink())
        .sort()
        .map((name) => {
          const info = statSync(join(dir, name));
          return { file: name, title: info.isFile() && name.endsWith('.md') ? titleOf(join(dir, name)) : null, size: info.size, updated: Math.round(info.mtimeMs / 1000) };
        })
    : [];

const worktreeOf = (home, key, id, homeName) => join(home, '.agent-setup', 'worktrees', key, id, homeName);

/** The two places a task's evidence can be: its worktree's runs and the archive the merge writes. */
export function evidenceRoots(home, key, id, homeName) {
  return { worktree: join(worktreeOf(home, key, id, homeName), '.ag', 'runs', id), arquivada: join(home, '.agent-setup', 'evidence', key, id) };
}

const researchRoot = (home, key, id) => join(home, '.agent-setup', 'research', key, id);

function taskFile(home, key, id, { homeName, config, tasksDir }) {
  if (config.external) return join(tasksDir, `${id}.md`);
  const copy = join(worktreeOf(home, key, id, homeName), config.tasks, `${id}.md`);
  return existsSync(copy) ? copy : join(tasksDir, `${id}.md`);
}

/** Everything the board page shows at once: the same collection as `ag board`, per task. */
export function buildSummary({ projects, home, herdr, tokenFor = () => '' }) {
  const board = collectBoard({ projects, home, herdr });
  let researchers = [];
  try { if (herdr.available()) researchers = herdr.agents(); } catch { /* board remains usable */ }
  const tasks = [];
  const activity = [];
  const meta = [];
  for (const entry of board.projects) {
    if (entry.error) {
      meta.push({ key: entry.key, error: entry.error, anomalies: [], limit: entry.limit });
      continue;
    }
    const paths = projectPaths(projects, home, entry.key);
    const base = paths.config.base;
    if (paths.config.external) activity.push(...spaceCommits(home, entry.key).map((commit) => ({ ...commit, ref: `${entry.key}/${commit.id}`, where: 'espaço', kind: kindOf(commit.subject) })));
    activity.push(...taskCommits(paths.homeRepo, [base]).map((commit) => ({ ...commit, ref: `${entry.key}/${commit.id}`, where: base, kind: kindOf(commit.subject) })));
    for (const task of entry.tasks) {
      const path = taskFile(home, entry.key, task.id, paths);
      const text = readFileSync(path, 'utf8');
      const names = [paths.homeName, ...readTask(path).repos.filter((name) => name !== paths.homeName)];
      const destinations = names.map((name) => {
        try { return { repo: name, base: loadProjectConfig(paths.repos[name], { adapter: paths.adapterFor(name) }).base }; }
        catch { return { repo: name, base: null }; }
      });
      let epicError = null;
      if (task.epic) {
        try { assertEpicActive(taskContext({ projects, home, cwd: paths.homeRepo, ref: task.ref }), readTask(path)); }
        catch (error) { epicError = error.message; }
      }
      const roots = evidenceRoots(home, entry.key, task.id, paths.homeName);
      const gate = gates(text);
      const researchDir = researchRoot(home, entry.key, task.id);
      const researchStamp = listFiles(researchDir).map((file) => [file.path, file.size, statSync(join(researchDir, file.path)).mtimeMs]);
      if (task.inWorktree) activity.push(...worktreeCommits(worktreeOf(home, entry.key, task.id, paths.homeName), [`${base}..HEAD`], task.id).map((commit) => ({ ...commit, ref: task.ref, where: task.ref, kind: kindOf(commit.subject) })));
      tasks.push({
        ref: task.ref,
        id: task.id,
        project: entry.key,
        title: task.title,
        status: task.status,
        phase: phaseOf(task.status),
        size: task.size ?? null,
        risk: task.risk ?? null,
        ticket: (getField(text, 'Ticket') ?? '').replace(/^—$/, '') || null,
        epic: task.epic,
        dependsOn: task.dependsOn,
        waitingOn: waitingDependencies(task, board),
        destinations,
        epicError,
        inWorktree: task.inWorktree,
        agent: task.agent ? { name: task.agent.name, status: task.agent.agent_status ?? null, harness: task.agent.agent ?? null } : null,
        researcher: (() => {
          const name = `research-${createHash('sha256').update(task.ref).digest('hex').slice(0, 16)}`;
          const agent = researchers.find((item) => item.name === name);
          return agent ? { name, status: agent.agent_status ?? null, harness: agent.agent ?? null } : null;
        })(),
        writer: task.writer,
        live: readLive(home, entry.key, task.id),
        startedAt: task.since === null ? null : Math.round(Date.now() / 1000 - task.since),
        // A concluded task's leftovers are history, not something waiting for you (as in ag board).
        decisions: /^(concluída|cancelada)/i.test(task.status) ? [] : task.decisions,
        accesses: /^(concluída|cancelada)/i.test(task.status) ? [] : task.accesses,
        autoMerge: task.autoMerge,
        criteria: criteria(text),
        review: reviews(text).at(-1) ?? null,
        gates: gate ? { commit: gate.commit, at: gate.at, ok: gate.rows.filter((row) => row.result === 'ok').length, failed: gate.rows.filter((row) => row.result === 'falhou').map((row) => row.gate), total: gate.rows.length } : null,
        evidenceCount: listFiles(roots.worktree).length + listFiles(roots.arquivada).length,
        researchStamp,
        stamp: Math.round(statSync(path).mtimeMs),
      });
    }
    meta.push({
      key: entry.key,
      fileToken: tokenFor(`project/${entry.key}`),
      name: paths.spec.name ?? entry.key,
      limit: entry.limit,
      base,
      head: git(paths.homeRepo, ['log', '-1', '--format=%h %s']).trim(),
      anomalies: entry.anomalies,
      error: null,
      archive: { decisions: docList(join(paths.homeRepo, 'docs', 'decisions')), audits: docList(join(paths.homeRepo, 'docs', 'audits')), evidence: docList(join(paths.homeRepo, 'docs', 'evidence')) },
    });
  }
  const seen = new Set();
  // Any captain, in any harness, may leave its reading of the situation here for the page.
  const note = join(home, '.agent-setup', 'state', 'captain-note.md');
  return {
    generatedAt: Math.round(Date.now() / 1000),
    note: existsSync(note) ? readFileSync(note, 'utf8').trim() : '',
    global: board.global,
    captain: board.captain,
    herdr: board.herdr,
    leftovers: board.leftovers,
    projects: meta,
    tasks,
    activity: activity.sort((a, b) => b.t - a.t).filter((event) => (seen.has(event.sha) ? false : seen.add(event.sha))).slice(0, 60),
  };
}

/** One task in full: its markdown, gates, reviews, commits and evidence files with their URLs. */
export function taskDetail({ projects, home, key, id, tokenFor = () => '' }) {
  const paths = projectPaths(projects, home, key);
  const path = taskFile(home, key, id, paths);
  if (!existsSync(path)) return null;
  const text = readFileSync(path, 'utf8');
  const roots = evidenceRoots(home, key, id, paths.homeName);
  const evidence = Object.entries(roots).flatMap(([origin, dir]) =>
    listFiles(dir).map((file) => ({ ...file, origin, url: `/files/${tokenFor(`evidence/${key}/${id}/${origin}`)}/${key}/${id}/${origin}/${file.path.split('/').map(encodeURIComponent).join('/')}` })),
  );
  const research = listFiles(researchRoot(home, key, id)).map((file) => ({ ...file, url: `/research-files/${tokenFor(`research/${key}/${id}`)}/${key}/${id}/${file.path.split('/').map(encodeURIComponent).join('/')}` }));
  const worktree = worktreeOf(home, key, id, paths.homeName);
  const commits = [
    ...(paths.config.external ? spaceCommits(home, key, id).map((commit) => ({ ...commit, where: 'espaço' })) : []),
    ...taskCommits(paths.homeRepo, [paths.config.base], id).map((commit) => ({ ...commit, where: paths.config.base })),
    ...(existsSync(worktree) ? worktreeCommits(worktree, [`${paths.config.base}..HEAD`], id).map((commit) => ({ ...commit, where: `${key}/${id}` })) : []),
  ]
    .sort((a, b) => b.t - a.t)
    .filter((commit, index, all) => all.findIndex((other) => other.sha === commit.sha) === index)
    .slice(0, 60);
  return { ref: `${key}/${id}`, source: path.replace(home, '~'), md: text, acceptanceSummary: getSection(text, 'Resumo para aceite'), evidence, research, reviews: reviews(text), closure: closure(text), gates: gates(text), commits };
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.zip': 'application/zip',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
};

/** Streams a file, honoring a byte Range so videos can seek. */
function sendFile(request, response, path) {
  const { size } = statSync(path);
  const type = TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';
  const range = request.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      response.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    response.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes' });
    createReadStream(path, { start, end }).pipe(response);
    return;
  }
  response.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes' });
  createReadStream(path).pipe(response);
}

const json = (response, status, body) => response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));

/**
 * The `ag ui` server: read-only, local only. The page polls nothing; the server recomputes the
 * summary every few seconds and tells open pages (SSE) when it changed. `projects` is the
 * portfolio or a function that reads it: read on every refresh and request, so a project added
 * while the server runs shows up (a broken edit keeps the last good portfolio).
 */
export function createUiServer({ projects: source, home, root, herdr, intervalMs = 3000, log = () => {} }) {
  const page = join(root, 'ui', 'index.html');
  const actionToken = randomBytes(32).toString('hex');
  const fileSecret = randomBytes(32);
  const tokenFor = (scope) => createHmac('sha256', fileSecret).update(scope).digest('hex');
  const validToken = (value, scope) => /^[a-f0-9]{64}$/.test(value ?? '') && timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(tokenFor(scope), 'hex'));
  const clients = new Set();
  let digest = '';
  let lastGood = typeof source === 'function' ? null : source;
  const portfolio = () => {
    if (typeof source !== 'function') return source;
    try {
      lastGood = source();
    } catch (error) {
      if (!lastGood) throw error;
      log(`! ag ui: portfólio inválido, mantendo o anterior: ${error.message}`);
    }
    return lastGood;
  };
  const refresh = () => {
    try {
      try { herdr.closeFinishedAgents?.(); } catch (error) { log(`! fechamento de abas: ${error.message}`); }
      const { generatedAt, ...stable } = buildSummary({ projects: portfolio(), home, herdr, tokenFor });
      const next = createHash('sha1').update(JSON.stringify(stable)).digest('hex');
      if (next !== digest) {
        digest = next;
        for (const client of clients) client.write(`event: changed\ndata: ${digest}\n\n`);
      }
    } catch (error) {
      log(`! ag ui: ${error.message}`);
    }
  };
  const timer = setInterval(refresh, intervalMs);
  timer.unref();

  const server = createServer(async (request, response) => {
    // Two origins on this machine only (anything else, like a DNS-rebinding page, is refused): the
    // board and its API on 127.0.0.1, the evidence on localhost. An evidence report's scripts then
    // run in another origin and cannot read the API.
    const host = (request.headers.host ?? '').replace(/:\d+$/, '');
    const port = (request.headers.host ?? '').match(/:(\d+)$/)?.[1] ?? '80';
    if (!['127.0.0.1', 'localhost'].includes(host)) return json(response, 403, { error: 'só localhost' });
    const url = new URL(request.url, 'http://localhost');
    const evidence = url.pathname.startsWith('/files/') || url.pathname.startsWith('/project-files/') || url.pathname.startsWith('/research-files/');
    if (evidence) response.setHeader('Referrer-Policy', 'no-referrer');
    if (evidence !== (host === 'localhost')) {
      if (request.method !== 'GET' || (!evidence && url.pathname !== '/')) return json(response, 403, { error: evidence ? 'evidência só em localhost' : 'quadro só em 127.0.0.1' });
      return response.writeHead(302, { Location: `http://${evidence ? 'localhost' : '127.0.0.1'}:${port}${url.pathname}${url.search}` }).end();
    }
    let parts;
    try {
      parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
      return json(response, 400, { error: 'caminho inválido' });
    }
    try {
      const projects = portfolio();
      if (url.pathname === '/' && request.method === 'GET') return response.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-store' }).end(readFileSync(page, 'utf8').replace('<html lang="pt-BR">', `<html lang="pt-BR"><meta name="ag-action-token" content="${actionToken}">`));
      if (url.pathname === '/api/action') {
        if (request.method !== 'POST' || request.headers.origin !== `http://127.0.0.1:${port}` || request.headers['x-ag-token'] !== actionToken || !/^application\/json\b/.test(request.headers['content-type'] ?? '')) return json(response, 403, { error: 'ação não autorizada' });
        let body = '';
        for await (const chunk of request) { body += chunk; if (body.length > 32768) return json(response, 413, { error: 'pedido grande demais' }); }
        let data;
        try { data = JSON.parse(body); } catch { return json(response, 400, { error: 'JSON inválido' }); }
        const { action, project, id, text } = data;
        if (!projects.projects[project] || !['new', 'audit', 'research', 'approve-plan', 'accept', 'reject', 'epic-start', 'sync-pr'].includes(action)) return json(response, 400, { error: 'ação ou projeto inválido' });
        if (['new', 'audit', 'research', 'reject'].includes(action) && (typeof text !== 'string' || !text.trim() || text.length > 12000)) return json(response, 400, { error: 'informe o pedido ou motivo' });
        if (['accept', 'reject', 'research', 'approve-plan', 'epic-start', 'sync-pr'].includes(action) && !/^T-\d{3,}$/.test(id ?? '')) return json(response, 400, { error: 'task inválida' });
        const lines = [];
        const common = { home, root, cwd: home, projects, agents: loadAgents(root, home), herdr, byHuman: true, log: (line) => lines.push(line) };
        let result;
        if (action === 'new' || action === 'audit') result = await newTask({ ...common, args: [project, action === 'audit' ? `Auditoria: ${text.trim()}\nTipo: investigação.` : text.trim()] });
        else if (action === 'research') result = await researchTask({ ...common, args: [`${project}/${id}`, text.trim()] });
        else if (action === 'epic-start') result = runTask({ ...common, args: [`${project}/${id}`], flags: new Set(), epicStart: true });
        else if (action === 'sync-pr') result = syncPr({ ...common, args: [`${project}/${id}`] });
        else if (action === 'approve-plan') {
          if (typeof data.expectedPlan !== 'string') return json(response, 400, { error: 'plano não informado' });
          result = await approvePlan({ ...common, args: [`${project}/${id}`], expectedPlan: data.expectedPlan });
        }
        else result = await acceptTask({ ...common, args: [`${project}/${id}`], flags: new Set(action === 'accept' ? ['--ok'] : []), values: action === 'reject' ? { '--reject': text.trim() } : {} });
        if (result === 0) {
          try {
            const leasePath = join(home, '.agent-setup', 'state', 'captain-lease.json');
            const lease = existsSync(leasePath) ? JSON.parse(readFileSync(leasePath, 'utf8')) : null;
            const captain = herdr.available() && herdr.agents().find((agent) => /^(idle|done)$/.test(agent.agent_status ?? '') && (lease ? herdr.socketPath?.() === lease.socket && agent.pane_id === lease.pane && agent.agent_session?.value === lease.session : /(^|[-_])captain($|[-_])/.test(agent.name ?? '')));
            if (captain) { herdr.prompt(captain.name ?? captain.pane_id, `Ação registrada no ag ui: ${action} em ${project}${id ? `/${id}` : ''}. Consulte ag board e os arquivos da task.`); lines.push('Captain avisado.'); }
            else lines.push('Captain não disponível; o resultado ficou registrado no ciclo.');
          } catch { lines.push('Não foi possível avisar o captain; o resultado ficou registrado no ciclo.'); }
        }
        return json(response, result === 0 ? 200 : 409, { result, message: lines.join('\n') });
      }
      if (url.pathname === '/api/summary') return json(response, 200, buildSummary({ projects, home, herdr, tokenFor }));
      if (url.pathname === '/api/view' && request.method === 'GET') {
        const key = url.searchParams.get('project'), category = url.searchParams.get('category'), name = url.searchParams.get('name');
        const folders = { decisions: 'decisions', audits: 'audits', evidence: 'evidence' };
        if (!projects.projects[key] || !name || name.split('/').some((part) => part.startsWith('.'))) return json(response, 404, { error: 'arquivo desconhecido' });
        let base;
        if (category === 'task' || category === 'research') {
          const id = url.searchParams.get('id'), origin = url.searchParams.get('origin');
          if (!/^T-\d{3,}$/.test(id ?? '') || (category === 'task' && !['worktree', 'arquivada'].includes(origin))) return json(response, 404, { error: 'arquivo desconhecido' });
          base = category === 'research' ? researchRoot(home, key, id) : evidenceRoots(home, key, id, projectPaths(projects, home, key).homeName)[origin];
          if (!listFiles(base).some((file) => file.path === name)) return json(response, 404, { error: 'arquivo desconhecido' });
        } else {
          if (!folders[category] || name !== name.split('/').pop()) return json(response, 404, { error: 'arquivo desconhecido' });
          base = join(projectPaths(projects, home, key).homeRepo, 'docs', folders[category]);
        }
        const path = resolve(base, name);
        if (!existsSync(path) || !existsSync(base) || !realpathSync(path).startsWith(`${realpathSync(base)}${sep}`) || !statSync(path).isFile() || !/\.(md|txt|json|ya?ml|sql|log|html?|csv|js|mjs|ts|tsx|css|sh|xml)$/i.test(name)) return json(response, 404, { error: 'arquivo indisponível' });
        if (statSync(path).size > 1048576) return json(response, 413, { error: 'arquivo maior que 1 MB' });
        const content = readFileSync(path, 'utf8');
        let pretty = content;
        if (/\.json$/i.test(name)) { try { pretty = JSON.stringify(JSON.parse(content), null, 2); } catch {} }
        return json(response, 200, { name, content: pretty });
      }
      if (parts[0] === 'api' && parts[1] === 'task' && parts.length === 4) {
        const [, , key, id] = parts;
        if (!projects.projects[key] || !/^T-\d{3,}$/.test(id)) return json(response, 404, { error: 'task desconhecida' });
        const detail = taskDetail({ projects, home, key, id, tokenFor });
        return detail ? json(response, 200, detail) : json(response, 404, { error: 'task desconhecida' });
      }
      if (url.pathname === '/events') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        response.write(`event: changed\ndata: ${digest}\n\n`);
        clients.add(response);
        request.on('close', () => clients.delete(response));
        return undefined;
      }
      if (parts[0] === 'project-files' && parts.length === 5) {
        const [, token, key, category, name] = parts;
        const folders = { decisions: 'decisions', audits: 'audits', evidence: 'evidence' };
        if (!validToken(token, `project/${key}`) || !projects.projects[key] || !folders[category] || name !== name.split('/').pop() || name.startsWith('.') || !/\.(png|jpe?g|webm|mp4)$/i.test(name)) return json(response, 404, { error: 'arquivo desconhecido' });
        const base = join(projectPaths(projects, home, key).homeRepo, 'docs', folders[category]);
        const path = join(base, name);
        if (!existsSync(path) || !realpathSync(path).startsWith(`${realpathSync(base)}${sep}`) || !statSync(path).isFile()) return json(response, 404, { error: 'não encontrado' });
        return sendFile(request, response, path);
      }
      if (parts[0] === 'research-files' && parts.length >= 5) {
        const [, token, key, id, ...rest] = parts;
        const name = rest.join('/');
        if (!validToken(token, `research/${key}/${id}`) || !projects.projects[key] || !/^T-\d{3,}$/.test(id) || !/\.(html?|png|jpe?g|webm|mp4)$/i.test(name)) return json(response, 404, { error: 'não encontrado' });
        const base = researchRoot(home, key, id), path = resolve(base, name);
        if (!existsSync(path) || !existsSync(base) || !listFiles(base).some((file) => file.path === name) || !realpathSync(path).startsWith(`${realpathSync(base)}${sep}`) || !statSync(path).isFile()) return json(response, 404, { error: 'não encontrado' });
        response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'");
        response.setHeader('X-Content-Type-Options', 'nosniff');
        return sendFile(request, response, path);
      }
      if (parts[0] === 'files' && parts.length >= 6) {
        const [, token, key, id, origin, ...rest] = parts;
        if (!validToken(token, `evidence/${key}/${id}/${origin}`) || !projects.projects[key] || !/^T-\d{3,}$/.test(id)) return json(response, 404, { error: 'não encontrado' });
        const base = evidenceRoots(home, key, id, projectPaths(projects, home, key).homeName)[origin];
        const path = base && resolve(base, rest.join('/'));
        // Contained by its real path too: a symlink inside the evidence never reaches elsewhere.
        const inside = path && existsSync(base) && existsSync(path) && realpathSync(path).startsWith(`${realpathSync(base)}${sep}`);
        if (!inside || !statSync(path).isFile()) return json(response, 404, { error: 'não encontrado' });
        response.setHeader('Referrer-Policy', 'no-referrer');
        if (/\.html?$/i.test(path)) response.setHeader('Content-Security-Policy', "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; form-action 'none'; base-uri 'none'");
        return sendFile(request, response, path);
      }
      return json(response, 404, { error: 'não encontrado' });
    } catch (error) {
      return json(response, 500, { error: error.message });
    }
  });
  server.on('close', () => clearInterval(timer));
  refresh();
  return server;
}
