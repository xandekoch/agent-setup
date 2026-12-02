import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { initSpace } from '../lib/space.mjs';
import { loadAgents, loadProjects } from '../lib/config.mjs';
import { main } from '../lib/cli.mjs';

test('space initialization preserves personal data and refuses unknown formats', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ag-space-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'tool');
  const home = join(base, 'home');
  mkdirSync(join(root, 'global'), { recursive: true });
  writeFileSync(join(root, 'projects.yaml'), 'projects: {}\n');
  writeFileSync(join(root, 'global', 'AGENTS.md'), 'personal\n');
  const space = initSpace({ root, home });
  assert.equal(execFileSync('git', ['-C', space, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), realpathSync(space));
  assert.equal(readFileSync(join(space, 'space.yaml'), 'utf8'), 'version: 1\n');
  writeFileSync(join(space, 'projects.yaml'), 'personal projects\n');
  initSpace({ root, home });
  assert.equal(readFileSync(join(space, 'projects.yaml'), 'utf8'), 'personal projects\n');
  writeFileSync(join(space, 'space.yaml'), 'version: 99\n');
  assert.throws(() => initSpace({ root, home }), /incompatível/);
  const messages = [];
  assert.equal(await main(['doctor'], { root, home, log: (line) => messages.push(line) }), 1);
  assert.match(messages.join('\n'), /incompatível/);
  assert.ok(existsSync(join(space, 'AGENTS.md')));
});

test('personal configuration overlays defaults without discarding other roles', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ag-layers-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'tool');
  const home = join(base, 'home');
  mkdirSync(root);
  writeFileSync(join(root, 'projects.yaml'), 'projects: {}\n');
  writeFileSync(join(root, 'agents.yaml'), 'harnesses:\n  x:\n    bin: x\n    instructions: { mode: link, path: ~/rules }\n    skills: ~/skills\nroles:\n  planner: { harness: x, model: old }\n  implementer: { harness: x }\n');
  const space = initSpace({ root, home });
  writeFileSync(join(space, 'agents.yaml'), 'roles:\n  planner: { model: new }\n');
  writeFileSync(join(space, 'projects.yaml'), 'projects: {}\nlimits: { global: 9 }\n');
  assert.equal(loadAgents(root, home).roles.planner.model, 'new');
  assert.equal(loadAgents(root, home).roles.planner.harness, 'x');
  assert.equal(loadAgents(root, home).roles.implementer.harness, 'x');
  assert.equal(loadProjects(root, home).limits.global, 9);
});

test('init versions initial settings once identity is configured, without committing unrelated files', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ag-bootstrap-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'tool'), home = join(base, 'home');
  mkdirSync(join(root, 'global'), { recursive: true });
  writeFileSync(join(root, 'projects.yaml'), 'projects: {}\n');
  writeFileSync(join(root, 'global', 'AGENTS.md'), 'rules\n');
  const space = initSpace({ root, home });
  const git = (...args) => execFileSync('git', ['-C', space, ...args], { encoding: 'utf8' }).trim();
  git('config', 'user.name', 'test'); git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(space, 'unrelated.txt'), 'unrelated\n');
  git('add', 'unrelated.txt');
  initSpace({ root, home });
  for (const name of ['.gitignore', 'space.yaml', 'projects.yaml', 'AGENTS.md']) assert.ok(git('ls-tree', '--name-only', 'HEAD', name));
  assert.equal(git('ls-tree', '--name-only', 'HEAD', 'unrelated.txt'), '');
  assert.match(git('status', '--short'), /A  unrelated.txt/);
  const before = git('rev-parse', 'HEAD');
  initSpace({ root, home });
  assert.equal(git('rev-parse', 'HEAD'), before);
});
