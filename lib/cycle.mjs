import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { taskPatchId } from './gates.mjs';
import { getSection, readTask, setField } from './task.mjs';
import { assertTaskWriter, taskLeaseGuard } from './commands/task-lock.mjs';
import { withLock } from './lock.mjs';

export const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export const shortHead = (cwd) => git(cwd, ['rev-parse', '--short', 'HEAD']);

/** Regenerates the project's task index (when it has one) next to the task file. */
export function regenerateIndex(config, repoDir, log) {
  if (!config.index) return;
  const result = spawnSync('sh', ['-c', config.index], { cwd: repoDir, encoding: 'utf8' });
  if (result.status !== 0) log(`! índice de tasks não regenerado (${config.index}): ${result.stderr.trim().split('\n').pop()}`);
}

/** Commits only the task and its generated index, preserving other staged changes. */
export function commitTaskFiles(cwd, config, file, message) {
  const only = [relative(cwd, file)];
  if (config.indexFile && existsSync(join(cwd, config.indexFile))) only.push(config.indexFile);
  git(cwd, ['add', '--', ...only]);
  const staged = spawnSync('git', ['-C', cwd, 'diff', '--cached', '--quiet', '--', ...only]).status !== 0;
  if (staged) git(cwd, ['commit', '-q', '-m', message, '-m', 'Co-Authored-By: Codex <codex@openai.com>', '--', ...only]);
  return staged;
}

export function commitExternalTask(home, file, message) {
  const space = join(home, '.agent-setup');
  const path = relative(space, file);
  if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) throw new Error(`task externa fora do espaço: ${file}`);
  if (!existsSync(join(space, '.git'))) throw new Error('espaço sem Git: rode ag init');
  return commitTaskFiles(space, {}, file, message);
}

/** Writes the task file with an updated status, regenerates the index and commits both (never an external task). */
export function saveTask({ ctx, cwd, text, status, message, log, expectedText }) {
  return withLock(taskLeaseGuard(ctx.ref), () => {
    assertTaskWriter(ctx.home, ctx.ref);
    if (expectedText !== undefined && readFileSync(ctx.worktreeFile, 'utf8') !== expectedText) throw new Error(`${ctx.ref}: task mudou durante a operação; confira e tente novamente`);
    writeFileSync(ctx.worktreeFile, status ? setField(text, 'Status', status) : text);
    if (!ctx.config.external) {
      regenerateIndex(ctx.config, cwd, log);
      commitTaskFiles(cwd, ctx.config, ctx.worktreeFile, message);
    } else commitExternalTask(ctx.home, ctx.worktreeFile, message.replace(`(${ctx.id})`, `(${ctx.project}/${ctx.id})`));
    return readTask(ctx.worktreeFile);
  }, { home: ctx.home, timeoutMs: 5000 });
}

/** Commit each repo's last green check evaluated, in check order (home repo first). */
export const checkedHeads = (text) => [...(getSection(text, 'Evidência') ?? '').matchAll(/\*\*Gates\*\*(?: de \S+)? em `([0-9a-f]{7,40})`/g)].map((match) => match[1]);

/** True when no code (task files aside) changed between `from` and HEAD in this worktree. */
export function sameCode(path, config, from) {
  const exclude = [config.tasks, config.indexFile].filter(Boolean).map((file) => `:(exclude)${file}`);
  return Boolean(from) && spawnSync('git', ['-C', path, 'diff', '--quiet', from, 'HEAD', '--', '.', ...exclude]).status === 0;
}

/** The repos a task touches, home first, each with its worktree and adapter. */
export function taskRepos(ctx, task) {
  return [ctx.homeName, ...task.repos.filter((name) => name !== ctx.homeName)].map((name) => ({ name, path: ctx.worktreeOf(name), config: ctx.configOf(name) }));
}

/** Patch id of the task's code in every repo (task files excluded), as the acceptance records it. */
export function acceptancePatch(ctx, task, { baseOf } = {}) {
  return taskRepos(ctx, task)
    .map(({ name, path, config }) => taskPatchId(path, baseOf ? baseOf(name) : config.base, [config.tasks, config.indexFile].filter(Boolean)))
    .join(',');
}

/** Patch the recorded acceptance saw (null when there is none or it was refused). */
export function acceptedPatch(text) {
  return (getSection(text, 'Evidência') ?? '').match(/\*\*Aceite\*\*[^\n]*\(patch `([^`]+)`\)/)?.[1] ?? null;
}

/** The task's home worktree, or an error telling the human how to get one. */
export function requireWorktree(ctx) {
  const path = ctx.worktreeOf(ctx.homeName);
  if (!existsSync(path)) throw new Error(`${ctx.ref} não tem worktree: rode ag run ${ctx.ref}`);
  return path;
}

/** Asks the task's implementer (if it is running in Herdr) to act; otherwise tells the human. */
export function notifyImplementer({ herdr, ctx, text, log }) {
  const name = ctx.agentName('impl');
  if (herdr.available() && herdr.agents().some((agent) => agent.name === name)) {
    herdr.prompt(name, text);
    log(`→ avisado: ${name}`);
  } else log(`→ implementador não está rodando; peça a ele: ${text}`);
}

export const rel = (from, path) => relative(from, path);
