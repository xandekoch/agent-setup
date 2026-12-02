import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { researchTask } from '../lib/commands/research.mjs';

test('research is dispatched once against the existing task and does not alter it', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-research-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(join(repo, '.ag'), { recursive: true });
  mkdirSync(join(repo, 'docs', 'tasks'), { recursive: true });
  writeFileSync(join(repo, '.ag', 'project.yaml'), 'tasks: docs/tasks\n');
  writeFileSync(join(repo, 'docs', 'tasks', 'T-001.md'), '# T-001 — Estudo\n\nStatus: pronta\n');
  const events = [];
  const active = [];
  const herdr = { available: () => true, agents: () => active, projectWorkspace: () => 'w1', createTab: () => ({ pane: 'w1:p1' }), startAgent: (args) => { events.push(args); active.push({ name: args.name }); }, prompt: (name, prompt) => events.push({ name, prompt }) };
  const options = { args: ['demo/T-001', 'Como funciona?'], home, cwd: home, projects: { projects: { demo: { home: repo, repos: { app: repo } } } }, agents: { roles: { researcher: { harness: 'claude', model: 'opus', effort: 'high' } }, harnesses: { claude: { model_args: ['--model', '{model}'], effort_args: ['--effort', '{effort}'] } } }, herdr, log: () => {} };
  assert.equal(await researchTask(options), 0);
  assert.match(events[1].prompt, /Como funciona\?/);
  assert.match(events[1].prompt, /research\/demo\/T-001/);
  assert.equal(events[0].kind, 'claude');
  assert.deepEqual(events[0].args, ['--model', 'opus', '--effort', 'high']);
  await assert.rejects(() => researchTask(options), /já existe uma pesquisa ativa/);
});

test('outside Herdr the question is saved and committed for a later researcher', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-research-pending-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo'), space = join(home, '.agent-setup');
  mkdirSync(join(repo, '.ag'), { recursive: true });
  mkdirSync(join(repo, 'docs', 'tasks'), { recursive: true });
  mkdirSync(space);
  const git = (...args) => execFileSync('git', ['-C', space, ...args], { encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.name', 'test'); git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repo, '.ag', 'project.yaml'), 'tasks: docs/tasks\n');
  writeFileSync(join(repo, 'docs', 'tasks', 'T-001.md'), '# T-001 — Estudo\n\nStatus: pronta\n');
  const messages = [];
  await researchTask({ args: ['pesquisa-demo/T-001', 'Por que falhou?'], home, cwd: home, projects: { projects: { 'pesquisa-demo': { home: repo, repos: { app: repo } } } }, agents: { roles: { researcher: { harness: 'claude' } } }, herdr: { available: () => false }, log: (line) => messages.push(line) });
  const dir = join(space, 'research', 'pesquisa-demo', 'T-001');
  const name = readdirSync(dir)[0];
  assert.match(readFileSync(join(dir, name), 'utf8'), /Por que falhou\?/);
  assert.match(git('log', '--format=%s', '--', `research/pesquisa-demo/T-001/${name}`), /pesquisa pendente/);
  assert.match(messages.join('\n'), /não iniciada automaticamente/);
});
