import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, desiredState, inspect } from '../lib/links.mjs';

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'ag-links-'));
  const root = join(base, 'repo');
  const home = join(base, 'home');
  for (const skill of ['brief', 'review']) {
    mkdirSync(join(root, 'skills', skill), { recursive: true });
    writeFileSync(join(root, 'skills', skill, 'SKILL.md'), `# ${skill}\n`);
  }
  mkdirSync(join(root, 'global'), { recursive: true });
  writeFileSync(join(root, 'global', 'AGENTS.md'), '# global\n');
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'bin', 'ag'), '#!/usr/bin/env node\n');
  const agents = {
    harnesses: {
      claude: {
        bin: 'claude',
        instructions: { mode: 'import', path: '~/.claude/CLAUDE.md' },
        skills: '~/.claude/skills',
        project_skills: '.claude/skills',
      },
      codex: {
        bin: 'codex',
        instructions: { mode: 'link', path: '~/.codex/AGENTS.md' },
        skills: '~/.agents/skills',
        legacy_skills: '~/.codex/skills',
      },
      pi: { bin: 'pi', instructions: { mode: 'link', path: '~/.pi/agent/AGENTS.md' }, skills: '~/.agents/skills' },
      gemini: { bin: 'gemini', instructions: { mode: 'link', path: '~/.gemini/GEMINI.md' }, skills: '~/.gemini/skills' },
    },
    retiredSkills: ['task-review'],
  };
  const repo = join(base, 'app');
  mkdirSync(join(repo, '.agents', 'skills', 'app-backend'), { recursive: true });
  writeFileSync(join(repo, '.agents', 'skills', 'app-backend', 'SKILL.md'), '# app-backend\n');
  const projects = { projects: { app: { home: repo, repos: { app: repo } } } };
  const isInstalled = (bin) => bin !== 'gemini';
  return { root, home, repo, agents, projects, isInstalled };
}

test('desired state covers installed harnesses only, once per path', () => {
  const { root, home, agents, isInstalled } = fixture();
  const entries = desiredState({ root, home, agents, isInstalled });
  const paths = entries.map((entry) => entry.path);
  assert.equal(new Set(paths).size, paths.length);
  assert.ok(paths.includes(join(home, '.agents', 'skills', 'brief')));
  assert.ok(!paths.some((path) => path.includes('.gemini')));
  assert.ok(entries.some((entry) => entry.kind === 'import' && entry.path === join(home, '.claude', 'CLAUDE.md')));
  // A repo skill left in the legacy Codex folder would load twice, so it is retired.
  assert.ok(entries.some((entry) => entry.kind === 'retire' && entry.path === join(home, '.codex', 'skills', 'brief')));
});

test('apply links, imports once, backs up what is in the way and is idempotent', () => {
  const { root, home, agents, isInstalled } = fixture();
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), '@RTK.md');
  mkdirSync(join(home, '.codex', 'skills', 'brief'), { recursive: true });
  writeFileSync(join(home, '.codex', 'AGENTS.md'), '# old prefs\n');
  mkdirSync(join(home, '.agents', 'skills', 'task-review'), { recursive: true });
  const backupRoot = join(home, '.agent-setup', 'backups', 'now');
  const entries = desiredState({ root, home, agents, isInstalled });

  const dry = apply(entries, { home, backupRoot, dryRun: true });
  assert.ok(dry.length > 0);
  assert.equal(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'), '@RTK.md');

  apply(entries, { home, backupRoot });
  assert.ok(entries.every((entry) => inspect(entry) === 'ok'));
  assert.equal(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'), `@RTK.md\n@${join(root, 'global', 'AGENTS.md')}\n`);
  assert.equal(readlinkSync(join(home, '.codex', 'AGENTS.md')), join(root, 'global', 'AGENTS.md'));
  assert.equal(readFileSync(join(backupRoot, '.codex', 'AGENTS.md'), 'utf8'), '# old prefs\n');
  assert.ok(existsSync(join(backupRoot, '.codex', 'skills', 'brief')));
  assert.ok(existsSync(join(backupRoot, '.agents', 'skills', 'task-review')));
  assert.ok(lstatSync(join(home, '.local', 'bin', 'ag')).isSymbolicLink());

  assert.deepEqual(apply(entries, { home, backupRoot }), []);
});

test('project skills reach harnesses that do not read .agents/skills, through relative links', () => {
  const { root, home, repo, agents, projects, isInstalled } = fixture();
  const entries = desiredState({ root, home, agents, projects, isInstalled });
  apply(entries, { home, backupRoot: join(home, 'backup') });
  const link = join(repo, '.claude', 'skills', 'app-backend');
  assert.equal(readlinkSync(link), join('..', '..', '.agents', 'skills', 'app-backend'));
  assert.ok(existsSync(join(link, 'SKILL.md')));
  assert.ok(!entries.some((entry) => entry.project && entry.harness === 'codex'));
});

test('a tool-installed skill copied into the legacy Codex folder is retired as a duplicate', () => {
  const { root, home, agents, isInstalled } = fixture();
  for (const dir of [join(home, '.agents', 'skills', 'use-tool'), join(home, '.codex', 'skills', 'use-tool')]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# use-tool\n');
  }
  mkdirSync(join(home, '.codex', 'skills', 'only-legacy'), { recursive: true });
  writeFileSync(join(home, '.codex', 'skills', 'only-legacy', 'SKILL.md'), '# only-legacy\n');
  apply(desiredState({ root, home, agents, isInstalled }), { home, backupRoot: join(home, 'backup') });
  assert.ok(!existsSync(join(home, '.codex', 'skills', 'use-tool')));
  assert.ok(existsSync(join(home, 'backup', '.codex', 'skills', 'use-tool', 'SKILL.md')));
  assert.ok(existsSync(join(home, '.codex', 'skills', 'only-legacy', 'SKILL.md')));
});

test('a directory or a file where setup expects a file or a folder goes to the backup instead of aborting', () => {
  const { root, home, agents, isInstalled } = fixture();
  mkdirSync(join(home, '.claude', 'CLAUDE.md'), { recursive: true });
  mkdirSync(join(home, '.agents'), { recursive: true });
  writeFileSync(join(home, '.agents', 'skills'), 'not a folder\n');
  const backupRoot = join(home, 'backup');
  const entries = desiredState({ root, home, agents, isInstalled });
  apply(entries, { home, backupRoot });
  assert.equal(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'), `@${join(root, 'global', 'AGENTS.md')}\n`);
  assert.ok(lstatSync(join(backupRoot, '.claude', 'CLAUDE.md')).isDirectory());
  assert.equal(readFileSync(join(backupRoot, '.agents', 'skills'), 'utf8'), 'not a folder\n');
  assert.ok(entries.every((entry) => inspect(entry) === 'ok'));
});

test('setup refuses a clone path the import syntax cannot express, and a missing global file', () => {
  const { root, home, agents, isInstalled } = fixture();
  const spaced = join(root, '..', 'with space');
  mkdirSync(join(spaced, 'global'), { recursive: true });
  mkdirSync(join(spaced, 'skills'), { recursive: true });
  writeFileSync(join(spaced, 'global', 'AGENTS.md'), '# global\n');
  assert.throws(() => desiredState({ root: spaced, home, agents, isInstalled }), /tem espaço/);
  rmSync(join(root, 'global', 'AGENTS.md'));
  assert.throws(() => desiredState({ root, home, agents, isInstalled }), /não existe/);
});

test('a legacy folder that links to the current one is left alone, and an absolute project link is redone relative', () => {
  const { root, home, repo, agents, projects, isInstalled } = fixture();
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });
  symlinkSync(join(home, '.agents', 'skills'), join(home, '.codex', 'skills'));
  mkdirSync(join(repo, '.claude', 'skills'), { recursive: true });
  symlinkSync(join(repo, '.agents', 'skills', 'app-backend'), join(repo, '.claude', 'skills', 'app-backend'));
  const entries = desiredState({ root, home, agents, projects, isInstalled });
  assert.ok(!entries.some((entry) => entry.kind === 'retire' && entry.path.startsWith(join(home, '.codex', 'skills'))));
  apply(entries, { home, backupRoot: join(home, 'backup') });
  assert.ok(existsSync(join(home, '.agents', 'skills', 'brief', 'SKILL.md')));
  assert.equal(readlinkSync(join(repo, '.claude', 'skills', 'app-backend')), join('..', '..', '.agents', 'skills', 'app-backend'));
});
