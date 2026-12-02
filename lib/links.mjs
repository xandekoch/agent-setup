import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { expandHome } from './config.mjs';

function stat(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** Whether `path` is (or links to) a directory. */
export const isDir = (path) => stat(path)?.isDirectory() ?? false;
const isFile = (path) => stat(path)?.isFile() ?? false;

/** Skill folders (a directory with a SKILL.md) directly under `dir`; [] when it isn't a directory. */
export function listSkills(dir) {
  if (!isDir(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && existsSync(join(dir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Everything setup makes true on this machine, derived from agents.yaml and projects.yaml: the
 * global instructions linked or imported by each installed harness, every skill linked into each
 * harness's skill folder, each project's `.agents/skills` exposed to harnesses that don't read it,
 * `ag` on PATH, and duplicate or retired skills moved away.
 * `ag setup` applies it and `ag doctor` checks it, so the two can never disagree.
 */
export function desiredState({ root, home, agents, projects = { projects: {} }, isInstalled }) {
  const entries = [];
  const seen = new Set();
  const add = (entry) => {
    if (seen.has(entry.path)) return;
    seen.add(entry.path);
    entries.push(entry);
  };
  const personalInstructions = join(home, '.agent-setup', 'AGENTS.md');
  const instructions = existsSync(personalInstructions) ? personalInstructions : join(root, 'global', 'AGENTS.md');
  if (!existsSync(instructions)) throw new Error(`${instructions} não existe: restaure o arquivo (git -C ${root} status)`);
  const skills = listSkills(join(root, 'skills'));
  const skillDirs = new Set();
  add({ kind: 'link', path: join(home, '.local', 'bin', 'ag'), source: join(root, 'bin', 'ag') });
  for (const [name, harness] of Object.entries(agents.harnesses)) {
    if (!isInstalled(harness.bin)) continue;
    const path = expandHome(harness.instructions.path, home);
    if (harness.instructions.mode === 'import' && /\s/.test(instructions))
      throw new Error(`${instructions} tem espaço, e o import "@caminho" de ${name} para no primeiro espaço: clone o agent-setup num caminho sem espaços`);
    add(
      harness.instructions.mode === 'import'
        ? { kind: 'import', path, line: `@${instructions}`, harness: name }
        : { kind: 'link', path, source: instructions, harness: name },
    );
    const dir = expandHome(harness.skills, home);
    skillDirs.add(dir);
    for (const skill of skills)
      add({ kind: 'link', path: join(dir, skill), source: join(root, 'skills', skill), harness: name, skill });
    if (!harness.project_skills) continue;
    // Relative links, committed with the repo, so clones and worktrees keep working.
    for (const [project, spec] of Object.entries(projects.projects))
      for (const repo of Object.values(spec.repos).map((path) => expandHome(path, home)))
        for (const skill of listSkills(join(repo, '.agents', 'skills')))
          add({
            kind: 'link',
            relative: true,
            path: join(repo, harness.project_skills, skill),
            source: join(repo, '.agents', 'skills', skill),
            harness: name,
            project,
          });
  }
  for (const dir of skillDirs)
    for (const skill of agents.retiredSkills) add({ kind: 'retire', path: join(dir, skill), skill });
  // A copy in the harness's legacy folder of a skill it already loads (ours or one installed by
  // a tool, like Railway's) loads twice; retired skills go too.
  for (const harness of Object.values(agents.harnesses)) {
    if (!harness.legacy_skills || !isInstalled(harness.bin)) continue;
    const legacy = expandHome(harness.legacy_skills, home);
    // A legacy folder that is a link to the current one is the same folder, not a copy.
    if (sameDir(legacy, expandHome(harness.skills, home))) continue;
    const loaded = [...skills, ...listSkills(expandHome(harness.skills, home)), ...agents.retiredSkills];
    for (const skill of new Set(loaded)) add({ kind: 'retire', path: join(legacy, skill), skill });
  }
  return entries;
}

function sameDir(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

function exists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** `ok` when already true, `missing` when it can simply be created, `conflict` when something else is there. */
export function inspect(entry) {
  if (entry.kind === 'retire') return exists(entry.path) ? 'pending' : 'ok';
  if (entry.kind === 'import') {
    if (!exists(entry.path)) return 'missing';
    // A directory or a dangling link where the instructions file should be is in the way.
    if (!isFile(entry.path)) return 'conflict';
    const lines = readFileSync(entry.path, 'utf8').split('\n').map((line) => line.trim());
    return lines.includes(entry.line) ? 'ok' : 'missing';
  }
  if (!exists(entry.path)) return 'missing';
  if (!lstatSync(entry.path).isSymbolicLink()) return 'conflict';
  const target = readlinkSync(entry.path);
  // Links committed to a repo must stay relative, or clones and worktrees point elsewhere.
  if (entry.relative && isAbsolute(target)) return 'conflict';
  const absolute = isAbsolute(target) ? target : resolve(dirname(entry.path), target);
  return absolute === entry.source ? 'ok' : 'conflict';
}

function backupPath(path, home, backupRoot) {
  const inside = relative(home, path);
  return join(backupRoot, inside.startsWith('..') ? path.replace(/^\//, '') : inside);
}

/**
 * Makes the desired state true. Nothing is deleted: whatever is in the way is moved to
 * `backupRoot` (files edited in place are copied there first). Returns what it did.
 */
export function apply(entries, { home, backupRoot, dryRun = false }) {
  const actions = [];
  const moveAway = (path) => {
    const target = backupPath(path, home, backupRoot);
    actions.push(`backup ${path} → ${target}`);
    if (dryRun) return;
    mkdirSync(dirname(target), { recursive: true });
    renameSync(path, target);
  };
  for (const entry of entries) {
    const state = inspect(entry);
    if (state === 'ok') continue;
    if (entry.kind === 'retire') {
      moveAway(entry.path);
      continue;
    }
    if (entry.kind === 'import') {
      if (state === 'conflict') moveAway(entry.path);
      actions.push(`import ${entry.line} into ${entry.path}`);
      if (dryRun) continue;
      // A file symlinked from dotfiles gets the line in the dotfile itself, where its owner keeps it.
      if (exists(entry.path)) {
        const target = backupPath(entry.path, home, backupRoot);
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(entry.path, target);
        const current = readFileSync(entry.path, 'utf8');
        appendFileSync(entry.path, `${current.endsWith('\n') || !current ? '' : '\n'}${entry.line}\n`);
      } else {
        mkdirSync(dirname(entry.path), { recursive: true });
        writeFileSync(entry.path, `${entry.line}\n`);
      }
      continue;
    }
    if (state === 'conflict') moveAway(entry.path);
    // A file where the skill folder should be is in the way too.
    if (exists(dirname(entry.path)) && !isDir(dirname(entry.path))) moveAway(dirname(entry.path));
    actions.push(`link ${entry.path} → ${entry.source}`);
    if (dryRun) continue;
    mkdirSync(dirname(entry.path), { recursive: true });
    symlinkSync(entry.relative ? relative(dirname(entry.path), entry.source) : entry.source, entry.path);
  }
  return actions;
}
