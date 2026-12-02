import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSpace } from '../lib/space.mjs';
import { migrateTasks } from '../lib/commands/migrate-tasks.mjs';

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
test('migration preserves tasks and history and refuses an open worktree', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-migrate-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'tool'), repo = join(home, 'repo');
  mkdirSync(join(repo, '.ag'), { recursive: true });
  mkdirSync(join(repo, 'docs', 'tasks'), { recursive: true });
  mkdirSync(root);
  writeFileSync(join(root, 'projects.yaml'), 'projects: {}\n');
  const space = initSpace({ root, home });
  for (const path of [repo, space]) {
    if (path === repo) git(path, 'init', '-q', '-b', 'main');
    git(path, 'config', 'user.name', 'test');
    git(path, 'config', 'user.email', 'test@example.invalid');
    git(path, 'config', 'commit.gpgsign', 'false');
  }
  writeFileSync(join(repo, '.ag', 'project.yaml'), 'tasks: docs/tasks\nindex: make index\ngates:\n  - { name: índice, run: make index }\n');
  writeFileSync(join(repo, 'docs/tasks/T-001.md'), '# Task\n');
  writeFileSync(join(repo, 'docs/tasks/INDEX.md'), 'index\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'original');
  const projects = { projects: { app: { home: repo, repos: { app: repo }, adapters: {} } } };
  const opts = { args: ['app'], home, projects, log() {} };
  const worktree = join(home, 'other');
  git(repo, 'worktree', 'add', '-qb', 'other', worktree);
  assert.throws(() => migrateTasks(opts), /worktrees/);
  git(repo, 'worktree', 'remove', worktree);
  migrateTasks(opts);
  assert.equal(readFileSync(join(space, 'tasks/app/T-001.md'), 'utf8'), '# Task\n');
  assert.match(git(space, 'log', '--format=%s', '--', 'tasks/app/T-001.md'), /importadas/);
  assert.equal(git(repo, 'ls-tree', '-r', '--name-only', 'HEAD', 'docs/tasks'), '');
  assert.match(git(repo, 'log', '--all', '--format=%s', '--', 'docs/tasks/T-001.md'), /original/);
  assert.match(readFileSync(join(repo, '.ag/project.yaml'), 'utf8'), /tasks_store: external/);
  assert.doesNotMatch(readFileSync(join(repo, '.ag/project.yaml'), 'utf8'), /índice|make index/);
});

test('migration retains a manually maintained INDEX.md when no index is configured', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-migrate-manual-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'tool'), repo = join(home, 'repo');
  mkdirSync(join(repo, '.ag'), { recursive: true }); mkdirSync(join(repo, 'docs/tasks'), { recursive: true }); mkdirSync(root);
  writeFileSync(join(root, 'projects.yaml'), 'projects: {}\n');
  const space = initSpace({ root, home });
  for (const path of [repo, space]) {
    if (path === repo) git(path, 'init', '-q', '-b', 'main');
    git(path, 'config', 'user.name', 'test'); git(path, 'config', 'user.email', 'test@example.invalid');
  }
  writeFileSync(join(repo, '.ag/project.yaml'), 'tasks: docs/tasks\n');
  writeFileSync(join(repo, 'docs/tasks/T-001.md'), '# Task\n');
  writeFileSync(join(repo, 'docs/tasks/INDEX.md'), 'manual importante\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'original');
  migrateTasks({ args: ['app'], home, projects: { projects: { app: { home: repo, repos: { app: repo }, adapters: {} } } }, log() {} });
  assert.equal(readFileSync(join(space, 'tasks/app/INDEX.md'), 'utf8'), 'manual importante\n');
});

test('failed migration preserves concurrent hook edits and permits safe manual retry', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-migrate-hook-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'tool'), repo = join(home, 'repo');
  mkdirSync(join(repo, '.ag'), { recursive: true }); mkdirSync(join(repo, 'docs/tasks'), { recursive: true }); mkdirSync(root);
  writeFileSync(join(root, 'projects.yaml'), 'projects: {}\n');
  const space = initSpace({ root, home });
  for (const path of [repo, space]) {
    if (path === repo) git(path, 'init', '-q', '-b', 'main');
    git(path, 'config', 'user.name', 'test'); git(path, 'config', 'user.email', 'test@example.invalid');
  }
  writeFileSync(join(repo, '.ag/project.yaml'), 'tasks: docs/tasks\n');
  writeFileSync(join(repo, 'docs/tasks/T-001.md'), '# Original\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'original');
  const hook = join(repo, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\nmkdir -p docs/tasks\nprintf "edição importante\\n" > docs/tasks/T-001.md\nexit 1\n'); chmodSync(hook, 0o755);
  const opts = { args: ['app'], home, projects: { projects: { app: { home: repo, repos: { app: repo }, adapters: {} } } }, log() {} };
  assert.throws(() => migrateTasks(opts), /alterações locais mantidas/);
  assert.equal(readFileSync(join(repo, 'docs/tasks/T-001.md'), 'utf8'), 'edição importante\n');
  assert.equal(readFileSync(join(space, 'tasks/app/T-001.md'), 'utf8'), '# Original\n');
  rmSync(hook); git(repo, 'restore', '--source=HEAD', '--staged', '--worktree', '--', 'docs/tasks', '.ag/project.yaml');
  migrateTasks(opts);
  assert.equal(readFileSync(join(space, 'tasks/app/T-001.md'), 'utf8'), '# Original\n');
});

test('migration removes an external generated index but preserves a same-named manual index', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-migrate-index-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'tool'), repo = join(home, 'repo');
  mkdirSync(join(repo, '.ag'), { recursive: true }); mkdirSync(join(repo, 'docs/tasks'), { recursive: true }); mkdirSync(root);
  writeFileSync(join(root, 'projects.yaml'), 'projects: {}\n');
  const space = initSpace({ root, home });
  for (const path of [repo, space]) {
    if (path === repo) git(path, 'init', '-q', '-b', 'main');
    git(path, 'config', 'user.name', 'test'); git(path, 'config', 'user.email', 'test@example.invalid');
  }
  writeFileSync(join(repo, '.ag/project.yaml'), 'tasks: docs/tasks\nindex: make index\nindex_file: docs/INDEX.md\n');
  writeFileSync(join(repo, 'docs/tasks/T-001.md'), '# Task\n');
  writeFileSync(join(repo, 'docs/tasks/INDEX.md'), 'manual\n');
  writeFileSync(join(repo, 'docs/INDEX.md'), 'gerado\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'original');
  migrateTasks({ args: ['app'], home, projects: { projects: { app: { home: repo, repos: { app: repo }, adapters: {} } } }, log() {} });
  assert.equal(readFileSync(join(space, 'tasks/app/INDEX.md'), 'utf8'), 'manual\n');
  assert.equal(git(repo, 'ls-tree', '--name-only', 'HEAD', 'docs/INDEX.md'), '');
});
