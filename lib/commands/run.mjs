import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { taskContext } from '../project.mjs';
import { getField, readTask, setField } from '../task.mjs';
import { planDigest } from './approve-plan.mjs';
import { commitTaskFiles, git, regenerateIndex, saveTask } from '../cycle.mjs';
import { withLock } from '../lock.mjs';
import { assertTaskWriter } from './task-lock.mjs';
import { collectBoard, waitingDependencies } from '../board.mjs';
import { assertCaptain } from './captain.mjs';
import { assertEpicActive } from '../epic.mjs';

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
  return withLock(`task-start-${ctx.project}-${ctx.id}`, () => withLock(`${ctx.project}-merge`, () => runTaskLocked(options), { home, timeoutMs: 0 }), { home, timeoutMs: 0 });
}

function runTaskLocked({ args, flags, home, root, cwd, agents, projects, herdr, log, epicStart = false }) {
  const ctx = taskContext({ projects, home, cwd, ref: args[0] });
  const homeWorktree = ctx.worktreeOf(ctx.homeName);
  if (existsSync(homeWorktree)) throw new Error(`${ctx.ref} já tem worktree em ${homeWorktree}`);
  const task = readTask(ctx.mainFile);
  if (task.size === 'G' && !epicStart) throw new Error(`${ctx.ref}: épico: rode as tasks filhas`);
  if (epicStart && task.size !== 'G') throw new Error(`${ctx.ref}: não é um épico G`);
  if (epicStart && ctx.epic) throw new Error(`${ctx.ref}: épicos aninhados ainda não são suportados`);
  if (epicStart && !ctx.config.external) throw new Error(`${ctx.ref}: épico exige tasks no espaço pessoal (tasks_store: external)`);
  assertEpicActive(ctx, task);
  const plan = planDigest(task.text);
  if (task.risk === 'alto' && plan && getField(task.text, 'Plano aprovado') !== plan) throw new Error(`${ctx.ref}: plano de alto risco precisa de aprovação atual; rode ag approve-plan ${ctx.ref}`);
  if (!/^pronta/i.test(task.status) && !flags.has('--force'))
    throw new Error(`${ctx.ref} está "${task.status}": termine o brief até "pronta" (ou use --force)`);

  const board = collectBoard({ projects, home, herdr });
  const entry = board.projects.find((project) => project.key === ctx.project);
  if (entry?.error) throw new Error(`não foi possível verificar dependências: ${entry.error}`);
  const boardTask = entry?.tasks.find((item) => item.ref === ctx.ref);
  if (!boardTask) throw new Error(`não foi possível verificar dependências de ${ctx.ref}`);
  const waiting = waitingDependencies(boardTask, board);
  if (waiting.length) throw new Error(`${ctx.ref} espera dependências concluídas: ${waiting.join(', ')}`);

  if (!epicStart && herdr.available()) {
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
  for (const name of [ctx.homeName, ...repoNames.filter((repo) => repo !== ctx.homeName)]) {
    const repo = ctx.repos[name];
    if (spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', `refs/heads/${ctx.branch}`]).status === 0)
      throw new Error(`${name}: branch ${ctx.branch} já existe; preserve e resolva antes de iniciar`);
    if (spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `${ctx.baseOf(name)}^{commit}`], { stdio: 'ignore' }).status !== 0)
      throw new Error(`${name}: base ${ctx.baseOf(name)} não existe`);
  }
  let workspace = null;
  let pane = null;
  for (const name of [ctx.homeName, ...repoNames.filter((repo) => repo !== ctx.homeName)]) {
    const path = ctx.worktreeOf(name);
    const repoBase = ctx.baseOf(name);
    mkdirSync(dirname(path), { recursive: true });
    if (name === ctx.homeName && herdr.available()) {
      ({ workspace, pane } = herdr.createWorktree({ repo: ctx.repos[name], branch: ctx.branch, base: repoBase, path, label: `${ctx.project} ${ctx.id}` }));
    } else git(ctx.repos[name], ['worktree', 'add', '-q', '-b', ctx.branch, path, repoBase]);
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

  if (epicStart) { log(`${ctx.ref}: branches do épico prontas; execute as tasks filhas`); return 0; }

  const where = repoNames.length > 1 ? ctx.root : homeWorktree;
  const prompt = `Use your \`implement\` skill on the task ${ctx.worktreeFile}. You are in its worktree ${where} on branch ${ctx.branch}${repoNames.length > 1 ? ` (repos: ${repoNames.join(', ')})` : ''}.${ctx.epic ? ` Epic context: ${ctx.epic.file}; research: ${join(home, '.agent-setup', 'research', ctx.epic.project, ctx.epic.id)}. Consult only what is relevant.` : ''} Loop: implement and commit in small steps → \`ag check\` until green → \`ag review\`. Keep progress, decisions and evidence in the task file. If a product decision or an access is missing, write it under Pendências, set \`Status: bloqueada\` and stop.`;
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
