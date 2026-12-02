import { rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { collectEvidence, evidenceBlock } from '../evidence.mjs';
import { taskContext } from '../project.mjs';
import { getSection, isInvestigation, readTask, setOwnedBlock } from '../task.mjs';
import { changedFiles, gatesTable, loadTaskEnv, runGates, selectGates, uncommittedFiles } from '../gates.mjs';
import { acceptancePatch, acceptedPatch, requireWorktree, saveTask, shortHead, taskRepos } from '../cycle.mjs';
import { startLive } from '../live.mjs';
import { assertTaskWriter } from './task-lock.mjs';
import { assertEpicChildrenDone } from '../epic.mjs';
import { withLock } from '../lock.mjs';

function requireCommitted(worktree) {
  const pending = uncommittedFiles(worktree);
  if (pending.length)
    throw new Error(`commite antes de checar (os gates avaliam um commit):\n${pending.slice(0, 10).map((file) => `  ${file}`).join('\n')}`);
}

/** Runs one repo's gates for the task's current commit; returns { ok, results, types, head }. */
export function runCheck({ ctx, worktree, config = ctx.config, evidenceDir, home, log, builtin }) {
  requireCommitted(worktree);
  const base = config.base;
  const files = changedFiles(worktree, base);
  const { types, gates } = selectGates(config, files);
  const evidence = evidenceDir ?? join(worktree, '.ag', 'runs', ctx.id, 'evidence');
  // Gates may leave evidence per change type in AG_EVIDENCE_DIR/<type>/ (see lib/evidence.mjs).
  const env = { ...loadTaskEnv(worktree, config.env, ctx.id), AG_EVIDENCE_DIR: evidence, AG_TASK: ctx.id, AG_BASE: base, AG_CHANGE_TYPES: types.join(',') };
  const head = shortHead(worktree);
  log(`${ctx.ref} em ${head}: ${files.length} arquivo(s), mudanças ${types.join(', ') || 'só docs/config'}`);
  const live = startLive(home, ctx, 'check', 'Iniciando gates');
  let results;
  try { results = runGates({
    cwd: worktree,
    base,
    files,
    gates,
    env,
    logDir: join(worktree, '.ag', 'runs', ctx.id, 'check'),
    lockKey: ctx.project,
    home,
    log: (line) => { if (line.startsWith('→ ')) live.update(line.slice(2)); log(line); },
    builtin,
  }); } finally { live.close(); }
  return { ok: results.every((result) => result.ok), results, types, head };
}

/**
 * An investigation delivers its report, not code: the check asks for a filled "Relatório" and no
 * change outside the task files (repro scripts and logs live in the evidence folder).
 */
function investigationCheck({ ctx, task, name, path, config }) {
  requireCommitted(path);
  const code = changedFiles(path, config.base).filter((file) => !file.startsWith(`${config.tasks}/`) && file !== config.indexFile);
  const results = [{ name: 'sem código', ok: !code.length, tail: `investigação não muda código; tire do commit: ${code.slice(0, 10).join(', ')}` }];
  if (name === ctx.homeName) results.unshift({ name: 'relatório', ok: Boolean(getSection(task.text, 'Relatório')), tail: 'escreva a seção "## Relatório": causa, evidência, opções e recomendação' });
  return { results, types: ['investigação'], head: shortHead(path) };
}

/**
 * `ag check [task]`: the gates in code for the task's commit, cheapest first, stopping at the
 * first failure. The result table goes into the task (Evidência) and only the failure comes back.
 */
export async function checkTask({ args, home, cwd, projects, herdr, log, builtin }) {
  const ctx = taskContext({ projects, home, cwd, ref: args[0] });
  const task = readTask(ctx.worktreeFile);
  const check = () => checkTaskLocked({ ctx, task, home, projects, herdr, log, builtin });
  return task.size === 'G' ? withLock(`${ctx.project}-merge`, check, { home }) : check();
}

function checkTaskLocked({ ctx, task, home, projects, herdr, log, builtin }) {
  assertTaskWriter(home, ctx.ref);
  const worktree = requireWorktree(ctx);
  task = readTask(ctx.worktreeFile);
  assertEpicChildrenDone(ctx, task, projects, home, herdr);
  // Every repo the task touches runs its own adapter's gates, home repo first; the first red stops.
  const repos = taskRepos(ctx, task);
  const tables = [];
  let failed = null;
  // One evidence folder per task (every repo writes there), cleared so no stale artifact survives.
  // An investigation's evidence is the implementer's own (repro, logs): never cleared.
  const investigation = isInvestigation(task.text);
  const evidenceDir = join(worktree, '.ag', 'runs', ctx.id, 'evidence');
  if (!investigation) rmSync(evidenceDir, { recursive: true, force: true });
  for (const { name, path, config } of repos) {
    if (repos.length > 1) log(`— ${name}`);
    const { results, types, head } = investigation
      ? investigationCheck({ ctx, task, name, path, config })
      : runCheck({ ctx, worktree: path, config, evidenceDir, home, log, builtin });
    const table = gatesTable(results, { head, types, logBase: (file) => relative(path, file) });
    tables.push(repos.length > 1 ? table.replace('**Gates**', `**Gates** de ${name}`) : table);
    for (const result of results) log(`${result.ok === null ? '–' : result.ok ? '✓' : '✗'} ${result.name}${result.seconds !== undefined ? ` (${result.seconds}s)` : ''}`);
    const red = results.find((result) => result.ok === false);
    if (red) {
      failed = { ...red, path };
      break;
    }
  }
  const head = shortHead(worktree);
  // A green check on the very code you accepted (say, after a clean rebase) keeps your acceptance.
  const accepted = failed ? null : acceptedPatch(task.text);
  const keepAcceptance = accepted !== null && accepted === acceptancePatch(ctx, task);
  if (keepAcceptance) log('aceite mantido: o código da task é o mesmo que você aceitou');
  saveTask({
    ctx,
    cwd: worktree,
    text: setOwnedBlock(
      setOwnedBlock(task.text, 'Evidência', 'gates', tables.join('\n\n')),
      'Evidência',
      'coletada',
      evidenceBlock({ text: task.text, evidence: collectEvidence(evidenceDir), head, base: worktree }),
    ),
    status: failed ? 'implementando' : keepAcceptance ? 'aceite' : 'verificada',
    expectedText: task.text,
    message: `docs(${ctx.id}): check ${failed ? 'vermelho' : 'verde'} em ${head}`,
    log,
  });
  if (failed) {
    log(`\n${failed.name} falhou${failed.logPath ? `; log completo: ${failed.logPath}` : ''}\n${failed.tail}`);
    return 1;
  }
  log(`\nverde: rode ${keepAcceptance ? 'ag merge' : 'ag review'} ${ctx.ref}`);
  return 0;
}
