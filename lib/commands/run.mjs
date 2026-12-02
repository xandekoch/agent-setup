import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { taskContext } from '../project.mjs';
import { getField, readTask, setField } from '../task.mjs';
import { planDigest } from './approve-plan.mjs';
import { commitTaskFiles, git, regenerateIndex, saveTask } from '../cycle.mjs';
import { withLock } from '../lock.mjs';
import { assertTaskWriter } from './task-lock.mjs';
import { assertCaptain } from './captain.mjs';

const IMPLEMENTER = /-t\d+-impl$/;

/**
 * The cycle's logs and evidence (.ag/runs) never reach git: when the repo does not ignore them
 * (a work repo whose .gitignore you cannot change), ag adds them to its local, unversioned exclude.
 */
function ignoreRuns(worktree) {
  if (spawnSync('git', ['-C', worktree, 'check-ignore', '-q', '.ag/runs/x']).status === 0) return;
  const exclude = join(git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'info', 'exclude');
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `${existsSync(exclude) && !readFileSync(exclude, 'utf8').endsWith('\n') ? '\n' : ''}/.ag/runs/\n`);
}

/**
 * `ag run <task>`: one worktree per repo the task touches (same branch), the files a worktree
 * needs that git does not carry (.env), the project's prepare step, then the implementer role
 * in its own Herdr workspace. Refuses when the project or the machine is at its limit.
 */
export function runTask(options) {
  const { args, home, cwd, projects } = options;
  if (!options.byHuman) assertCaptain(home);
  const ctx = taskContext({ projects, home, cwd, ref: args[0] });
  assertTaskWriter(home, ctx.ref);
  return withLock(`task-start-${ctx.project}-${ctx.id}`, () => runTaskLocked(options), { home, timeoutMs: 0 });
}

function runTaskLocked({ args, flags, home, root, cwd, agents, projects, herdr, log }) {
  const ctx = taskContext({ projects, home, cwd, ref: args[0] });
  const homeWorktree = ctx.worktreeOf(ctx.homeName);
  if (existsSync(homeWorktree)) throw new Error(`${ctx.ref} já tem worktree em ${homeWorktree}`);
  const task = readTask(ctx.mainFile);
  if (task.size === 'G') throw new Error(`${ctx.ref}: épico: rode as tasks filhas`);
  const plan = planDigest(task.text);
  if (task.risk === 'alto' && plan && getField(task.text, 'Plano aprovado') !== plan) throw new Error(`${ctx.ref}: plano de alto risco precisa de aprovação atual; rode ag approve-plan ${ctx.ref}`);
  if (!/^pronta/i.test(task.status) && !flags.has('--force'))
    throw new Error(`${ctx.ref} está "${task.status}": termine o brief até "pronta" (ou use --force)`);

  if (herdr.available()) {
    const running = herdr.agents().filter((agent) => IMPLEMENTER.test(agent.name ?? ''));
    const mine = running.filter((agent) => agent.name.startsWith(`${ctx.project}-t`));
    const limit = ctx.spec.limit ?? 3;
    if (mine.length >= limit || running.length >= projects.limits.global)
      throw new Error(`sem vaga: ${ctx.project} ${mine.length}/${limit}, máquina ${running.length}/${projects.limits.global}; ${ctx.ref} espera`);
  }

  // The worktree branches from the base, so a task kept in the repo must be committed there first.
  const base = ctx.config.base;
  const taskPath = relative(ctx.homeRepo, ctx.mainFile);
  const paths = [taskPath, ...(ctx.config.indexFile ? [ctx.config.indexFile] : [])];
  if (!ctx.config.external && git(ctx.homeRepo, ['status', '--porcelain', '--', ...paths])) {
    if (git(ctx.homeRepo, ['branch', '--show-current']) !== base)
      throw new Error(`a task não está commitada e ${ctx.homeRepo} não está em ${base}: commite ${taskPath} em ${base}`);
    regenerateIndex(ctx.config, ctx.homeRepo, log);
    commitTaskFiles(ctx.homeRepo, ctx.config, ctx.mainFile, `docs(${ctx.id}): task pronta`);
    log(`commit da task em ${base}`);
  }

  const repoNames = task.repos.length ? task.repos : [ctx.homeName];
  for (const name of repoNames) if (!ctx.repos[name]) throw new Error(`repo "${name}" da task não está em projects.yaml (${ctx.project})`);
  let workspace = null;
  let pane = null;
  for (const name of [ctx.homeName, ...repoNames.filter((repo) => repo !== ctx.homeName)]) {
    const path = ctx.worktreeOf(name);
    mkdirSync(dirname(path), { recursive: true });
    if (name === ctx.homeName && herdr.available()) {
      ({ workspace, pane } = herdr.createWorktree({ repo: ctx.repos[name], branch: ctx.branch, base, path, label: `${ctx.project} ${ctx.id}` }));
    } else git(ctx.repos[name], ['worktree', 'add', '-q', '-b', ctx.branch, path, base]);
    for (const file of ctx.config.copy)
      if (existsSync(join(ctx.repos[name], file))) {
        mkdirSync(dirname(join(path, file)), { recursive: true });
        copyFileSync(join(ctx.repos[name], file), join(path, file));
      }
    if (ctx.config.prepare) {
      log(`preparando ${name}: ${ctx.config.prepare}`);
      const result = spawnSync('sh', ['-c', ctx.config.prepare], { cwd: path, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
      if (result.status !== 0) throw new Error(`prepare falhou em ${path}:\n${`${result.stdout}${result.stderr}`.trim().split('\n').slice(-20).join('\n')}`);
    }
    ignoreRuns(path);
    log(`worktree ${name}: ${path} (${ctx.branch})`);
  }

  const before = readTask(ctx.worktreeFile).text;
  const text = setField(before, 'Iniciada', new Date().toISOString().slice(0, 16).concat('Z'));
  saveTask({ ctx, cwd: homeWorktree, text, expectedText: before, status: 'implementando', message: `docs(${ctx.id}): implementando`, log });

  const where = repoNames.length > 1 ? ctx.root : homeWorktree;
  const prompt = `Use your \`implement\` skill on the task ${ctx.worktreeFile}. You are in its worktree ${where} on branch ${ctx.branch}${repoNames.length > 1 ? ` (repos: ${repoNames.join(', ')})` : ''}. Loop: implement and commit in small steps → \`ag check\` until green → \`ag review\`. Keep progress, decisions and evidence in the task file. If a product decision or an access is missing, write it under Pendências, set \`Status: bloqueada\` and stop.`;
  const implementer = agents.roles.implementer;
  if (!herdr.available()) {
    log(`abra ${implementer.harness} em ${where} e peça:\n${prompt}`);
    return 0;
  }
  const name = ctx.agentName('impl');
  herdr.startAgent({ name, kind: implementer.harness, pane });
  try { herdr.trackAgent?.(name, pane, ctx.worktreeFile); } catch (error) { log(`! não registrei a aba para fechamento automático: ${error.message}`); }
  herdr.prompt(name, prompt);
  log(`implementador ${name} (${implementer.harness}) trabalhando no workspace ${workspace}`);
  return 0;
}
