import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { taskContext } from '../project.mjs';
import { getSection, readTask, setField } from '../task.mjs';
import { saveTask } from '../cycle.mjs';

export function planDigest(text) {
  const plan = getSection(text, 'Plano');
  if (!plan || /^- Etapas, verificações e decisões de implementação serão registradas aqui\.$/.test(plan)) return null;
  return createHash('sha256').update(plan).digest('hex');
}

export async function approvePlan({ args, home, cwd, projects, log, expectedPlan }) {
  if (args.length !== 1) throw new Error('uso: ag approve-plan <task>');
  const ctx = taskContext({ projects, home, cwd, ref: args[0] });
  if (!existsSync(ctx.taskFile)) throw new Error(`${ctx.ref}: task não encontrada`);
  const task = readTask(ctx.taskFile), digest = planDigest(task.text);
  if (!digest) throw new Error(`${ctx.ref}: escreva um plano antes de aprovar`);
  if (expectedPlan !== undefined && getSection(task.text, 'Plano') !== expectedPlan) throw new Error('o plano mudou; recarregue e confira antes de aprovar');
  const current = { ...ctx, worktreeFile: ctx.taskFile };
  const repo = ctx.taskFile === ctx.mainFile ? ctx.homeRepo : ctx.worktreeOf(ctx.homeName);
  saveTask({ ctx: current, cwd: repo, text: setField(task.text, 'Plano aprovado', digest), expectedText: task.text, message: `docs(${ctx.id}): plano aprovado`, log });
  log(`${ctx.ref}: plano aprovado`);
  return 0;
}
