import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { main } from '../lib/cli.mjs';
import { initSpace } from '../lib/space.mjs';
import { loadProjects, ROOT } from '../lib/config.mjs';
import { taskContext } from '../lib/project.mjs';
import { readTask, updateField } from '../lib/task.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function repo(home, name, adapter, file) {
  const path = join(home, name);
  mkdirSync(join(path, '.ag'), { recursive: true });
  writeFileSync(join(path, '.ag', 'project.yaml'), stringify(adapter));
  writeFileSync(join(path, '.gitignore'), '.ag/runs/\n');
  writeFileSync(join(path, file.path), file.text);
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'config', 'user.name', 'ag test');
  git(path, 'config', 'user.email', 'ag-test@example.invalid');
  git(path, 'config', 'commit.gpgsign', 'false');
  git(path, 'add', '.');
  git(path, 'commit', '-qm', 'base');
  return path;
}

test('a task across two repos gets one worktree per repo, each repo gates, and merges both', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-multi-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'setup');
  mkdirSync(join(root, 'templates'), { recursive: true });
  writeFileSync(join(root, 'templates', 'task.md'), readFileSync(join(ROOT, 'templates', 'task.md')));
  mkdirSync(join(home, 'app', 'docs', 'tasks'), { recursive: true });
  const app = repo(home, 'app', { tasks: 'docs/tasks', change_types: { web: ['web.txt'] }, gates: [{ name: 'web', run: 'test -s web.txt', when: ['web'] }] }, { path: 'web.txt', text: 'v1\n' });
  // The api repo's contract gate: the version it serves must be the one the web client expects.
  const api = repo(home, 'api', { base: 'develop', tasks: 'docs/tasks', change_types: { api: ['version.txt'] }, gates: [{ name: 'contrato', run: 'grep -qx v2 version.txt', when: ['api'] }] }, { path: 'version.txt', text: 'v1\n' });
  git(api, 'checkout', '-qb', 'develop');
  writeFileSync(join(api, 'version.txt'), 'v1-develop\n');
  git(api, 'commit', '-qam', 'develop: baseline');
  writeFileSync(join(root, 'projects.yaml'), stringify({ limits: { global: 5 }, projects: { duo: { home: '~/app', repos: { app: '~/app', api: '~/api' } } } }));
  const approve = "console.log('```json\\n' + JSON.stringify({ verdict: 'aprovada', findings: [], summary: 'ok' }) + '\\n```')";
  writeFileSync(join(root, 'agents.yaml'), stringify({
    harnesses: { fake: { bin: process.execPath, skills: '~/s', instructions: { mode: 'link', path: '~/r.md' }, review: [process.execPath, '-e', approve] } },
    roles: { planner: { harness: 'fake' }, implementer: { harness: 'fake' }, reviewer: { harness: 'fake' } },
  }));
  initSpace({ root, home });
  const taskRoot = join(home, '.agent-setup', 'worktrees', 'duo', 'T-001');
  const herdr = {
    available: () => false,
    agents: () => [],
  };
  const run = async (argv, cwd = app) => {
    const lines = [];
    const code = await main(argv, { home, root, cwd, herdr, builtin: () => ({ status: 0, output: 'OK' }), log: (line) => lines.push(line) });
    return { code, output: lines.join('\n') };
  };
  const pass = async (argv, cwd) => {
    const result = await run(argv, cwd);
    assert.equal(result.code, 0, result.output);
    return result.output;
  };

  await pass(['new', 'Versão 2 da API e do cliente']);
  const taskFile = join(app, 'docs', 'tasks', 'T-001.md');
  updateField(taskFile, 'Repos', 'app, api');
  updateField(taskFile, 'Status', 'pronta');
  updateField(taskFile, 'Épico', 'T-003');
  const epic = join(app, 'docs', 'tasks', 'T-003.md');
  writeFileSync(epic, '# T-003 — Épico\n\nStatus: pronta\nTamanho: G\n');
  const unsafeEpic = await run(['run', 'T-001']);
  assert.match(unsafeEpic.output, /tasks no espaço pessoal/);
  assert.equal(existsSync(taskRoot), false);
  updateField(taskFile, 'Épico', '—');
  updateField(taskFile, 'Depende de', 'T-002');
  const dependency = join(app, 'docs', 'tasks', 'T-002.md');
  writeFileSync(dependency, '# T-002 — Dependência\n\nStatus: cancelada\n');
  const blocked = await run(['run', 'T-001', '--force']);
  assert.equal(blocked.code, 1);
  assert.match(blocked.output, /espera dependências concluídas: duo\/T-002/);
  assert.equal(existsSync(taskRoot), false);
  writeFileSync(dependency, '# T-002 — Dependência\n\nStatus: concluída\n');
  await pass(['run', 'T-001']);
  assert.ok(existsSync(join(taskRoot, 'app', 'web.txt')) && existsSync(join(taskRoot, 'api', 'version.txt')));
  assert.equal(readFileSync(join(taskRoot, 'api', 'version.txt'), 'utf8'), 'v1-develop\n');
  assert.equal(git(join(taskRoot, 'api'), 'branch', '--show-current'), 'duo/T-001');

  const commit = (name, file, text) => {
    writeFileSync(join(taskRoot, name, file), text);
    git(join(taskRoot, name), 'commit', '-qam', `${name}: ${text.trim()}`);
  };
  commit('app', 'web.txt', 'v2\n');
  commit('api', 'version.txt', 'v3\n');
  const red = await run(['check', 'duo/T-001']);
  assert.equal(red.code, 1, red.output);
  assert.match(red.output, /contrato falhou/);

  commit('api', 'version.txt', 'v2\n');
  await pass(['check', 'duo/T-001']);
  const checked = readTask(join(taskRoot, 'app', 'docs', 'tasks', 'T-001.md')).text;
  assert.match(checked, /\*\*Gates\*\* de app em `[0-9a-f]+`/);
  assert.match(checked, /\*\*Gates\*\* de api em `[0-9a-f]+`/);

  // Code committed in the second repo after the green check must be checked again.
  commit('api', 'version.txt', 'v2 \n');
  const stale = await run(['review', 'duo/T-001']);
  assert.match(stale.output, /há código commitado em api depois do último check verde/);
  commit('api', 'version.txt', 'v2\n');
  await pass(['check', 'duo/T-001']);

  await pass(['review', 'duo/T-001']);
  writeFileSync(join(taskRoot, 'api', 'version.txt'), 'v3\n');
  const dirtyAcceptance = await run(['accept', 'duo/T-001', '--ok']);
  assert.equal(dirtyAcceptance.code, 1);
  assert.match(dirtyAcceptance.output, /mudou desde o check ou revisão/);
  writeFileSync(join(taskRoot, 'api', 'version.txt'), 'v2\n');
  await pass(['accept', 'duo/T-001', '--ok']);
  const appHead = git(app, 'rev-parse', 'HEAD');
  const apiHead = git(api, 'rev-parse', 'HEAD');
  const dirtyBase = await run(['merge', 'duo/T-001']);
  assert.match(dirtyBase.output, /checkout antes do merge/);
  assert.equal(git(app, 'rev-parse', 'HEAD'), appHead);
  assert.equal(git(api, 'rev-parse', 'HEAD'), apiHead);
  git(app, 'add', 'docs/tasks/T-002.md', 'docs/tasks/T-003.md');
  git(app, 'commit', '-qm', 'docs: registrar dependência');
  // Simulate a concurrent edit after the first repository advanced: recovery must retain both
  // worktrees and the accepted task, so the operator can fix the checkout and retry.
  const hook = join(app, '.git', 'hooks', 'post-merge');
  const quoted = join(api, 'version.txt').replaceAll("'", "'\\''");
  writeFileSync(hook, `#!/bin/sh\nprintf 'concurrent edit\\n' > '${quoted}'\n`, { mode: 0o755 });
  const partial = await run(['merge', 'duo/T-001']);
  assert.match(partial.output, /merge incompleto/);
  assert.equal(readTask(join(taskRoot, 'app', 'docs', 'tasks', 'T-001.md')).status, 'aceite');
  assert.ok(existsSync(join(taskRoot, 'app')) && existsSync(join(taskRoot, 'api')));
  assert.equal(git(api, 'rev-parse', 'HEAD'), apiHead);
  rmSync(hook);
  git(api, 'restore', 'version.txt');
  await pass(['check', 'duo/T-001']);
  await pass(['review', 'duo/T-001']);
  await pass(['accept', 'duo/T-001', '--ok']);
  await pass(['merge', 'duo/T-001']);
  assert.equal(readFileSync(join(api, 'version.txt'), 'utf8'), 'v2\n');
  assert.equal(readFileSync(join(app, 'web.txt'), 'utf8'), 'v2\n');
  assert.match(readFileSync(taskFile, 'utf8'), /^Status: concluída$/m);
  assert.equal(existsSync(join(taskRoot, 'api')), false);
  assert.equal(git(api, 'branch', '--list', 'duo/T-001'), '');
});


test('each repo of a work project can point to its own adapter outside git (one stack per service)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-adapters-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const repo of ['api', 'web']) mkdirSync(join(home, 'work', repo), { recursive: true });
  mkdirSync(join(home, 'adapters'));
  const adapter = (gate) => stringify({ tasks_store: 'external', mode: 'pr', change_types: { app: ['**'] }, gates: [{ name: gate, run: 'true' }] });
  writeFileSync(join(home, 'adapters', 'api.yaml'), adapter('go test'));
  writeFileSync(join(home, 'adapters', 'web.yaml'), adapter('pnpm test'));
  const root = join(home, 'setup');
  mkdirSync(root);
  writeFileSync(join(root, 'projects.yaml'), stringify({ projects: { work: { home: '~/work/api', repos: {
    api: { path: '~/work/api', adapter: '~/adapters/api.yaml' },
    web: { path: '~/work/web', adapter: '~/adapters/web.yaml' },
  } } } }));
  const ctx = taskContext({ projects: loadProjects(root), home, cwd: home, ref: 'work/T-001' });
  assert.deepEqual(ctx.repos, { api: join(home, 'work', 'api'), web: join(home, 'work', 'web') });
  assert.deepEqual(ctx.configOf('api').gates.map(({ name }) => name), ['go test']);
  assert.deepEqual(ctx.configOf('web').gates.map(({ name }) => name), ['pnpm test']);
  assert.equal(ctx.mainFile, join(home, '.agent-setup', 'tasks', 'work', 'T-001.md'));
  assert.equal(ctx.worktreeFile, ctx.mainFile);
});
