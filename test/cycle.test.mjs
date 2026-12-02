import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { main } from '../lib/cli.mjs';
import { initSpace } from '../lib/space.mjs';
import { loadAgents, loadProjects, ROOT } from '../lib/config.mjs';
import { createUiServer, taskDetail } from '../lib/ui.mjs';
import { createHerdr } from '../lib/herdr.mjs';
import { recordEvidence } from './evidence.mjs';
import { parseReview, reviewersFor } from '../lib/review.mjs';
import { getSection, readTask, setOwnedBlock, setSection, updateField } from '../lib/task.mjs';
import { syncPr } from '../lib/commands/sync-pr.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const taskPath = 'docs/tasks/T-001.md';
const sourcePath = 'src/message.txt';

function fixture(t, { projectLimit = 3, globalLimit = 5, reviewer2 = false, autoMerge = null, accept = null, sneaky = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ag-cycle-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'setup');
  const repo = join(home, 'repo');
  const worktree = join(home, '.agent-setup', 'worktrees', 'demo', 'T-001', 'app');
  mkdirSync(join(root, 'templates'), { recursive: true });
  mkdirSync(join(repo, '.ag'), { recursive: true });
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(root, 'templates', 'task.md'), readFileSync(join(ROOT, 'templates', 'task.md')));
  writeFileSync(join(root, 'projects.yaml'), stringify({
    limits: { global: globalLimit },
    projects: { demo: { home: '~/repo', repos: { app: '~/repo' }, limit: projectLimit } },
  }));
  const review = `
    const { readFileSync } = require('node:fs');
    const approved = readFileSync('src/message.txt', 'utf8').trim() === 'boa tarde';
    const result = approved
      ? { verdict: 'aprovada', findings: [] }
      : { verdict: 'correções necessárias', findings: [{
          severity: 4, file: 'src/message.txt', line: 1, summary: 'Use boa tarde',
        }] };
    console.log('Revisei a saudação.\\n' + '\`\`\`json\\n' + JSON.stringify(result) + '\\n\`\`\`');
  `;
  writeFileSync(join(root, 'agents.yaml'), stringify({
    harnesses: {
      planner: { bin: 'planner', skills: '~/skills', instructions: { mode: 'link', path: '~/rules.md' } },
      fake: {
        bin: process.execPath, skills: '~/skills', instructions: { mode: 'link', path: '~/rules.md' },
        review: [process.execPath, '-e', review],
      },
      // Approves, but someone commits code in the worktree while it reviews.
      sneaky: {
        bin: process.execPath, skills: '~/skills', instructions: { mode: 'link', path: '~/rules.md' },
        review: [process.execPath, '-e', `require('node:fs').writeFileSync('src/extra.txt', 'x'); require('node:child_process').execSync('git add src/extra.txt && git commit -qm extra'); ${review}`],
      },
    },
    roles: {
      planner: { harness: 'planner' },
      implementer: { harness: 'planner' },
      reviewer: { harness: 'fake' },
      ...(reviewer2 ? { reviewer_2: { harness: sneaky ? 'sneaky' : 'fake', model: 'outro', focus: 'segurança e dados' } } : {}),
    },
    ...(autoMerge ? { auto_merge: autoMerge } : {}),
  }));
  writeFileSync(join(repo, '.ag', 'project.yaml'), stringify({
    tasks: 'docs/tasks',
    index: "grep -h '^Status:' docs/tasks/T-*.md > docs/tasks/INDEX.md",
    ...(accept ? { accept } : {}),
    change_types: { app: ['src/**'], ui: ['web/**'] },
    gates: [
      { name: 'saudação', run: "grep -Eq '^boa (noite|tarde)$' src/message.txt || { echo Saudação inválida; exit 1; }", when: ['app'] },
      { name: 'ui', run: 'exit 1', when: ['ui'] },
    ],
  }));
  writeFileSync(join(repo, '.gitignore'), '.ag/runs/\n');
  writeFileSync(join(repo, sourcePath), 'bom dia\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'ag cycle test');
  git(repo, 'config', 'user.email', 'ag-test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');

  const running = [];
  const prompts = [];
  const closed = [];
  const tabs = [];
  const open = [];
  const spaces = { worktree: 'demo-workspace' };
  const builtinCalls = [];
  const herdr = {
    available: () => true,
    agents: () => running,
    currentWorkspace: () => 'portfolio',
    projectWorkspace: (path) => (path === repo ? 'demo-home' : `unknown ${path}`),
    openTabs: () => open,
    createTab({ workspace, label }) { tabs.push({ workspace, label }); open.push({ workspace, label }); return { pane: 'plan-pane' }; },
    createWorktree({ repo, branch, base, path }) {
      git(repo, 'worktree', 'add', '-qb', branch, path, base);
      return { workspace: 'demo-workspace', pane: 'impl-pane' };
    },
    startAgent({ name }) { running.push({ name }); },
    prompt(name, text) { prompts.push({ name, text }); },
    worktreeWorkspace: () => spaces.worktree,
    runInPane() {},
    // Like Herdr: only tabs that are open in that workspace close.
    closeTabs({ workspace, label }) {
      const found = open.filter((tab) => tab.workspace === workspace && tab.label === label);
      for (const tab of found) {
        open.splice(open.indexOf(tab), 1);
        closed.push(label);
        tabs.push({ workspace, label, closed: true });
      }
      return found.length;
    },
    removeWorktree() { git(repo, 'worktree', 'remove', worktree); },
  };
  const builtin = (name) => {
    builtinCalls.push(name);
    return { status: 0, output: 'OK' };
  };
  initSpace({ root, home });
  const opened = [];
  const run = async (argv, cwd = repo) => {
    const lines = [];
    const code = await main(argv, { home, root, cwd, herdr, builtin, opener: (path) => opened.push(path), log: (line) => lines.push(line) });
    return { code, output: lines.join('\n') };
  };
  const pass = async (argv, cwd) => {
    const result = await run(argv, cwd);
    assert.equal(result.code, 0, result.output);
    return result.output;
  };
  const fail = async (argv, expected, cwd) => {
    const result = await run(argv, cwd);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, expected);
  };
  const draft = async () => pass(['new', 'Mensagem de boas-vindas']);
  const ready = () => updateField(join(repo, taskPath), 'Status', 'pronta');
  const start = async () => {
    await draft();
    ready();
    await pass(['run', 'T-001']);
  };
  const commitMessage = (message) => {
    writeFileSync(join(worktree, sourcePath), `${message}\n`);
    git(worktree, 'commit', '-qam', `message: ${message}`);
  };
  const task = () => readTask(join(worktree, taskPath));
  return { home, root, repo, worktree, herdr, running, prompts, closed, tabs, spaces, builtinCalls, opened, run, pass, fail, draft, ready, start, commitMessage, task };
}

test('cycle takes a task from new through failed checks and review to local merge', async (t) => {
  const f = fixture(t);
  const base = git(f.repo, 'rev-parse', 'HEAD');
  await f.start();
  assert.equal(f.task().status, 'implementando');
  assert.deepEqual(f.prompts.map(({ name }) => name), ['demo-t001-plan', 'demo-t001-impl']);

  f.commitMessage('oi');
  await f.fail(['check'], /saudação falhou[\s\S]*Saudação inválida/, f.worktree);
  assert.equal(f.task().status, 'implementando');
  assert.deepEqual(f.builtinCalls, []);
  assert.match(getSection(f.task().text, 'Evidência'), /segredos \| – não rodou/);

  f.commitMessage('boa noite');
  await f.pass(['check'], f.worktree);
  assert.equal(f.task().status, 'verificada');
  assert.deepEqual(f.builtinCalls, ['secrets', 'sast']);
  await f.fail(['review'], /fake \(reviewer\): correções necessárias/, f.worktree);
  assert.equal(f.task().status, 'implementando');
  assert.match(f.prompts.at(-1).text, /rodada 1.*pediu correções/);

  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  await f.pass(['review'], f.worktree);
  assert.equal(f.task().status, 'revisada');
  assert.match(getSection(f.task().text, 'Revisão'), /Rodada 1[^\n]*correções necessárias[\s\S]*Rodada 2[^\n]*aprovada/);
  const response = join(f.worktree, '.ag', 'runs', 'T-001', 'review', 'r2-reviewer.md');
  assert.equal(parseReview(readFileSync(response, 'utf8')).verdict, 'aprovada');
  await f.pass(['accept', '--ok'], f.worktree);
  assert.equal(f.task().status, 'aceite');

  await f.pass(['merge', 'demo/T-001']);
  assert.notEqual(git(f.repo, 'rev-parse', 'main'), base);
  assert.equal(git(f.repo, 'show', `main:${sourcePath}`), 'boa tarde');
  assert.equal(readTask(join(f.repo, taskPath)).status, 'concluída');
  assert.equal(existsSync(f.worktree), false);
  assert.equal(git(f.repo, 'branch', '--list', 'demo/T-001'), '');
  assert.equal(git(f.repo, 'status', '--porcelain'), '');
});

test('UI feedback and acceptance use the task lifecycle', async (t) => {
  const f = fixture(t);
  await f.start();
  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  await f.pass(['review'], f.worktree);
  mkdirSync(join(f.root, 'ui'));
  copyFileSync(join(ROOT, 'ui', 'index.html'), join(f.root, 'ui', 'index.html'));
  const server = createUiServer({ projects: loadProjects(f.root, f.home), home: f.home, root: f.root, herdr: f.herdr });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const html = await (await fetch(base)).text();
  const token = html.match(/name="ag-action-token" content="([a-f0-9]+)"/)[1];
  f.herdr.socketPath = () => 'socket-test';
  f.running.push({ pane_id: 'captain-pane', agent_session: { value: 'captain-session' }, agent_status: 'idle' });
  mkdirSync(join(f.home, '.agent-setup', 'state'), { recursive: true });
  writeFileSync(join(f.home, '.agent-setup', 'state', 'captain-lease.json'), JSON.stringify({ socket: 'socket-test', pane: 'captain-pane', session: 'captain-session' }));
  const action = (action, text) => fetch(`${base}/api/action`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', 'X-Ag-Token': token }, body: JSON.stringify({ action, text, project: 'demo', id: 'T-001' }) });
  assert.equal((await action('reject', 'ajustar texto')).status, 200);
  assert.ok(f.prompts.some((entry) => entry.name === 'captain-pane'));
  assert.equal(f.task().status, 'implementando');
  assert.match(f.task().text, /ajustar texto/);
  await f.pass(['check'], f.worktree);
  await f.pass(['review'], f.worktree);
  assert.equal((await action('accept')).status, 200);
  assert.equal(f.task().status, 'aceite');
});

test('UI only approves the exact high-risk plan the user saw', async (t) => {
  const f = fixture(t);
  await f.draft();
  const file = join(f.repo, taskPath);
  updateField(file, 'Risco', 'alto');
  writeFileSync(file, setSection(readFileSync(file, 'utf8'), 'Plano', '1. Verificar alteração.'));
  mkdirSync(join(f.root, 'ui'));
  copyFileSync(join(ROOT, 'ui', 'index.html'), join(f.root, 'ui', 'index.html'));
  const server = createUiServer({ projects: loadProjects(f.root, f.home), home: f.home, root: f.root, herdr: f.herdr });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (await (await fetch(base)).text()).match(/name="ag-action-token" content="([a-f0-9]+)"/)[1];
  const approve = (expectedPlan) => fetch(`${base}/api/action`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', 'X-Ag-Token': token }, body: JSON.stringify({ action: 'approve-plan', project: 'demo', id: 'T-001', expectedPlan }) });
  assert.equal((await approve('plano antigo')).status, 500);
  assert.equal((await approve('1. Verificar alteração.')).status, 200);
  f.ready();
  await f.pass(['run', 'T-001']);
});

test('check refuses a dirty worktree and review refuses commits after the last green check', async (t) => {
  const f = fixture(t);
  await f.start();
  writeFileSync(join(f.worktree, 'scratch.txt'), 'rascunho');
  await f.fail(['check'], /commite antes de checar[\s\S]*scratch.txt/, f.worktree);
  assert.deepEqual(f.builtinCalls, []);
  rmSync(join(f.worktree, 'scratch.txt'));
  f.commitMessage('boa noite');
  await f.pass(['check'], f.worktree);
  f.commitMessage('boa tarde');
  await f.fail(['review'], /código commitado depois do último check verde/, f.worktree);
  assert.equal(f.task().status, 'verificada');
  assert.equal(getSection(f.task().text, 'Revisão'), '');
});

test('a third review attempt blocks for a decision after two rounds of corrections', async (t) => {
  const f = fixture(t);
  await f.start();
  for (const message of ['boa noite', 'boa noite\n']) {
    f.commitMessage(message);
    await f.pass(['check'], f.worktree);
    await f.fail(['review'], /correções necessárias/, f.worktree);
  }
  await f.pass(['check'], f.worktree);
  await f.fail(['review'], /bloqueada: 2 rodadas sem aprovação/, f.worktree);
  assert.equal(f.task().status, 'bloqueada');
  assert.match(getSection(f.task().text, 'Pendências'), /Decisão: 2 rodadas.*recomendação: repensar/);
  assert.doesNotMatch(getSection(f.task().text, 'Revisão'), /Rodada 3/);
});

test('run requires a ready task and respects project and machine limits', async (t) => {
  const f = fixture(t, { projectLimit: 1, globalLimit: 2 });
  await f.draft();
  await f.fail(['run', 'T-001'], /está "rascunho"/);
  f.ready();
  f.running.push({ name: 'demo-t101-impl' });
  await f.fail(['run', 'T-001'], /sem vaga: demo 1\/1, máquina 1\/2/);
  f.running.splice(0, f.running.length, { name: 'other-t100-impl' }, { name: 'other-t101-impl' });
  await f.fail(['run', 'T-001'], /sem vaga: demo 0\/1, máquina 2\/2/);
  assert.equal(existsSync(f.worktree), false);
  assert.equal(git(f.repo, 'branch', '--list', 'demo/T-001'), '');
});

test('run directs epics to their child tasks even with --force', async (t) => {
  const f = fixture(t);
  await f.draft();
  f.ready();
  updateField(join(f.repo, taskPath), 'Tamanho', 'G');
  const base = git(f.repo, 'rev-parse', 'HEAD');

  await f.fail(['run', 'T-001'], /épico: rode as tasks filhas/);
  await f.fail(['run', 'T-001', '--force'], /épico: rode as tasks filhas/);

  assert.equal(existsSync(f.worktree), false);
  assert.equal(git(f.repo, 'branch', '--list', 'demo/T-001'), '');
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), base);
  assert.deepEqual(f.running.map(({ name }) => name), ['demo-t001-plan']);
});

test('run commits just the selected task and its index, preserving other pending edits', async (t) => {
  const f = fixture(t);
  await f.draft();
  const other = 'docs/tasks/T-002.md';
  const notes = 'docs/tasks/notes.md';
  writeFileSync(join(f.repo, other), '# Outra task\n\nStatus: rascunho\n');
  git(f.repo, 'add', other);
  git(f.repo, 'commit', '-qm', 'add second task', '--', other);
  updateField(join(f.repo, other), 'Status', 'bloqueada');
  git(f.repo, 'add', other);
  writeFileSync(join(f.repo, notes), 'nota da equipe\n');
  f.ready();
  await f.pass(['run', 'T-001']);
  assert.deepEqual(git(f.repo, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').split('\n'), [
    'docs/tasks/INDEX.md', taskPath,
  ]);
  assert.equal(git(f.repo, 'diff', '--cached', '--name-only'), other);
  assert.equal(git(f.repo, 'ls-files', '--others', '--exclude-standard'), notes);
  assert.equal(readTask(join(f.repo, other)).status, 'bloqueada');
});

test('reviewersFor adds the second reviewer for either high risk or size G', () => {
  const agents = loadAgents(ROOT);
  const roles = (risk, size) => reviewersFor({ risk, size }, agents).map(({ role }) => role);
  assert.deepEqual(roles('baixo', 'M'), ['reviewer']);
  assert.deepEqual(roles('alto', 'M'), ['reviewer', 'reviewer_2']);
  assert.deepEqual(roles('baixo', 'G'), ['reviewer', 'reviewer_2']);
});

test('parseReview reads a fenced verdict after prose and returns null without JSON', () => {
  const text = 'A análise terminou.\n\`\`\`json\n{"verdict":"Aprovada","findings":[],"summary":"Tudo certo"}\n\`\`\`';
  assert.deepEqual(parseReview(text), { verdict: 'aprovada', findings: [], summary: 'Tudo certo' });
  assert.equal(parseReview('A análise terminou.'), null);
});

test('setOwnedBlock replaces its own text literally and is idempotent', () => {
  const original = '# Task\n\n## Evidência\n\nEvidência manual.\n\n## Revisão\n\nSem revisão.\n';
  const first = setOwnedBlock(original, 'Evidência', 'gates', 'check vermelho');
  const green = 'check verde com $& na saída';
  const updated = setOwnedBlock(first, 'Evidência', 'gates', green);
  assert.equal(updated, setOwnedBlock(updated, 'Evidência', 'gates', green));
  assert.match(updated, /check verde com \$& na saída/);
  assert.doesNotMatch(updated, /check vermelho/);
  assert.match(updated, /Evidência manual/);
  assert.equal(getSection(updated, 'Revisão'), 'Sem revisão.');
});

test('clean lists leftovers and removes them only with --apply, never unmerged work', async (t) => {
  const f = fixture(t);
  await f.start();
  f.commitMessage('boa noite');
  // The task was concluded on main but its worktree stayed (a merge interrupted by hand).
  updateField(join(f.repo, taskPath), 'Status', 'concluída');
  git(f.repo, 'commit', '-qam', 'docs: concluded elsewhere');
  const home = join(f.worktree, '..', '..', '..', '..', '..');
  mkdirSync(join(home, '.agent-setup', 'locks', 'demo-merge'), { recursive: true });
  writeFileSync(join(home, '.agent-setup', 'locks', 'demo-merge', 'pid'), '999999');
  mkdirSync(join(home, '.agent-setup', 'locks', 'new-lock'));
  mkdirSync(join(home, '.agent-setup', 'locks', 'demo-merge.recovery'));

  const listed = await f.pass(['clean']);
  assert.match(listed, /worktree demo\/T-001 \(app, task concluída\)/);
  assert.match(listed, /lock demo-merge/);
  assert.ok(existsSync(f.worktree));

  // An incomplete acquisition or recovery can still be active, so clean must not delete it.
  rmSync(join(home, '.agent-setup', 'locks', 'demo-merge.recovery'), { recursive: true });

  await f.pass(['clean', '--apply']);
  assert.equal(existsSync(f.worktree), false);
  assert.equal(existsSync(join(home, '.agent-setup', 'locks', 'demo-merge')), false);
  assert.equal(existsSync(join(home, '.agent-setup', 'locks', 'new-lock')), true);
  // The branch holds a commit main never got, so git branch -d keeps it.
  assert.equal(git(f.repo, 'branch', '--list', 'demo/T-001'), 'demo/T-001');
});

test('gates leave evidence per change type; criteria without it stay not verified; accept opens it, merge archives it', async (t) => {
  const f = fixture(t);
  // The project's gate writes UI evidence the way a browser suite would.
  writeFileSync(join(f.repo, '.ag', 'project.yaml'), stringify({
    tasks: 'docs/tasks',
    change_types: { app: ['src/**'] },
    gates: [{
      name: 'jornada',
      when: ['app'],
      run: 'mkdir -p "$AG_EVIDENCE_DIR/ui/report" && printf "Jornada da saudação: 1 spec, desktop e celular\\n" > "$AG_EVIDENCE_DIR/ui/summary.md" && touch "$AG_EVIDENCE_DIR/ui/inicio.png" "$AG_EVIDENCE_DIR/ui/jornada.webm" "$AG_EVIDENCE_DIR/ui/report/index.html" && test "$AG_TASK" = T-001 && test "$AG_CHANGE_TYPES" = app',
    }],
  }));
  git(f.repo, 'commit', '-qam', 'adapter: journey gate');
  await f.draft();
  const file = join(f.repo, taskPath);
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^- \[ \] A1 .*$/m, '- [ ] A1 — saudação na tela · evidência: browser\n- [ ] A2 — saudação gravada · evidência: banco'));
  f.ready();
  await f.pass(['run', 'T-001']);
  f.commitMessage('boa tarde');
  await f.pass(['check', 'T-001']);
  const evidence = getSection(f.task().text, 'Evidência');
  assert.match(evidence, /\| A1 \| UI \| UI \|/);
  assert.match(evidence, /\| A2 \| banco \| — · \*\*não verificado: banco\*\* \|/);
  assert.match(evidence, /relatório `\.ag\/runs\/T-001\/evidence\/ui\/report\/index\.html` · 1 vídeo\(s\) · 1 captura\(s\)/);
  assert.match(evidence, /Jornada da saudação: 1 spec, desktop e celular/);

  await f.pass(['review', 'T-001']);
  await f.pass(['accept', 'T-001']);
  assert.deepEqual(f.opened, [join(f.worktree, '.ag', 'runs', 'T-001', 'evidence', 'ui', 'report', 'index.html')]);
  await f.pass(['accept', 'T-001', '--ok']);
  await f.pass(['merge', 'T-001']);
  assert.ok(existsSync(join(f.home, '.agent-setup', 'evidence', 'demo', 'T-001', 'evidence', 'ui', 'jornada.webm')));
});

test('an unverifiable review goes back to the implementer with the reason; only a missing verdict reaches the human', async () => {
  const { decide } = await import('../lib/review.mjs');
  const reviewer = { harness: 'codex', role: 'reviewer' };
  const unverifiable = decide([{ reviewer, logRel: 'r1.log', review: { verdict: 'não verificável', findings: [], summary: 'A2 só no relato' } }]);
  assert.equal(unverifiable.status, 'implementando');
  assert.deepEqual(unverifiable.pendencias, []);
  assert.deepEqual(unverifiable.unverified, ['codex: A2 só no relato']);
  const silent = decide([{ reviewer, logRel: 'r1.log', review: null }]);
  assert.equal(silent.status, 'bloqueada');
  assert.match(silent.pendencias[0], /não devolveu veredito/);
});

test('review --extra authorizes one more round over the delta after the rounds run out', async (t) => {
  const f = fixture(t);
  await f.start();
  for (const message of ['boa noite', 'boa noite\n']) {
    f.commitMessage(message);
    await f.pass(['check'], f.worktree);
    await f.fail(['review'], /correções necessárias/, f.worktree);
  }
  await f.pass(['check'], f.worktree);
  await f.fail(['review'], /bloqueada: 2 rodadas/, f.worktree);
  const pending = () => getSection(f.task().text, 'Pendências');
  assert.match(pending(), /ag review demo\/T-001 --extra/);

  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  await f.pass(['review', '--extra'], f.worktree);
  assert.equal(f.task().status, 'revisada');
  assert.match(getSection(f.task().text, 'Revisão'), /Rodada 3[^\n]*aprovada/);
  assert.match(pending(), /Decidido: rodada extra de revisão autorizada/);
  assert.doesNotMatch(pending(), /Decisão: 2 rodadas/);
});

test('review --extra is refused while rounds remain', async (t) => {
  const f = fixture(t);
  await f.start();
  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  await f.fail(['review', '--extra'], /ainda há rodada disponível \(1 de 2\)/, f.worktree);
});

test('a green check on the accepted code keeps the acceptance after a rebase; new code or a refusal does not', async (t) => {
  const f = fixture(t, { accept: 'echo app no ar' });
  await f.start();
  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  await f.pass(['review'], f.worktree);
  await f.pass(['accept'], f.worktree);
  await f.pass(['accept', '--ok'], f.worktree);
  assert.deepEqual(f.closed, ['T-001 aceite']);
  assert.match(getSection(f.task().text, 'Evidência'), /\*\*Aceite\*\* do usuário em \S+ \(patch `[0-9a-f]{12}`\)/);

  // The base moves on an unrelated file; the task rebases cleanly and its check stays accepted.
  writeFileSync(join(f.repo, 'README.md'), 'outra task\n');
  git(f.repo, 'add', 'README.md');
  git(f.repo, 'commit', '-qm', 'other work');
  git(f.worktree, 'rebase', '-q', 'main');
  const kept = await f.pass(['check'], f.worktree);
  assert.match(kept, /aceite mantido/);
  assert.equal(f.task().status, 'aceite');

  f.commitMessage('boa noite');
  await f.pass(['check'], f.worktree);
  assert.equal(f.task().status, 'verificada');

  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  assert.equal(f.task().status, 'aceite');
  await f.pass(['accept'], f.worktree);
  await f.pass(['accept', '--reject', 'texto errado'], f.worktree);
  assert.deepEqual(f.closed, ['T-001 aceite', 'T-001 aceite']);
  await f.pass(['check'], f.worktree);
  assert.equal(f.task().status, 'verificada');
});

test('accept refuses code changed after the last review', async (t) => {
  const f = fixture(t);
  await f.start();
  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  await f.pass(['review'], f.worktree);
  f.commitMessage('boa noite');
  await f.fail(['accept', '--ok'], /mudou.*revisão|rode ag check/i, f.worktree);
  assert.equal(f.task().status, 'revisada');
});

test('the acceptance tab opens and closes in the task worktree space, else in the project space, never the caller\'s', async (t) => {
  const f = fixture(t, { accept: 'echo app no ar' });
  await f.start();
  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  await f.pass(['review'], f.worktree);
  f.tabs.length = 0;
  await f.pass(['accept'], f.worktree);
  await f.pass(['accept', '--ok'], f.worktree);
  // The worktree space is closed (its tabs go with it): the app opens in the project space…
  f.spaces.worktree = null;
  f.herdr.openTabs().length = 0;
  await f.pass(['accept'], f.worktree);
  // …and --ok still finds it there after the worktree space reopens.
  f.spaces.worktree = 'demo-workspace';
  await f.pass(['accept', '--ok'], f.worktree);
  assert.deepEqual(f.tabs, [
    { workspace: 'demo-workspace', label: 'T-001 aceite' },
    { workspace: 'demo-workspace', label: 'T-001 aceite', closed: true },
    { workspace: 'demo-home', label: 'T-001 aceite' },
    { workspace: 'demo-home', label: 'T-001 aceite', closed: true },
  ]);
  assert.equal(f.herdr.openTabs().length, 0, 'no acceptance app left running');
  recordEvidence('integration', 'ag accept (Herdr falso, caller no space "portfolio"): aba de aceite aberta no space da worktree da task; com ele fechado, --ok fecha e a nova aba abre no space do projeto (demo-home), nunca no de quem rodou.');
});

test('ag new keeps the whole request in the task, not only the title', async (t) => {
  const f = fixture(t);
  const request = `${'Bugs do ag ui e guia atualizado. '.repeat(4)}\n(1) Drawer duplicado: reproduzir no navegador.\n\n(2) Revisões enganosas.`;
  await f.pass(['new', request]);
  const task = readTask(join(f.repo, taskPath));
  assert.match(task.text, /^# T-001 — Bugs do ag ui/m);
  assert.match(getSection(task.text, 'Objetivo'), /^Pedido \(ag new, \d{4}-\d{2}-\d{2}\):\n\n> (Bugs do ag ui e guia atualizado\.\s?){4}\n> \(1\) Drawer duplicado: reproduzir no navegador\.\n>\n> \(2\) Revisões enganosas\.\n/);
});

/**
 * A Herdr that answers like the real CLI: the caller's space (example-app), a task worktree, a space
 * named like the project with no pane on its checkout (someone else's) and, if open, the
 * project's own. Spaces and tabs it creates get panes with random terminals and no worktree
 * metadata, as in Herdr.
 */
function fakeHerdrCli({ home, repo, projectOpen }) {
  const calls = [];
  const space = (id, label, path, linked = false) => ({ workspace_id: id, label, worktree: { checkout_path: path, is_linked_worktree: linked } });
  const workspaces = [space('w3', 'example-app', '/elsewhere/example-app'), space('wA', 'demo T-009', `${repo}-worktree`, true), space('wL', 'repo T-001', repo, true), { workspace_id: 'wX', label: 'repo' }];
  const panes = { wX: [{ cwd: '/elsewhere/repo', terminal_id: 'term_x' }] };
  if (projectOpen) workspaces.push(space('w4', 'repo', repo));
  let created = 0;
  let terminals = 0;
  const exec = (args) => {
    calls.push(args);
    const ok = (result) => JSON.stringify({ result });
    const value = (flag) => args[args.indexOf(flag) + 1];
    if (args[0] === 'workspace' && args[1] === 'list') return ok({ workspaces });
    if (args[0] === 'workspace' && args[1] === 'create') {
      created += 1;
      terminals += 1;
      const id = `wNew${created}`;
      workspaces.push({ workspace_id: id, label: value('--label') });
      panes[id] = [{ cwd: value('--cwd'), terminal_id: `term_${terminals}` }];
      return ok({ workspace: { workspace_id: id }, root_pane: { pane_id: `${id}:p1`, terminal_id: `term_${terminals}` } });
    }
    if (args[0] === 'tab' && args[1] === 'create') {
      terminals += 1;
      (panes[value('--workspace')] ??= []).push({ cwd: value('--cwd'), terminal_id: `term_${terminals}` });
      return ok({ root_pane: { pane_id: 'plan-pane', terminal_id: `term_${terminals}` } });
    }
    if (args[0] === 'pane' && args[1] === 'list') return ok({ panes: panes[args[3]] ?? [] });
    return ok({});
  };
  return { calls, workspaces, panes, herdr: createHerdr({ exec, env: { HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'w3' }, home }) };
}

test('ag new opens the planner tab in the project space, creating it unfocused once when closed', async (t) => {
  const spaceCalls = (calls) => calls.filter(([what]) => what === 'workspace' || what === 'tab');
  const planner = (space, f, number) => ['tab', 'create', '--workspace', space, '--cwd', f.repo, '--label', `demo T-${number} plano`, '--no-focus'];
  const newTask = (f, herdr) => main(['new', 'demo', 'Mensagem de boas-vindas'], { home: f.home, root: f.root, cwd: '/elsewhere/example-app', herdr, log: () => {} });

  const open = fixture(t);
  const withSpace = fakeHerdrCli({ home: open.home, repo: open.repo, projectOpen: true });
  assert.equal(await newTask(open, withSpace.herdr), 0);
  assert.deepEqual(spaceCalls(withSpace.calls), [['workspace', 'list'], planner('w4', open, '001')]);

  // Closed: created once (never the look-alike "repo" space) and found again, even renamed.
  const closed = fixture(t);
  const without = fakeHerdrCli({ home: closed.home, repo: closed.repo, projectOpen: false });
  assert.equal(await newTask(closed, without.herdr), 0);
  without.workspaces.find((entry) => entry.workspace_id === 'wNew1').label = 'renomeado';
  assert.equal(await newTask(closed, without.herdr), 0);
  assert.deepEqual(spaceCalls(without.calls), [
    ['workspace', 'list'],
    ['workspace', 'create', '--cwd', closed.repo, '--label', 'repo', '--no-focus'],
    planner('wNew1', closed, '001'),
    ['workspace', 'list'],
    planner('wNew1', closed, '002'),
  ]);
  const { herdr } = without;
  const space = () => herdr.projectWorkspace(closed.repo, { create: false });
  assert.equal(space(), 'wNew1', 'a renamed space is still the project\'s');

  // An acceptance app opens there; the root and planner tabs close: the app still identifies it.
  herdr.createTab({ workspace: 'wNew1', cwd: closed.worktree, label: 'T-001 aceite' });
  without.panes.wNew1 = without.panes.wNew1.filter((pane) => pane.cwd === closed.worktree);
  assert.equal(space(), 'wNew1', 'the acceptance tab keeps the space found, so --ok closes it');

  // The record is lost: a space with a pane on the checkout is adopted instead of opening another.
  rmSync(join(closed.home, '.agent-setup', 'state', 'herdr-spaces'), { recursive: true });
  without.panes.wNew1.push({ cwd: closed.repo, terminal_id: 'term_shell' });
  assert.equal(space(), 'wNew1');

  // Nothing of the project left there: a new one is created.
  without.panes.wNew1 = [{ cwd: '/elsewhere', terminal_id: 'term_other' }];
  rmSync(join(closed.home, '.agent-setup', 'state', 'herdr-spaces'), { recursive: true });
  assert.equal(space(), null);
  assert.equal(herdr.projectWorkspace(closed.repo), 'wNew2');

  // Two projects keep their own records (one file each, written under that repo's lock).
  const other = join(closed.home, 'outro-repo');
  const otherSpace = herdr.projectWorkspace(other);
  assert.deepEqual([space(), herdr.projectWorkspace(other, { create: false })], ['wNew2', otherSpace]);
  recordEvidence('integration', `ag new rodado de outro space (HERDR_WORKSPACE_ID=w3, example-app), exec falso do Herdr: com o space do projeto aberto, a aba do planejador abre nele (w4); fechado, ele é criado uma vez sem foco (nunca o space homônimo "repo" de outro dono) e reencontrado mesmo renomeado, com só a aba de aceite aberta, ou pelo pane no checkout se o registro se perder. Comandos Herdr:\n\n${spaceCalls(without.calls).slice(0, 5).map((args) => `- \`herdr ${args.join(' ')}\``).join('\n')}`);
});

test('check runs the adapter as the task changed it in its worktree', async (t) => {
  const f = fixture(t);
  await f.start();
  const adapter = join(f.worktree, '.ag', 'project.yaml');
  writeFileSync(adapter, readFileSync(adapter, 'utf8').replace('gates:\n', "gates:\n  - name: novo\n    run: echo gate novo da worktree; exit 1\n"));
  git(f.worktree, 'commit', '-qam', 'adapter: new gate');
  f.commitMessage('boa tarde');
  await f.fail(['check'], /novo falhou[\s\S]*gate novo da worktree/, f.worktree);
});

const AUTO = { risco: ['baixo'], tamanho: ['P', 'M'], never_types: ['db'] };
// A criterion whose proof is the gate itself (no evidence type to collect).
const plainCriterion = (file) => writeFileSync(file, readFileSync(file, 'utf8').replace(/^- \[ \] A1 .*$/m, '- [ ] A1 — saudação de boa tarde'));

test('a task marked for automatic acceptance merges itself when both reviewers approve', async (t) => {
  const f = fixture(t, { reviewer2: true, autoMerge: AUTO });
  await f.draft();
  plainCriterion(join(f.repo, taskPath));
  updateField(join(f.repo, taskPath), 'Aceite', 'automático');
  f.ready();
  await f.pass(['run', 'T-001']);
  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  const output = await f.pass(['review'], f.worktree);
  assert.match(output, /fake outro \(reviewer_2\)/);
  assert.match(output, /aceite automático/);
  const main = readTask(join(f.repo, taskPath));
  assert.equal(main.status, 'concluída');
  assert.match(getSection(main.text, 'Evidência'), /\*\*Aceite\*\* automático em \S+Z: gates verdes e 2 revisores/);
  assert.match(getSection(main.text, 'Evidência'), /\*\*Merge\*\* automático em \S+Z: app `[0-9a-f]+\.\.[0-9a-f]+`/);
  assert.equal(git(f.repo, 'show', `main:${sourcePath}`), 'boa tarde');
  assert.equal(existsSync(f.worktree), false);
  assert.match(await f.pass(['board']), /Auto-mergeadas \(24h\)[\s\S]*demo\/T-001 .*app `/);
});

test('automatic acceptance falls back to the human outside the policy', async (t) => {
  const f = fixture(t, { reviewer2: true, autoMerge: AUTO });
  await f.draft();
  plainCriterion(join(f.repo, taskPath));
  updateField(join(f.repo, taskPath), 'Aceite', 'automático');
  updateField(join(f.repo, taskPath), 'Risco', 'alto (auth)');
  f.ready();
  const file = join(f.repo, taskPath);
  writeFileSync(file, setSection(readFileSync(file, 'utf8'), 'Plano', '1. Corrigir e verificar.'));
  await f.fail(['run', 'T-001'], /plano de alto risco precisa de aprovação/);
  await f.pass(['approve-plan', 'T-001']);
  writeFileSync(file, setSection(readFileSync(file, 'utf8'), 'Plano', '1. Plano modificado.'));
  await f.fail(['run', 'T-001', '--force'], /plano de alto risco precisa de aprovação/);
  await f.pass(['approve-plan', 'T-001']);
  await f.pass(['run', 'T-001']);
  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  assert.match(await f.pass(['review'], f.worktree), /aceite automático não se aplica \(risco alto\): o aceite é seu/);
  assert.equal(f.task().status, 'revisada');
});

test('high-risk tasks may run without an optional plan', async (t) => {
  const f = fixture(t);
  await f.draft();
  updateField(join(f.repo, taskPath), 'Risco', 'alto (auth)');
  f.ready();
  await f.pass(['run', 'T-001']);
  assert.equal(f.task().status, 'implementando');
});

test('autoMergeBlockers names every reason a task still needs the human', async () => {
  const { autoMergeBlockers } = await import('../lib/review.mjs');
  const policy = { risco: ['baixo'], tamanho: ['P', 'M'], neverTypes: ['db'] };
  const approved = { review: { verdict: 'aprovada', findings: [] } };
  const task = (extra = '') => ({ risk: 'baixo', size: 'M', text: `# T\n\nStatus: revisada\n${extra}\n## Evidência\n\n| A1 | UI | UI |\n` });
  assert.deepEqual(autoMergeBlockers({ task: task(), types: ['app'], results: [approved, approved], policy }), []);
  assert.deepEqual(autoMergeBlockers({ task: task(), types: ['db'], results: [approved], policy }), ['mudança de db', 'só um revisor']);
  const finding = { review: { verdict: 'aprovada', findings: [{ severity: 2 }] } };
  assert.deepEqual(autoMergeBlockers({ task: { ...task('Tipo: investigação\n'), size: 'G' }, types: [], results: [approved, finding], policy }), ['tamanho G', 'investigação', 'revisor sem aprovação limpa']);
  const unverified = { ...task(), text: '# T\n\n## Evidência\n\n| A2 | banco | — · **não verificado: banco** |\n' };
  assert.deepEqual(autoMergeBlockers({ task: unverified, types: [], results: [approved, approved], policy }), ['critério sem evidência']);
  const added = { ...task(), text: '# T\n\n## Critérios de aceite\n\n- [ ] A1 — x\n- [ ] A2 — novo · evidência: browser\n\n## Evidência\n\n| A1 | — | — |\n' };
  assert.deepEqual(autoMergeBlockers({ task: added, types: [], results: [approved, approved], policy }), ['critério novo depois do último check']);
});

test('an investigation is checked for its report and for touching no code, keeping its own evidence', async (t) => {
  const f = fixture(t);
  await f.draft();
  updateField(join(f.repo, taskPath), 'Tipo', 'investigação');
  f.ready();
  await f.pass(['run', 'T-001']);
  f.commitMessage('boa tarde');
  await f.fail(['check'], /✗ relatório\n✗ sem código[\s\S]*relatório falhou\nescreva a seção "## Relatório"/, f.worktree);
  const file = join(f.worktree, taskPath);
  writeFileSync(file, `${readFileSync(file, 'utf8').trimEnd()}\n\n## Relatório\n\nCausa: o texto vem fixo do arquivo de mensagens.\n`);
  git(f.worktree, 'commit', '-qam', 'docs: relatório');
  await f.fail(['check'], /sem código falhou\ninvestigação não muda código; tire do commit: src\/message.txt/, f.worktree);
  f.commitMessage('bom dia');
  const repro = join(f.worktree, '.ag', 'runs', 'T-001', 'evidence', 'investigação');
  mkdirSync(repro, { recursive: true });
  writeFileSync(join(repro, 'summary.md'), 'repro: grep na mensagem\n');
  await f.pass(['check'], f.worktree);
  assert.equal(f.task().status, 'verificada');
  assert.deepEqual(f.builtinCalls, []);
  assert.ok(existsSync(join(repro, 'summary.md')));
  const evidence = getSection(f.task().text, 'Evidência');
  assert.match(evidence, /\| relatório \| ✓[\s\S]*\| sem código \| ✓/);
  assert.match(evidence, /\*\*investigação\*\*\n\nrepro: grep na mensagem/);
});


// A work or open-source repo: no task and no adapter may be committed there, delivery is a PR.
function externalFixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'ag-external-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'setup');
  const repo = join(home, 'repo');
  const origin = join(home, 'origin.git');
  mkdirSync(join(root, 'templates'), { recursive: true });
  mkdirSync(join(home, 'adapters'), { recursive: true });
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(root, 'templates', 'task.md'), readFileSync(join(ROOT, 'templates', 'task.md')));
  writeFileSync(join(root, 'projects.yaml'), stringify({ projects: { work: { home: '~/repo', repos: { app: '~/repo' }, adapter: '~/adapters/work.yaml' } } }));
  const approve = `console.log('\`\`\`json\\n' + JSON.stringify({ verdict: 'aprovada', findings: [], summary: 'saudação certa' }) + '\\n\`\`\`')`;
  writeFileSync(join(root, 'agents.yaml'), stringify({
    harnesses: { fake: { bin: process.execPath, skills: '~/s', instructions: { mode: 'link', path: '~/r.md' }, review: [process.execPath, '-e', approve] } },
    roles: { planner: { harness: 'fake' }, implementer: { harness: 'fake' }, reviewer: { harness: 'fake' } },
  }));
  writeFileSync(join(home, 'adapters', 'work.yaml'), stringify({
    tasks_store: 'external', mode: 'pr', change_types: { app: ['src/**'] },
    gates: [{ name: 'saudação', run: "grep -q '^boa tarde$' src/message.txt", when: ['app'] }],
  }));
  writeFileSync(join(repo, sourcePath), 'bom dia\n');
  git(home, 'init', '-q', '--bare', '-b', 'main', origin);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  const space = initSpace({ root, home });
  git(space, 'config', 'user.name', 't');
  git(space, 'config', 'user.email', 't@example.invalid');
  git(space, 'config', 'commit.gpgsign', 'false');
  const herdr = { available: () => false };
  const run = async (argv, cwd = repo) => {
    const lines = [];
    const code = await main(argv, { home, root, cwd, herdr, builtin: () => ({ status: 0, output: 'OK' }), log: (line) => lines.push(line) });
    return { code, output: lines.join('\n') };
  };
  return { home, root, repo, origin, run, worktree: join(home, '.agent-setup', 'worktrees', 'work', 'T-001', 'app'), file: join(home, '.agent-setup', 'tasks', 'work', 'T-001.md') };
}

test('external tasks go from new to a prepared PR without a task file or adapter ever reaching git', async (t) => {
  const f = externalFixture(t);
  const bin = join(f.home, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nprintf "PR de teste\\n"\n', { mode: 0o755 });
  const previousPath = process.env.PATH; process.env.PATH = `${bin}:${previousPath}`;
  t.after(() => { process.env.PATH = previousPath; });
  const pass = async (argv, cwd) => {
    const result = await f.run(argv, cwd);
    assert.equal(result.code, 0, result.output);
    return result.output;
  };
  await pass(['new', 'Mensagem de boas-vindas']);
  assert.ok(existsSync(f.file));
  updateField(f.file, 'Ticket', 'JIRA-42');
  updateField(f.file, 'Status', 'pronta');
  writeFileSync(join(f.repo, 'rascunho.txt'), 'meu\n');
  git(f.repo, 'add', 'rascunho.txt');
  git(f.repo, 'commit', '-qm', 'local, nunca publicado');
  await pass(['run', 'T-001']);
  assert.match(readFileSync(f.file, 'utf8'), /Status: implementando[\s\S]*Iniciada: \d{4}-\d\d-\d\dT\d\d:\d\dZ|Iniciada: \d{4}-\d\d-\d\dT\d\d:\d\dZ[\s\S]*Status: implementando/);
  assert.match(await pass(['board']), /work {2}rodando/);

  writeFileSync(join(f.worktree, sourcePath), 'boa tarde\n');
  git(f.worktree, 'commit', '-qam', 'JIRA-42: boa tarde');
  await pass(['check'], f.worktree);
  assert.equal(git(f.worktree, 'status', '--porcelain'), '', 'the evidence folder stays out of git via the local exclude');
  await pass(['review'], f.worktree);
  await pass(['accept', '--ok'], f.worktree);

  // Someone else lands work on the shared base meanwhile (from their own clone).
  const teammate = join(f.home, 'teammate');
  git(f.home, 'clone', '-q', f.origin, teammate);
  writeFileSync(join(teammate, 'README.md'), 'outro\n');
  git(teammate, 'add', 'README.md');
  git(teammate, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'other');
  git(teammate, 'push', '-q', 'origin', 'main');

  const prepared = await pass(['merge', 'T-001'], f.worktree);
  assert.match(prepared, /pronta para PR[\s\S]*git -C \S+ push -u origin work\/T-001[\s\S]*gh pr create --head work\/T-001 --base main --title "JIRA-42: Mensagem de boas-vindas"/);
  assert.equal(readTask(f.file).status, 'aceite', 'a prepared PR is not delivered yet');
  assert.match(getSection(readFileSync(f.file, 'utf8'), 'Evidência'), /\*\*PR\*\* preparado em \S+Z: app `/);
  const body = readFileSync(join(f.worktree, '.ag', 'runs', 'T-001', 'pr.md'), 'utf8');
  assert.match(body, /^Ticket: JIRA-42\n\n## Objetivo[\s\S]*## Evidência[\s\S]*\| saudação \| ✓[\s\S]*## Revisão\n\n- fake \(reviewer\): aprovada — saudação certa[\s\S]*Gerado pelo ciclo ag a partir de work\/T-001\.$/m);
  assert.equal(git(f.worktree, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD'), '');
  assert.equal(git(f.repo, 'ls-remote', '--heads', f.origin, 'work/T-001'), '', 'nothing is pushed without --push');
  assert.equal(git(f.repo, 'log', '--all', '--format=%H', '--', '*T-*.md', '.ag'), '');

  await pass(['merge', 'T-001', '--push'], f.worktree);
  const history = git(join(f.home, '.agent-setup'), 'log', '--format=%s', '--', 'tasks/work/T-001.md');
  assert.match(history, /docs\(work\/T-001\): task criada/);
  assert.match(history, /docs\(work\/T-001\): check verde/);
  assert.match(history, /docs\(work\/T-001\): aguardando merge do PR/);
  const detail = taskDetail({ projects: loadProjects(f.root, f.home), home: f.home, key: 'work', id: 'T-001' });
  assert.ok(detail.commits.some((commit) => commit.where === 'espaço' && commit.subject.includes('check verde')));
  assert.ok(detail.commits.some((commit) => commit.subject.includes('JIRA-42: boa tarde')));
  assert.match(git(f.repo, 'ls-remote', '--heads', f.origin, 'work/T-001'), /refs\/heads\/work\/T-001/);
  assert.equal(readTask(f.file).status, 'aguardando PR');
  assert.match(getSection(readFileSync(f.file, 'utf8'), 'Evidência'), /\*\*PR\*\* enviado em \S+Z/);
  const published = git(f.origin, 'log', '--format=%s', 'work/T-001');
  assert.match(published, /JIRA-42: boa tarde/);
  assert.doesNotMatch(published, /local, nunca publicado/, 'a local base commit never published stays out of the PR');
  const options = { args: ['work/T-001'], home: f.home, cwd: f.repo, projects: loadProjects(f.root, f.home), log: () => {} };
  const gh = (state, base = 'main', oid = git(f.worktree, 'rev-parse', 'HEAD')) => () => ({ status: 0, stdout: JSON.stringify({ state, baseRefName: base, headRefOid: oid }) });
  assert.throws(() => syncPr({ ...options, gh: gh('OPEN') }), /ainda não foi mergeado/);
  assert.throws(() => syncPr({ ...options, gh: gh('MERGED', 'wrong') }), /esperado main/);
  assert.throws(() => syncPr({ ...options, gh: gh('MERGED', 'main', 'bad') }), /mudou desde a entrega/);
  assert.equal(syncPr({ ...options, gh: gh('MERGED') }), 0);
  assert.equal(readTask(f.file).status, 'concluída');
});

test('clean drops the heavy evidence of tasks concluded long ago, keeping summaries and SQL', async (t) => {
  const f = fixture(t);
  await f.draft();
  updateField(join(f.repo, taskPath), 'Status', 'concluída');
  const archive = join(f.home, '.agent-setup', 'evidence', 'demo', 'T-001');
  mkdirSync(join(archive, 'evidence', 'ui', 'report', 'data'), { recursive: true });
  mkdirSync(join(archive, 'evidence', 'db'), { recursive: true });
  writeFileSync(join(archive, 'evidence', 'ui', 'jornada.webm'), Buffer.alloc(2 * 1048576));
  writeFileSync(join(archive, 'evidence', 'ui', 'report', 'data', 'trace.zip'), Buffer.alloc(1048576));
  writeFileSync(join(archive, 'evidence', 'ui', 'summary.md'), 'Jornada ok\n');
  writeFileSync(join(archive, 'evidence', 'db', 'mudanca.sql'), 'ALTER TABLE x;\n');
  writeFileSync(join(archive, 'evidence', 'ui', 'report', 'summary.md'), 'resumo do relatório\n');
  // Screenshots shared elsewhere, linked into the archive: never deleted through the link.
  mkdirSync(join(f.home, 'compartilhadas'));
  writeFileSync(join(f.home, 'compartilhadas', 'tela.png'), 'x');
  symlinkSync(join(f.home, 'compartilhadas'), join(archive, 'evidence', 'ui', 'capturas'));
  const recent = join(f.home, '.agent-setup', 'evidence', 'demo', 'T-002');
  mkdirSync(recent, { recursive: true });
  writeFileSync(join(recent, 'video.webm'), 'x');
  const old = new Date(Date.now() - 100 * 86400 * 1000);
  utimesSync(archive, old, old);

  const listed = await f.pass(['clean']);
  assert.match(listed, /evidência pesada de demo\/T-001 \(2 arquivo\(s\), 3\.0 MB; resumo e SQL ficam\)/);
  assert.match(listed, /Liberaria: 3\.0 MB de evidência antiga\./);
  assert.doesNotMatch(listed, /T-002/);
  assert.ok(existsSync(join(archive, 'evidence', 'ui', 'jornada.webm')));

  await f.pass(['clean', '--apply']);
  assert.equal(existsSync(join(archive, 'evidence', 'ui', 'jornada.webm')), false);
  assert.equal(existsSync(join(archive, 'evidence', 'ui', 'report', 'data', 'trace.zip')), false);
  assert.ok(existsSync(join(archive, 'evidence', 'ui', 'summary.md')));
  assert.ok(existsSync(join(archive, 'evidence', 'db', 'mudanca.sql')));
  assert.ok(existsSync(join(archive, 'evidence', 'ui', 'report', 'summary.md')));
  assert.ok(existsSync(join(f.home, 'compartilhadas', 'tela.png')));
});


test('automatic acceptance never delivers code committed while the reviewers were reading', async (t) => {
  const f = fixture(t, { reviewer2: true, autoMerge: AUTO, sneaky: true });
  await f.draft();
  plainCriterion(join(f.repo, taskPath));
  updateField(join(f.repo, taskPath), 'Aceite', 'automático');
  f.ready();
  await f.pass(['run', 'T-001']);
  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  assert.match(await f.pass(['review'], f.worktree), /aceite automático não se aplica \(o código mudou durante a revisão\)/);
  assert.equal(f.task().status, 'revisada');
});

test('a merge retried after the post-rebase check failed runs the gates again instead of delivering', async (t) => {
  const f = fixture(t);
  const adapter = join(f.repo, '.ag', 'project.yaml');
  writeFileSync(adapter, readFileSync(adapter, 'utf8').replace('gates:\n', "gates:\n  - name: sem bloqueio\n    run: test ! -f bloqueio.txt\n"));
  git(f.repo, 'commit', '-qam', 'adapter: block gate');
  await f.start();
  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  await f.pass(['review'], f.worktree);
  await f.pass(['accept', '--ok'], f.worktree);
  writeFileSync(join(f.repo, 'bloqueio.txt'), 'x');
  git(f.repo, 'add', 'bloqueio.txt');
  git(f.repo, 'commit', '-qm', 'base breaks the gate');
  await f.fail(['merge', 'T-001'], /check falhou depois do rebase \(sem bloqueio\)/);
  await f.fail(['merge', 'T-001'], /nenhum check verde cobre o código atual[\s\S]*check falhou depois do rebase \(sem bloqueio\)/);
  assert.equal(git(f.repo, 'show', `main:${sourcePath}`), 'bom dia');
});


test('a task changing its adapter tests its own gates but cannot change how it is delivered', async (t) => {
  const f = fixture(t);
  await f.start();
  const adapter = join(f.worktree, '.ag', 'project.yaml');
  writeFileSync(adapter, readFileSync(adapter, 'utf8').replace('tasks: docs/tasks', 'tasks: docs/tasks\nmode: pr'));
  git(f.worktree, 'commit', '-qam', 'adapter: pr mode');
  f.commitMessage('boa tarde');
  await f.pass(['check'], f.worktree);
  await f.pass(['review'], f.worktree);
  await f.pass(['accept', '--ok'], f.worktree);
  assert.match(await f.pass(['merge', 'T-001']), /main avançou/);
  assert.equal(git(f.repo, 'show', `main:${sourcePath}`), 'boa tarde');
});

test('the acceptance patch id changes when only indentation changes (behavior in Python or YAML)', async () => {
  const { taskPatchId } = await import('../lib/gates.mjs');
  const repo = mkdtempSync(join(tmpdir(), 'ag-patch-'));
  try {
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.name', 't');
    git(repo, 'config', 'user.email', 't@example.invalid');
    writeFileSync(join(repo, 'a.py'), 'if x:\n    pass\ny()\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    git(repo, 'checkout', '-qb', 'task');
    writeFileSync(join(repo, 'a.py'), 'if x:\n    pass\n    y()\n');
    git(repo, 'commit', '-qam', 'inside');
    const inside = taskPatchId(repo, 'main');
    writeFileSync(join(repo, 'a.py'), 'if x:\n    pass\n        y()\n');
    git(repo, 'commit', '-qam', 'deeper');
    assert.notEqual(taskPatchId(repo, 'main'), inside);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
