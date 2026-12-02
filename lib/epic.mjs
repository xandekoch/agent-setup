import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readTask } from './task.mjs';
import { collectBoard } from './board.mjs';

export function assertEpicActive(ctx, task) {
  if (!ctx.epic) return;
  if (!existsSync(ctx.epic.file)) throw new Error(`${ctx.ref}: épico ${ctx.epic.ref} não encontrado`);
  const parent = readTask(ctx.epic.file);
  if (parent.size !== 'G' || !/^implementando/i.test(parent.status)) throw new Error(`${ctx.ref}: inicie o épico ${ctx.epic.ref} antes da filha`);
  const repos = new Set([ctx.homeName, ...parent.repos]);
  for (const name of [ctx.homeName, ...task.repos]) {
    if (!repos.has(name)) throw new Error(`${ctx.ref}: repo ${name} não está no épico ${ctx.epic.ref}`);
    const path = ctx.epic.worktreeOf(name);
    if (!existsSync(path)) throw new Error(`${ctx.ref}: falta worktree do épico para ${name}`);
    const branch = spawnSync('git', ['-C', path, 'branch', '--show-current'], { encoding: 'utf8' });
    if (branch.status !== 0 || branch.stdout.trim() !== ctx.epic.branch) throw new Error(`${ctx.ref}: branch do épico inválida em ${name}`);
    const dirty = spawnSync('git', ['-C', path, 'status', '--porcelain'], { encoding: 'utf8' });
    if (dirty.status !== 0 || dirty.stdout.trim()) throw new Error(`${ctx.ref}: worktree do épico tem mudanças não commitadas em ${name}`);
  }
}

export function assertEpicChildrenDone(ctx, task, projects, home, herdr) {
  if (task.size !== 'G') return;
  const board = collectBoard({ projects, home, herdr });
  const broken = board.projects.filter((entry) => entry.error);
  if (broken.length) throw new Error(`${ctx.ref}: não foi possível verificar filhas nos projetos: ${broken.map((entry) => entry.key).join(', ')}`);
  const children = board.projects.flatMap((entry) => entry.tasks.filter((child) => child.epic === ctx.ref));
  if (!children.length || children.some((child) => !/^concluída/i.test(child.status)))
    throw new Error(`${ctx.ref}: conclua todas as tasks filhas antes de verificar ou entregar o épico`);
}
