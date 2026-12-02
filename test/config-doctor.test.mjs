import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { loadAgents, loadProjects, ROOT } from '../lib/config.mjs';
import { runDoctor } from '../lib/doctor.mjs';

test('the shipped agents.yaml and projects.yaml are valid', () => {
  const agents = loadAgents(ROOT);
  assert.ok(agents.roles.reviewer.harness !== agents.roles.implementer.harness, 'reviewer must be another family');
  assert.match(agents.tools.no_mistakes.commit, /^[0-9a-f]{40}$/);
  const projects = loadProjects(join(ROOT, 'examples'));
  assert.deepEqual(projects.projects, {});
});

test('config errors name the file and the problem', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-config-'));
  writeFileSync(join(dir, 'agents.yaml'), 'harnesses:\n  x: { bin: x, skills: ~/s }\nroles: {}\n');
  assert.throws(() => loadAgents(dir), /agents\.yaml: harness x needs instructions/);
  writeFileSync(join(dir, 'projects.yaml'), 'services: {}\nprojects:\n  Bad: { home: ~/x, repos: { a: ~/x } }\n');
  assert.throws(() => loadProjects(dir), /lowercase kebab/);
});

test('every configured reviewer needs a headless review template', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-review-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const harness = { bin: 'harness', instructions: { mode: 'link', path: '~/rules' }, skills: '~/skills' };
  for (const role of ['reviewer', 'reviewer_2']) {
    writeFileSync(join(dir, 'agents.yaml'), stringify({
      harnesses: { harness },
      roles: { [role]: { harness: 'harness' } },
    }));
    assert.throws(() => loadAgents(dir), new RegExp(`agents\\.yaml: role ${role}.*review`));
  }
});

test('doctor reports each problem with the command that fixes it', () => {
  const base = mkdtempSync(join(tmpdir(), 'ag-doctor-'));
  const home = join(base, 'home');
  const repo = join(home, 'proj');
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(home, 'notes.md'), '');
  const agents = { ...loadAgents(ROOT), harnesses: { codex: loadAgents(ROOT).harnesses.codex } };
  const projects = {
    services: { github: { check: 'gh auth status', login: 'gh auth login' }, railway: { check: 'railway whoami', login: 'railway login' } },
    projects: {
      demo: { home: repo, repos: { app: repo }, access: ['github'], optional_access: ['railway'] },
      file: { home: join(home, 'notes.md'), repos: { app: join(home, 'notes.md') } },
    },
  };
  const report = runDoctor({
    root: ROOT,
    home,
    agents,
    projects,
    isInstalled: (bin) => bin !== 'semgrep',
    check: (command) => command !== 'gh auth status',
    nmVersion: () => 'no-mistakes version v0 (unknown)',
  });
  const items = report.sections.flatMap((section) => section.items);
  const find = (text) => items.find((item) => item.label.includes(text));
  assert.equal(find('semgrep').fix, `brew bundle --file ${ROOT}/Brewfile`);
  assert.equal(find('demo: github').fix, 'gh auth login');
  assert.equal(find('no-mistakes').fix, 'ag setup');
  assert.equal(find('codex: instruções').fix, 'ag setup');
  assert.equal(find('demo: casa').status, 'ok');
  assert.deepEqual(find('demo: adaptador'), {
    status: 'warn',
    label: `demo: adaptador ausente (${join(repo, '.ag', 'project.yaml')})`,
    fix: `copie ${ROOT}/templates/project.yaml para ${join(repo, '.ag', 'project.yaml')} e ajuste`,
  });
  assert.equal(find('file: casa').status, 'fail');
  assert.match(find('ag no PATH').label, /ag no PATH/);
  assert.ok(report.failures >= 4);
});

test('doctor flags ag as off PATH even when its link exists', () => {
  const home = mkdtempSync(join(tmpdir(), 'ag-path-'));
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  symlinkSync(join(ROOT, 'bin', 'ag'), join(home, '.local', 'bin', 'ag'));
  const report = runDoctor({
    root: ROOT,
    home,
    agents: { ...loadAgents(ROOT), harnesses: {} },
    projects: { services: {}, projects: {} },
    isInstalled: (bin) => bin !== 'ag',
    nmVersion: () => null,
  });
  const item = report.sections.flatMap((section) => section.items).find((entry) => entry.label.startsWith('ag fora do PATH'));
  assert.equal(item.status, 'fail');
  assert.match(item.fix, /\.zshrc/);
});

test('reviewer independence warns only when harness and model repeat', async () => {
  const { reviewerIndependence } = await import('../lib/doctor.mjs');
  const claude = (model, focus) => ({ harness: 'claude', model, ...(focus ? { focus } : {}) });
  const same = reviewerIndependence({ implementer: claude('default'), reviewer: claude('default'), reviewer_2: claude('opus', 'UX e erros') });
  assert.deepEqual(same.map((item) => item.status), ['warn', 'ok']);
  assert.match(same[0].label, /reviewer usa o mesmo harness e modelo que implementer \(claude \(modelo padrão\)\)/);
  assert.match(same[1].label, /reviewer_2: claude opus · foco: UX e erros/);
  const twins = reviewerIndependence({ implementer: claude('opus'), reviewer: claude('sonnet'), reviewer_2: claude('sonnet') });
  assert.deepEqual(twins.map((item) => item.status), ['ok', 'warn']);
});

test('eval runs each reviewer role, so two Claude reviewers with different models both compete', async () => {
  const { contestants } = await import('../lib/commands/eval.mjs');
  const agents = { roles: { implementer: { harness: 'claude' }, reviewer: { harness: 'claude', model: 'opus', focus: 'segurança' }, reviewer_2: { harness: 'claude', model: 'sonnet' } } };
  assert.deepEqual(contestants([], agents).map(({ label, focus }) => [label, focus]), [['reviewer (claude opus)', 'segurança'], ['reviewer_2 (claude sonnet)', undefined]]);
  assert.deepEqual(contestants(['codex'], { roles: {} }).map(({ label, harness }) => [label, harness]), [['codex', 'codex']]);
});
