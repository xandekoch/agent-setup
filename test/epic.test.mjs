import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { main } from '../lib/cli.mjs';
import { ROOT } from '../lib/config.mjs';
import { initSpace } from '../lib/space.mjs';
import { readTask, updateField } from '../lib/task.mjs';
import { loadProjects } from '../lib/config.mjs';
import { syncPr } from '../lib/commands/sync-pr.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

for (const mode of ['local', 'pr']) test(`filha integra dois repositórios ao épico antes da entrega ${mode}`, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-epic-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  if (mode === 'pr') {
    const bin = join(home, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nprintf "PR de teste\\n"\n', { mode: 0o755 });
    const previousPath = process.env.PATH; process.env.PATH = `${bin}:${previousPath}`;
    t.after(() => { process.env.PATH = previousPath; });
  }
  const root = join(home, 'setup');
  mkdirSync(join(root, 'templates'), { recursive: true });
  writeFileSync(join(root, 'templates', 'task.md'), readFileSync(join(ROOT, 'templates', 'task.md')));
  const repos = {};
  for (const [name, base] of [['app', 'main'], ['api', 'develop']]) {
    const repo = join(home, name);
    repos[name] = repo;
    mkdirSync(join(repo, '.ag'), { recursive: true });
    writeFileSync(join(repo, '.ag', 'project.yaml'), stringify({ tasks_store: 'external', base, mode, gates: [] }));
    writeFileSync(join(repo, 'code.txt'), 'antes\n');
    git(repo, 'init', '-q', '-b', base);
    git(repo, 'config', 'user.name', 'test'); git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
    if (mode === 'pr') {
      const origin = join(home, `${name}.git`);
      git(home, 'init', '-q', '--bare', '-b', base, origin);
      git(repo, 'remote', 'add', 'origin', origin); git(repo, 'push', '-q', 'origin', base);
    }
  }
  writeFileSync(join(root, 'projects.yaml'), stringify({ projects: { duo: { home: repos.app, repos } } }));
  const answer = "console.log('```json\\n' + JSON.stringify({ verdict: 'aprovada', findings: [], summary: 'ok' }) + '\\n```')";
  writeFileSync(join(root, 'agents.yaml'), stringify({ harnesses: { fake: { bin: process.execPath, skills: '~/s', instructions: { mode: 'link', path: '~/i' }, review: [process.execPath, '-e', answer] } }, roles: { planner: { harness: 'fake' }, implementer: { harness: 'fake' }, reviewer: { harness: 'fake' } } }));
  const space = initSpace({ root, home });
  git(space, 'config', 'user.name', 'test'); git(space, 'config', 'user.email', 'test@example.invalid');
  const run = async (...argv) => {
    const lines = [];
    const code = await main(argv, { home, root, cwd: repos.app, herdr: { available: () => false }, builtin: () => ({ status: 0, output: 'OK' }), log: (line) => lines.push(line) });
    return { code, output: lines.join('\n') };
  };
  const pass = async (...args) => { const result = await run(...args); assert.equal(result.code, 0, result.output); return result.output; };
  await pass('new', 'Épico');
  await pass('new', 'Filha');
  const task = (id) => join(space, 'tasks', 'duo', `${id}.md`);
  updateField(task('T-001'), 'Tamanho', 'G'); updateField(task('T-001'), 'Status', 'pronta'); updateField(task('T-001'), 'Repos', 'app, api');
  updateField(task('T-002'), 'Status', 'pronta'); updateField(task('T-002'), 'Repos', 'app, api'); updateField(task('T-002'), 'Épico', 'T-001');
  const notStarted = await run('run', 'duo/T-002');
  assert.match(notStarted.output, /inicie o épico/);
  await pass('epic', 'start', 'duo/T-001');
  const parent = (name) => join(space, 'worktrees', 'duo', 'T-001', name);
  const child = (name) => join(space, 'worktrees', 'duo', 'T-002', name);
  const tooEarly = await run('check', 'duo/T-001');
  assert.match(tooEarly.output, /filhas/);
  await pass('run', 'duo/T-002');
  for (const name of ['app', 'api']) { writeFileSync(join(child(name), 'code.txt'), `${name} depois\n`); git(child(name), 'commit', '-qam', 'feature'); }
  await pass('check', 'duo/T-002'); await pass('review', 'duo/T-002'); await pass('accept', 'duo/T-002', '--ok'); await pass('merge', 'duo/T-002');
  for (const name of ['app', 'api']) {
    assert.equal(readFileSync(join(repos[name], 'code.txt'), 'utf8'), 'antes\n');
    assert.equal(readFileSync(join(parent(name), 'code.txt'), 'utf8'), `${name} depois\n`);
  }
  await pass('check', 'duo/T-001'); await pass('review', 'duo/T-001'); await pass('accept', 'duo/T-001', '--ok');
  writeFileSync(join(parent('app'), 'code.txt'), 'alterado depois do aceite\n'); git(parent('app'), 'commit', '-qam', 'change after acceptance');
  const changed = await run('merge', 'duo/T-001');
  assert.match(changed.output, /mudou após o aceite/);
  assert.equal(readFileSync(join(repos.app, 'code.txt'), 'utf8'), 'antes\n');
  writeFileSync(join(parent('app'), 'code.txt'), 'app depois\n'); git(parent('app'), 'commit', '-qam', 'restore accepted code');
  const output = await pass('merge', 'duo/T-001');
  if (mode === 'pr') {
    assert.match(output, /--base main/); assert.match(output, /--base develop/);
    for (const name of ['app', 'api']) assert.equal(readFileSync(join(repos[name], 'code.txt'), 'utf8'), 'antes\n');
    assert.equal(readTask(task('T-001')).status, 'aceite');
    await pass('merge', 'duo/T-001', '--push');
    assert.equal(readTask(task('T-001')).status, 'aguardando PR');
    const opts = { args: ['duo/T-001'], home, cwd: repos.app, projects: loadProjects(root, home), log: () => {} };
    const gh = (allMerged) => (_cmd, _args, { cwd }) => ({ status: 0, stdout: JSON.stringify({ state: allMerged || cwd === parent('app') ? 'MERGED' : 'OPEN', baseRefName: cwd === parent('app') ? 'main' : 'develop', headRefOid: git(cwd, 'rev-parse', 'HEAD') }) });
    assert.throws(() => syncPr({ ...opts, gh: gh(false) }), /ainda não foi mergeado/);
    assert.equal(readTask(task('T-001')).status, 'aguardando PR');
    syncPr({ ...opts, gh: gh(true) });
    assert.equal(readTask(task('T-001')).status, 'concluída');
  } else {
    for (const name of ['app', 'api']) assert.equal(readFileSync(join(repos[name], 'code.txt'), 'utf8'), `${name} depois\n`);
    assert.equal(readTask(task('T-001')).status, 'concluída');
    assert.equal(existsSync(parent('app')), false);
  }
});
