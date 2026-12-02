import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROOT } from '../lib/config.mjs';
import { schedule } from '../lib/commands/schedule.mjs';
import { securitySweep } from '../lib/commands/security.mjs';
import { readTask } from '../lib/task.mjs';
import { taskLeasePath } from '../lib/commands/task-lock.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

test('the nightly sweep records a baseline, then turns new findings into one high-risk task', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-security-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(join(repo, '.ag'), { recursive: true });
  mkdirSync(join(repo, 'docs', 'tasks'), { recursive: true });
  writeFileSync(join(repo, '.ag', 'project.yaml'), 'tasks: docs/tasks\n');
  writeFileSync(join(repo, 'docs', 'tasks', 'T-001.md'), '# T-001 — Algo\n\nStatus: concluída\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'ag-test@example.invalid');
  git(repo, 'config', 'user.name', 'ag test');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const projects = { limits: { global: 5 }, projects: { demo: { home: '~/repo', repos: { app: '~/repo' } } } };
  let advisories = ['lib@1.0.0 GHSA-old'];
  const scan = {
    secrets: () => [],
    sast: ({ since }) => (since ? [] : []),
    deps: ({ known }) => ({ ids: advisories, fresh: known ? advisories.filter((id) => !known.includes(id)) : [] }),
  };
  const sweep = async () => {
    const lines = [];
    const code = await securitySweep({ args: [], home, root: ROOT, projects, scan, log: (line) => lines.push(line) });
    return { code, output: lines.join('\n') };
  };
  const tasks = () => readdirSync(join(repo, 'docs', 'tasks')).filter((name) => name !== 'T-001.md');

  const first = await sweep();
  assert.equal(first.code, 0);
  assert.match(first.output, /linha de base gravada \(1 vulnerabilidade/);
  assert.deepEqual(tasks(), []);

  // Same commit, next night: a new advisory for a dependency already in use.
  const state = join(home, '.agent-setup', 'state', 'security', 'demo-app.json');
  writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), date: '2000-01-01' }));
  advisories = [...advisories, 'lib@1.0.0 GHSA-new'];
  assert.equal((await sweep()).code, 1);
  assert.deepEqual(tasks(), ['T-002.md']);
  const task = readTask(join(repo, 'docs', 'tasks', 'T-002.md'));
  assert.equal(task.risk, 'alto');
  assert.match(task.text, /- Decisão: corrigir agora\?/);
  assert.match(task.text, /GHSA-new/);
  assert.doesNotMatch(task.text, /GHSA-old/);

  writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), date: '2000-01-01' }));
  advisories = [...advisories, 'other@2.0.0 GHSA-newer'];
  const lease = taskLeasePath(home, 'demo/T-002');
  mkdirSync(join(home, '.agent-setup', 'state', 'task-leases'), { recursive: true });
  writeFileSync(lease, JSON.stringify({ socket: 'other', pane: 'w1:p1', session: 'other' }));
  const stateBefore = readFileSync(state, 'utf8');
  await assert.rejects(() => sweep(), /reservada/);
  assert.equal(readFileSync(state, 'utf8'), stateBefore, 'failed update must not discard the alert');
  assert.doesNotMatch(readFileSync(join(repo, 'docs', 'tasks', 'T-002.md'), 'utf8'), /GHSA-newer/);
  rmSync(lease);
  await sweep();
  assert.deepEqual(tasks(), ['T-002.md'], 'an open security task receives later findings');
  assert.match(readFileSync(join(repo, 'docs', 'tasks', 'T-002.md'), 'utf8'), /GHSA-newer/);
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1, 'the throwaway worktrees are gone');
});

test('schedule shows the loops and installs or removes them only when asked', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-schedule-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const launchctl = (args) => {
    calls.push(args[0]);
    return { status: 0, stderr: '' };
  };
  const run = (flag) => schedule({ flags: new Set(flag ? [flag] : []), home, root: ROOT, log: () => {}, launchctl });
  const agents = join(home, 'Library', 'LaunchAgents');
  await run();
  assert.equal(existsSync(agents), false);
  await run('--install');
  const files = readdirSync(agents).sort();
  assert.deepEqual(files, ['dev.agent-setup.clean.plist', 'dev.agent-setup.security.plist']);
  assert.match(readFileSync(join(agents, files[0]), 'utf8'), /<string>clean<\/string><string>--report<\/string>/);
  assert.doesNotMatch(readFileSync(join(agents, files[0]), 'utf8'), /--apply/);
  await run('--remove');
  assert.deepEqual(readdirSync(agents), []);
  assert.deepEqual(calls, ['bootstrap', 'bootstrap', 'bootout', 'bootout']);
});

test('eval scores each reviewer against the known issues on the code as it was', async (t) => {
  const { runEval, score } = await import('../lib/commands/eval.mjs');
  const home = mkdtempSync(join(tmpdir(), 'ag-eval-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(join(repo, 'lib'), { recursive: true });
  writeFileSync(join(repo, 'lib', 'cli.mjs'), 'old\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'ag-test@example.invalid');
  git(repo, 'config', 'user.name', 'ag test');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'buggy');
  const buggy = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'lib', 'cli.mjs'), 'fixed\n');
  git(repo, 'commit', '-qam', 'fixed');
  const root = join(home, 'setup');
  mkdirSync(join(root, 'evals'), { recursive: true });
  writeFileSync(join(root, 'evals', 'prompt.md'), 'Audit {app}.');
  writeFileSync(join(root, 'evals', 'e.yaml'), [
    'prompt: prompt.md',
    `repos: { app: { path: ${repo}, commit: ${buggy} } }`,
    'issues:',
    '  - { id: 1, title: flags, files: [lib/cli.mjs], keywords: [--help] }',
    '  - { id: 2, title: path, files: [lib/doctor.mjs], keywords: [PATH] }',
    '  - { id: 3, title: zod, files: [AGENTS.md], keywords: [zod] }',
  ].join('\n'));
  // Each fake reviewer checks it got the code as it was, then answers with its findings.
  const answer = (findings) => [process.execPath, '-e', `const fs=require('fs');if(fs.readFileSync('lib/cli.mjs','utf8')!=='old\\n')process.exit(3);console.log('\`\`\`json\\n'+JSON.stringify({findings:${JSON.stringify(findings)}})+'\\n\`\`\`')`];
  const agents = {
    roles: { reviewer: { harness: 'a' }, reviewer_2: { harness: 'b' } },
    harnesses: {
      a: { review: answer([{ file: 'lib/cli.mjs', line: 1, summary: 'setup --help instala' }, { file: 'lib/doctor.mjs', summary: 'PATH não checado' }]) },
      b: { review: answer([{ file: 'AGENTS.md', summary: 'diz Zod 3' }, { file: 'x.js', summary: 'invented' }]) },
    },
  };
  const lines = [];
  await runEval({ args: [], home, root, agents, log: (line) => lines.push(line), evalFile: join(root, 'evals', 'e.yaml') });
  const text = lines.join('\n');
  assert.match(text, /\| reviewer \(a\) \| 2 \| 2\/3 \|/);
  assert.match(text, /\| reviewer_2 \(b\) \| 2 \| 1\/3 \|/);
  assert.match(text, /Juntos: 3\/3\./);
  assert.match(text, /Só reviewer_2 \(b\): 3\./);
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
  assert.deepEqual([...score([{ id: 9, files: ['a.js'], keywords: ['x'] }], [{ file: 'b.js', summary: 'x' }])], []);
});
