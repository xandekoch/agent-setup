import { spawnSync } from 'node:child_process';
import { taskContext } from '../project.mjs';
import { getSection, readTask } from '../task.mjs';
import { git, requireWorktree, saveTask } from '../cycle.mjs';
import { uncommittedFiles } from '../gates.mjs';
import { withLock } from '../lock.mjs';
import { assertTaskWriter } from './task-lock.mjs';
import { assertEpicChildrenDone } from '../epic.mjs';

/** A pushed branch is not a merged PR: confirm every repo, base and reviewed head. */
export function syncPr({ args, home, cwd, projects, herdr = { available: () => false }, log, gh = spawnSync }) {
  const ctx = taskContext({ projects, home, cwd, ref: args[0] });
  assertTaskWriter(home, ctx.ref);
  return withLock(`${ctx.project}-merge`, () => {
    const worktree = requireWorktree(ctx);
    const task = readTask(ctx.worktreeFile);
    if (!/^aguardando PR/i.test(task.status)) throw new Error(`${ctx.ref} não está aguardando merge de PR`);
    assertEpicChildrenDone(ctx, task, projects, home, herdr);
    const repos = [ctx.homeName, ...task.repos.filter((name) => name !== ctx.homeName)];
    let heads;
    try { heads = JSON.parse((getSection(task.text, 'Evidência') ?? '').match(/\*\*Heads dos PRs\*\*: `([^`]+)`/)?.[1]); }
    catch { throw new Error(`${ctx.ref}: commits enviados não estão registrados; verifique os PRs manualmente`); }
    if (repos.some((name) => !/^[0-9a-f]{40,64}$/.test(heads?.[name] ?? '') || git(ctx.worktreeOf(name), ['rev-parse', 'HEAD']) !== heads[name] || uncommittedFiles(ctx.worktreeOf(name)).length))
      throw new Error(`${ctx.ref}: código local mudou desde o envio; verifique antes de concluir`);
    for (const name of repos) {
      const path = ctx.worktreeOf(name);
      const result = gh('gh', ['pr', 'view', ctx.branch, '--json', 'state,baseRefName,headRefOid'], { cwd: path, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(`${name}: não foi possível verificar PR; confira gh auth status e a existência do PR`);
      let pr;
      try { pr = JSON.parse(result.stdout); } catch { throw new Error(`${name}: resposta inválida ao verificar PR`); }
      if (pr.baseRefName !== ctx.baseOf(name)) throw new Error(`${name}: PR aponta para ${pr.baseRefName}, esperado ${ctx.baseOf(name)}`);
      if (pr.headRefOid !== heads[name]) throw new Error(`${name}: branch do PR mudou desde a entrega; revisão necessária`);
      if (pr.state !== 'MERGED') throw new Error(`${name}: PR ainda não foi mergeado (${pr.state || 'estado desconhecido'})`);
    }
    saveTask({ ctx, cwd: worktree, text: task.text, expectedText: task.text, status: 'concluída', message: `docs(${ctx.id}): PRs mergeados`, log });
    log(`${ctx.ref}: todos os PRs foram mergeados nas bases configuradas`);
    return 0;
  }, { home });
}
