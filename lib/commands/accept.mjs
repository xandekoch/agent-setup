import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { collectEvidence } from '../evidence.mjs';
import { taskContext } from '../project.mjs';
import { appendToSection, getSection, readTask, setOwnedBlock } from '../task.mjs';
import { acceptancePatch, checkedHeads, notifyImplementer, requireWorktree, sameCode, saveTask, taskRepos } from '../cycle.mjs';
import { lastRound } from '../review.mjs';
import { uncommittedFiles } from '../gates.mjs';

const today = () => new Date().toISOString().slice(0, 10);
const openOnMac = (path) => process.platform === 'darwin' && spawnSync('open', [path]);
const acceptTab = (ctx) => `${ctx.id} aceite`;
/** The acceptance tab lives in the task's worktree space, else in the project's (never the caller's). */
const acceptWorkspace = (ctx, worktree, herdr) => herdr.worktreeWorkspace(ctx.homeRepo, worktree) ?? herdr.projectWorkspace(ctx.homeRepo);

/**
 * Records the acceptance with the patch it saw, so a green check on the same code (after a clean
 * rebase) keeps it. `by` is "usuário" or "automático" (gates and every reviewer, see auto_merge).
 */
export function recordAcceptance({ ctx, worktree, task, by = 'usuário', detail = '', log }) {
  const repos = taskRepos(ctx, task);
  const checked = checkedHeads(task.text);
  const reviewed = lastRound(task.text).head;
  if (checked.length < repos.length || !reviewed || repos.some(({ path, config }, index) => uncommittedFiles(path).length || !sameCode(path, config, checked[index])) || !sameCode(worktree, ctx.config, reviewed))
    throw new Error(`${ctx.ref}: código mudou desde o check ou revisão; rode ag check e ag review antes do aceite`);
  const when = by === 'usuário' ? today() : new Date().toISOString().slice(0, 16).concat('Z');
  return saveTask({
    ctx,
    cwd: worktree,
    text: setOwnedBlock(task.text, 'Evidência', 'aceite', `**Aceite** ${by === 'usuário' ? 'do usuário' : 'automático'} em ${when}${detail ? `: ${detail}` : ''} (patch \`${acceptancePatch(ctx, task)}\`).`),
    expectedText: task.text,
    status: 'aceite',
    message: `docs(${ctx.id}): aceite ${by === 'usuário' ? 'do usuário' : 'automático'}`,
    log,
  });
}

/**
 * Ends the app `ag accept` left running in the task's tab, so its ports are free for the next e2e.
 * It may be in either space (the worktree's may have opened or closed since), so both are swept.
 */
function closeAcceptApp({ ctx, worktree, herdr, log }) {
  if (!ctx.config.accept || !herdr.available()) return;
  try {
    const spaces = new Set([herdr.worktreeWorkspace(ctx.homeRepo, worktree), herdr.projectWorkspace(ctx.homeRepo, { create: false })].filter(Boolean));
    const closed = [...spaces].reduce((sum, workspace) => sum + herdr.closeTabs({ workspace, label: acceptTab(ctx) }), 0);
    if (closed) log(`aba "${acceptTab(ctx)}" fechada (app de aceite encerrado)`);
  } catch (error) {
    log(`! não fechei a aba "${acceptTab(ctx)}": ${error.message} (feche à mão para liberar as portas)`);
  }
}

/**
 * `ag accept [task]`: brings the task's app up for you (the project's accept script, in a Herdr
 * tab of the task's workspace) and shows the acceptance script and evidence. Then
 * `--ok` records your acceptance, `--reject "<motivo>"` sends it back to the implementer; both
 * close the acceptance tab.
 */
export async function acceptTask({ args, flags, values, home, cwd, projects, herdr, log, opener = openOnMac }) {
  const ctx = taskContext({ projects, home, cwd, ref: args[0] });
  const worktree = requireWorktree(ctx);
  const task = readTask(ctx.worktreeFile);
  if (!/^(revisada|aceite)/i.test(task.status)) throw new Error(`${ctx.ref} está "${task.status}": o aceite vem depois de ag review aprovar`);

  if (flags.has('--ok')) {
    recordAcceptance({ ctx, worktree, task, log });
    closeAcceptApp({ ctx, worktree, herdr, log });
    log(`${ctx.ref} aceita: rode ag merge ${ctx.ref}`);
    return 0;
  }
  if (values['--reject'] !== undefined) {
    const reason = values['--reject'].trim();
    if (!reason) throw new Error('diga o motivo: ag accept <task> --reject "<motivo>"');
    saveTask({
      ctx,
      cwd: worktree,
      // Replacing the acceptance block keeps an earlier --ok from surviving the refusal.
      text: setOwnedBlock(appendToSection(task.text, 'Pendências', `- Recusado no aceite (${today()}): ${reason}`), 'Evidência', 'aceite', `**Recusada** no aceite em ${today()}.`),
      expectedText: task.text,
      status: 'implementando',
      message: `docs(${ctx.id}): recusada no aceite`,
      log,
    });
    closeAcceptApp({ ctx, worktree, herdr, log });
    notifyImplementer({ herdr, ctx, log, text: `O humano recusou ${ctx.ref} no aceite: "${reason}". Veja Pendências em ${ctx.worktreeFile}, corrija, rode ag check e ag review.` });
    return 0;
  }

  if (ctx.config.accept) {
    const command = `cd ${JSON.stringify(worktree)} && ${ctx.config.accept} ${ctx.id}`;
    if (herdr.available()) {
      const { pane } = herdr.createTab({ workspace: acceptWorkspace(ctx, worktree, herdr), cwd: worktree, label: acceptTab(ctx) });
      herdr.runInPane(pane, command);
      log(`app subindo na aba "${acceptTab(ctx)}" (${ctx.config.accept}); URL e login aparecem lá`);
    } else log(`suba o app: ${command}`);
  }
  log(`\nRoteiro de aceite (${ctx.worktreeFile}):\n${getSection(task.text, 'Roteiro de aceite') ?? '(a task não tem roteiro)'}`);
  log(`\nEvidência:\n${getSection(task.text, 'Evidência') ?? '(sem evidência)'}`);
  const evidence = collectEvidence(join(worktree, '.ag', 'runs', ctx.id, 'evidence'));
  for (const [type, entry] of Object.entries(evidence))
    if (entry.report) {
      opener(entry.report);
      log(`relatório de ${type} aberto: ${entry.report}`);
    }
  log(`\nDepois: ag accept ${ctx.ref} --ok   ou   ag accept ${ctx.ref} --reject "<motivo>"`);
  return 0;
}
