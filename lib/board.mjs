import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadProject } from './project.mjs';
import { getField, getSection, readTask } from './task.mjs';
import { taskLeasePath } from './commands/task-lock.mjs';

// Template placeholders under Pendências, never real items.
const PLACEHOLDERS = ['pergunta fechada (recomendação: …)', 'serviço → `comando de login`'];
const DONE = /^(concluída|cancelada)/i;
const RUNNING = /^(implementando|verificada|aceite)/i;

// Qualify local references once; retain explicit project names across the whole portfolio.
export function taskReferences(value, project) {
  return [...new Set((value ?? '').match(/(?:[\w.-]+\/)?T-\d{3,}/g)?.map((ref) => ref.includes('/') ? ref : `${project}/${ref}`) ?? [])];
}

export function waitingDependencies(task, board) {
  const index = new Map(board.projects.flatMap((entry) => entry.tasks.map((item) => [item.ref, item])));
  return task.dependsOn.filter((ref) => !/^concluída/i.test(index.get(ref)?.status ?? ''));
}

// "- Decisão: …", and the variants agents write: "- **Decisão pendente (A5)**: …", "- **Acesso:** …".
// A label other than "pendente" or a reference like "(A5)" records a settled item ("aprovada D5").
const ITEM = /^-\s+(?:\*\*)?(Decisão|Acesso)\b([^:*]*)(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+)$/;
const OPEN_LABEL = /^(pendente\b.*|\([^)]*\))?$/i;
const SETTLED = /decidid|aprovad|resolvid|respondid/i;

/** Open decisions and missing accesses under Pendências (decided items start with "Decidido"). */
export function openItems(text) {
  const items = { Decisão: [], Acesso: [] };
  for (const line of (getSection(text, 'Pendências') ?? '').split('\n')) {
    const match = line.trim().match(ITEM);
    if (!match || PLACEHOLDERS.some((placeholder) => line.includes(placeholder))) continue;
    if (!OPEN_LABEL.test(match[2].trim()) || SETTLED.test(match[2])) continue;
    const label = match[2].trim().replace(/^pendente\s*/i, '');
    items[match[1]].push(`${label ? `${label} ` : ''}${match[3].trim()}`);
  }
  return { decisions: items.Decisão, accesses: items.Acesso };
}

/** When and which commits an automatic merge brought in, from the task's Merge block (or null). */
export function autoMerge(text) {
  const match = (getSection(text, 'Evidência') ?? '').match(/\*\*Merge\*\* automático em (\S+Z): ([^\n]+?)\.?$/m);
  return match ? { at: Date.parse(match[1]), commits: match[2] } : null;
}

/** Seconds since the task started: its `Iniciada:` field (ag run), or the commit older tasks have. */
function since(worktree, id, text) {
  const started = Date.parse(getField(text, 'Iniciada') ?? '');
  if (!Number.isNaN(started)) return Math.floor((Date.now() - started) / 1000);
  try {
    const at = execFileSync('git', ['-C', worktree, 'log', '-1', '--format=%at', `--grep=docs(${id}): implementando`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return at ? Math.floor(Date.now() / 1000) - Number(at) : null;
  } catch {
    return null;
  }
}

/**
 * Everything the captain shows, per project: each task's status from its worktree copy when one
 * exists (the main copy otherwise), its open decisions and accesses, the agent working on it,
 * and the anomalies (a running task without an agent, an agent without a worktree).
 */
export function collectBoard({ projects, home, herdr }) {
  const agents = herdr.available() ? herdr.agents().filter((agent) => agent.name) : null;
  const result = [];
  for (const [key, spec] of Object.entries(projects.projects)) {
    let project;
    try {
      project = loadProject(projects, key, home);
    } catch (error) {
      result.push({ key, error: error.message, tasks: [], anomalies: [], limit: spec.limit ?? 3 });
      continue;
    }
    const { config, homeName, tasksDir: dir } = project;
    const tasks = (existsSync(dir) ? readdirSync(dir) : [])
      .filter((name) => /^T-\d{3,}\.md$/.test(name))
      .sort()
      .map((name) => {
        const id = name.slice(0, -3);
        const worktree = join(home, '.agent-setup', 'worktrees', key, id, homeName);
        // An external task is one file for main and worktree; the worktree itself says it runs.
        const copy = config.external ? join(dir, name) : join(worktree, config.tasks, name);
        const inWorktree = config.external ? existsSync(worktree) : existsSync(copy);
        const task = readTask(inWorktree ? copy : join(dir, name));
        const agent = agents?.find((candidate) => candidate.name === `${key}-t${id.slice(2)}-impl`) ?? null;
        let writer = null;
        try { writer = JSON.parse(readFileSync(taskLeasePath(home, `${key}/${id}`), 'utf8')); } catch { /* no readable lease */ }
        return {
          id,
          ref: `${key}/${id}`,
          title: task.title.replace(/^T-\d+\s*[—-]\s*/, ''),
          status: task.status,
          size: task.size,
          risk: task.risk,
          dependsOn: taskReferences(getField(task.text, 'Depende de'), key),
          epic: taskReferences(getField(task.text, 'Épico'), key)[0] ?? null,
          inWorktree,
          agent,
          writer: writer ? { pane: writer.pane, agent: writer.agent } : null,
          since: inWorktree ? since(worktree, id, task.text) : null,
          ticket: (getField(task.text, 'Ticket') ?? '').replace(/^—$/, '') || null,
          autoMerge: autoMerge(task.text),
          ...openItems(task.text),
        };
      });
    const anomalies = [];
    if (agents) {
      for (const task of tasks.filter((entry) => entry.size !== 'G' && entry.inWorktree && RUNNING.test(entry.status) && !entry.agent))
        anomalies.push(`${task.ref} está ${task.status} sem implementador no Herdr (retome com o agente na worktree)`);
      for (const agent of agents.filter((entry) => entry.name.startsWith(`${key}-t`) && entry.name.endsWith('-impl')))
        if (!tasks.some((task) => task.agent === agent && task.inWorktree)) anomalies.push(`agente ${agent.name} sem worktree de task`);
    }
    result.push({ key, tasks, anomalies, limit: spec.limit ?? 3 });
  }
  const cleanReport = join(home, '.agent-setup', 'state', 'clean.txt');
  let captain = null;
  try { captain = JSON.parse(readFileSync(join(home, '.agent-setup', 'state', 'captain-lease.json'), 'utf8')); } catch { /* no readable lease */ }
  const leftovers = existsSync(cleanReport) ? readFileSync(cleanReport, 'utf8').split('\n').filter(Boolean).length : 0;
  return { projects: result, global: projects.limits.global, herdr: Boolean(agents), leftovers, captain: captain ? { pane: captain.pane, agent: captain.agent } : null };
}

const age = (seconds) => (seconds === null ? '' : seconds < 3600 ? ` · ${Math.max(1, Math.round(seconds / 60))} min` : ` · ${Math.floor(seconds / 3600)}h${String(Math.round((seconds % 3600) / 60)).padStart(2, '0')}`);

/** The captain's board: what needs the human first, then what runs, then what waits. */
export function formatBoard(board, { project } = {}) {
  const shown = board.projects.filter((entry) => !project || entry.key === project);
  if (project && !shown.length) throw new Error(`projeto desconhecido: ${project}`);
  const open = (entry) => entry.tasks.filter((task) => !DONE.test(task.status));
  const epicReady = (task) => {
    if (!task.epic) return true;
    const parent = board.projects.flatMap((entry) => entry.tasks).find((item) => item.ref === task.epic);
    return Boolean(parent && parent.ref.startsWith(`${task.ref.split('/')[0]}/`) && parent.size === 'G' && parent.inWorktree && /^implementando/i.test(parent.status));
  };
  const running = (entry) => entry.tasks.filter((task) => task.size !== 'G' && task.inWorktree && RUNNING.test(task.status));
  const totalRunning = board.projects.reduce((sum, entry) => sum + running(entry).length, 0);
  const all = shown.flatMap((entry) => open(entry));
  const lines = [];
  const decisions = all.filter((task) => task.decisions.length);
  const acceptance = all.filter((task) => /^revisada/i.test(task.status));
  const header = project ? `${project} · rodando ${running(shown[0]).length}/${shown[0].limit}` : `Portfólio · rodando ${totalRunning}/${board.global}`;
  lines.push(`${header} · decisões ${decisions.reduce((sum, task) => sum + task.decisions.length, 0)} · para aceite ${acceptance.length}`);
  if (board.captain) lines.push(`  captain: ${board.captain.agent} · ${board.captain.pane}`);
  if (!project)
    for (const entry of shown) {
      if (entry.error) {
        lines.push(`  ${entry.key}  ✗ ${entry.error}`);
        continue;
      }
      const tasks = open(entry);
      const count = (pattern) => tasks.filter((task) => pattern.test(task.status)).length;
      const ready = tasks.filter((task) => /^pronta/i.test(task.status) && task.size !== 'G' && epicReady(task) && !waitingDependencies(task, board).length).length;
      lines.push(`  ${entry.key}  rodando ${running(entry).length}/${entry.limit} · prontas ${ready} · bloqueadas ${count(/^bloqueada/i)} · rascunhos ${count(/^rascunho/i)}`);
    }
  const section = (title, items) => {
    if (!items.length) return;
    lines.push('', title, ...items.map((item) => `  ${item}`));
  };
  section('Decisões suas', decisions.flatMap((task) => task.decisions.map((text) => `${task.ref}  ${text}`)));
  section('Para aceite', acceptance.map((task) => `${task.ref}  ${task.title} · ag accept ${task.ref}${task.risk === 'alto' ? ' · risco alto' : ''}`));
  section('Escritores', all.filter((task) => task.writer).map((task) => `${task.ref}  ${task.writer.agent} · ${task.writer.pane}`));
  section('Acessos pendentes', all.flatMap((task) => task.accesses.map((text) => `${task.ref}  ${text}`)));
  section(
    'Rodando',
    shown.flatMap((entry) => running(entry)).map((task) => `${task.ref}  ${task.status}${task.agent ? ` · ${task.agent.name} ${task.agent.agent_status ?? ''}`.trimEnd() : ''}${age(task.since)}`),
  );
  section('Bloqueadas', all.filter((task) => /^bloqueada/i.test(task.status) && !task.decisions.length).map((task) => `${task.ref}  ${task.title}`));
  const ready = all.filter((task) => /^pronta/i.test(task.status) && task.size !== 'G');
  if (ready.length)
    lines.push(
      '',
      `Prontas: ${ready
        .map((task) => {
          const waiting = waitingDependencies(task, board).map((ref) => ref.startsWith(`${task.ref.split('/')[0]}/`) ? ref.split('/')[1] : ref);
          return !epicReady(task) ? `${task.ref} (aguarda início do épico)` : waiting.length ? `${task.ref} (espera ${waiting.join(', ')})` : task.ref;
        })
        .join(', ')}`,
    );
  const day = Date.now() - 24 * 3600 * 1000;
  section(
    'Auto-mergeadas (24h) — para desfazer, peça ao capitão para reverter esses commits',
    shown.flatMap((entry) => entry.tasks).filter((task) => task.autoMerge?.at > day).map((task) => `${task.ref}  ${task.title} · ${task.autoMerge.commits}`),
  );
  section('Anomalias', shown.flatMap((entry) => entry.anomalies));
  if (board.leftovers) lines.push('', `Limpeza: ${board.leftovers} item(ns) da semana → ag clean (veja) e ag clean --apply`);
  if (!board.herdr) lines.push('', '(fora do Herdr: agentes e limites não aparecem)');
  return lines.join('\n');
}
