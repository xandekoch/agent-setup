import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse, stringify } from 'yaml';
import { main } from '../lib/cli.mjs';
import { initSpace } from '../lib/space.mjs';
import { ROOT } from '../lib/config.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

// A repo with a real bug fix (code + test) in its history, then later unrelated work.
function fixture(t, { external = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ag-eval-impl-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'setup');
  const repo = join(home, 'repo');
  mkdirSync(join(root, 'templates'), { recursive: true });
  mkdirSync(join(root, 'evals', 'impl'), { recursive: true });
  mkdirSync(join(repo, '.ag'), { recursive: true });
  writeFileSync(join(root, 'templates', 'task.md'), readFileSync(join(ROOT, 'templates', 'task.md')));
  writeFileSync(join(root, 'projects.yaml'), stringify({ projects: { demo: { home: '~/repo', repos: { app: '~/repo' } } } }));
  const judge = `console.log('\`\`\`json\\n' + JSON.stringify({ verdict: 'aprovada', findings: [{ severity: 3, file: 'calc.txt', summary: 'nome' }] }) + '\\n\`\`\`')`;
  writeFileSync(join(root, 'agents.yaml'), stringify({
    harnesses: { fake: { bin: process.execPath, skills: '~/s', instructions: { mode: 'link', path: '~/r.md' }, review: [process.execPath, '-e', judge] } },
    roles: { implementer: { harness: 'fake' }, reviewer: { harness: 'fake' } },
  }));
  writeFileSync(join(root, 'evals', 'impl', 'contestants.yaml'), stringify({ ag: { harness: 'fake', prompt: 'implemente {task} em {worktree}' }, solo: { harness: 'fake', prompt: '{request}' } }));
  writeFileSync(join(repo, '.ag', 'project.yaml'), stringify({
    ...(external ? { tasks_store: 'external' } : { tasks: 'docs/tasks', index: 'echo índice' }), base: 'main', change_types: { app: ['calc.txt'] },
    gates: [{ name: 'índice', run: 'exit 1' }, { name: 'formato', run: 'grep -q . calc.txt' }],
  }));
  writeFileSync(join(repo, '.gitignore'), '.ag/runs/\n');
  writeFileSync(join(repo, 'calc.txt'), 'soma errada\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  writeFileSync(join(repo, 'calc.txt'), 'soma certa\n');
  mkdirSync(join(repo, 'test'));
  writeFileSync(join(repo, 'test', 'soma.sh'), 'grep -q "soma certa" calc.txt\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fix: soma');
  const fix = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'outro.txt'), 'trabalho posterior\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'later');
  const spec = (extra) => writeFileSync(join(root, 'evals', 'impl', 'soma.yaml'), stringify({
    id: 4, project: 'demo', title: 'Soma errada', request: 'A soma sai errada.',
    hidden_tests: { from: 'main', paths: ['test/soma.sh'], run: 'sh test/soma.sh' }, ...extra,
  }));
  const space = initSpace({ root, home });
  git(space, 'config', 'user.name', 't');
  git(space, 'config', 'user.email', 't@example.invalid');
  git(space, 'config', 'commit.gpgsign', 'false');
  const run = async (argv) => {
    const lines = [];
    const herdr = { available: () => false };
    const code = await main(argv, { home, root, cwd: repo, herdr, builtin: () => ({ status: 0, output: 'OK' }), log: (line) => lines.push(line) });
    return { code, output: lines.join('\n') };
  };
  return { home, root, repo, fix, spec, run };
}

test('eval impl starts contestants from an orphan commit without the fix and scores them with the hidden tests', async (t) => {
  const f = fixture(t);
  f.spec({ from: 'main', revert: f.fix, skip_gates: ['índice'] });

  const verified = await f.run(['eval', 'impl', 'soma', '--verify']);
  assert.equal(verified.code, 0, verified.output);
  assert.match(verified.output, /✓ eval válido: falha no ponto de partida ✓ · passa com a correção real ✓/);
  assert.equal(git(f.repo, 'rev-list', '--count', 'ag-eval/soma'), '1');
  assert.equal(git(f.repo, 'show', 'ag-eval/soma:calc.txt'), 'soma errada');
  assert.equal(git(f.repo, 'show', 'ag-eval/soma:outro.txt'), 'trabalho posterior');
  const adapter = parse(git(f.repo, 'show', 'ag-eval/soma:.ag/project.yaml'));
  assert.equal(adapter.base, 'ag-eval/soma');
  assert.deepEqual(adapter.gates.map(({ name }) => name), ['formato']);
  assert.match(git(f.repo, 'ls-tree', '-r', '--name-only', 'ag-eval/soma'), /^(?![\s\S]*test\/soma\.sh)/);

  const started = await f.run(['eval', 'impl', 'soma', '--start', 'ag']);
  assert.equal(started.code, 0, started.output);
  const worktree = join(f.home, '.agent-setup', 'worktrees', 'demo', 'T-940', 'app');
  assert.match(started.output, new RegExp(`implemente ${join(worktree, 'docs', 'tasks', 'T-940.md')} em ${worktree}`));
  assert.match(readFileSync(join(worktree, 'docs', 'tasks', 'T-940.md'), 'utf8'), /Status: implementando[\s\S]*A soma sai errada/);
  // The contestant cannot find the real fix: its clone holds only the starting point, no remote.
  assert.notEqual(spawnSync('git', ['-C', worktree, 'cat-file', '-e', f.fix]).status, 0);
  assert.equal(git(worktree, 'remote'), '');
  assert.equal(git(worktree, 'rev-list', '--all', '--count'), '2');

  writeFileSync(join(worktree, 'calc.txt'), 'soma certa\n');
  git(worktree, 'commit', '-qam', 'fix');
  const scored = await f.run(['eval', 'impl', 'soma', '--score', 'ag']);
  assert.equal(scored.code, 0, scored.output);
  assert.match(scored.output, /\| ag \| ✓ \| ✓ \| 1 \(0 graves\) · aprovada \| 1 insertion\(\+\), 1 deletion\(-\) \|/);
  assert.equal(git(worktree, 'status', '--porcelain'), '');
  assert.ok(existsSync(join(f.home, '.agent-setup', 'evals', 'impl', 'results', 'soma.md')));

  const unsolved = await f.run(['eval', 'impl', 'soma', '--start', 'solo']);
  assert.equal(unsolved.code, 0, unsolved.output);
  const solo = await f.run(['eval', 'impl', 'soma', '--score', 'solo']);
  assert.match(solo.output, /\| solo \| ✗ \| ✓ \|/);

  // A real task folder that happens to share a contestant's id is never removed.
  const foreign = join(f.home, '.agent-setup', 'worktrees', 'demo', 'T-941', 'app');
  rmSync(dirname(foreign), { recursive: true, force: true });
  git(f.repo, 'worktree', 'add', '-q', '-b', 'demo/T-941', foreign, 'main');
  writeFileSync(join(foreign, 'trabalho.txt'), 'não commitado\n');
  const cleaned = await f.run(['eval', 'impl', 'soma', '--clean']);
  assert.match(cleaned.output, /não é um clone deste eval/);
  assert.equal(existsSync(worktree), false);
  assert.ok(existsSync(join(foreign, 'trabalho.txt')));
  assert.equal(git(f.repo, 'branch', '--list', 'ag-eval/*'), '');
});

test('eval impl from the fix parent overlays today\'s files and refuses a hidden test that already passes', async (t) => {
  const f = fixture(t);
  f.spec({ from: `${f.fix}^`, overlay: ['outro.txt'], hidden_tests: { from: f.fix, paths: ['calc.txt'], run: 'true' } });
  const verified = await f.run(['eval', 'impl', 'soma', '--verify']);
  assert.equal(verified.code, 1, verified.output);
  assert.match(verified.output, /✗ eval inválido: falha no ponto de partida ✗/);
  assert.equal(git(f.repo, 'show', 'ag-eval/soma:outro.txt'), 'trabalho posterior');
});

test('eval uses external task and still scores a contestant', async (t) => {
  const f = fixture(t, { external: true });
  f.spec({ from: 'main', revert: f.fix, skip_gates: ['índice'] });
  const started = await f.run(['eval', 'impl', 'soma', '--start', 'ag']);
  assert.equal(started.code, 0, started.output);
  const task = join(f.home, '.agent-setup', 'tasks', 'demo', 'T-940.md');
  assert.match(readFileSync(task, 'utf8'), /Status: implementando/);
  const worktree = join(f.home, '.agent-setup', 'worktrees', 'demo', 'T-940', 'app');
  writeFileSync(join(worktree, 'calc.txt'), 'soma certa\n');
  git(worktree, 'commit', '-qam', 'fix');
  const scored = await f.run(['eval', 'impl', 'soma', '--score', 'ag']);
  assert.equal(scored.code, 0, scored.output);
  assert.match(scored.output, /\| ag \| ✓ \| ✓/);
  const cleaned = await f.run(['eval', 'impl', 'soma', '--clean']);
  assert.equal(cleaned.code, 0, cleaned.output);
  assert.equal(existsSync(task), false);
  assert.match(git(join(f.home, '.agent-setup'), 'log', '--format=%s', '--', 'tasks/demo/T-940.md'), /task de eval/);
});
