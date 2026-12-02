import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { taskContext } from '../project.mjs';
import { withLock } from '../lock.mjs';
import { execFileSync } from 'node:child_process';

export const taskLeasePath = (home, ref) => join(home, '.agent-setup', 'state', 'task-leases', `${createHash('sha256').update(ref).digest('hex')}.json`);
export const taskLeaseGuard = (ref) => `task-lease-${createHash('sha256').update(ref).digest('hex')}`;

/** Refuse writes from a different or unverified Herdr session; no lease leaves legacy use intact. */
export function assertTaskWriter(home, ref, env = process.env) {
  const file = taskLeasePath(home, ref);
  if (!existsSync(file)) return;
  const owner = JSON.parse(readFileSync(file, 'utf8'));
  if (!env.HERDR_ENV || owner.socket !== env.HERDR_SOCKET_PATH || owner.pane !== env.HERDR_PANE_ID) throw new Error(`${ref}: task reservada por ${owner.pane}; aguarde a liberação`);
  let agents;
  try { agents = JSON.parse(execFileSync('herdr', ['agent', 'list'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })).result.agents; } catch { throw new Error(`${ref}: não foi possível verificar a sessão proprietária`); }
  if (!agents?.some((agent) => agent.pane_id === owner.pane && agent.agent_session?.value === owner.session)) throw new Error(`${ref}: sessão proprietária não confirmada`);
}

export function taskLock({ args, home, cwd, projects, herdr, log }) {
  const [ref, mode = 'status'] = args;
  if (!ref || args.length > 2 || !['claim', 'release', 'status'].includes(mode)) throw new Error('uso: ag task-lock <task> claim|release|status');
  const ctx = taskContext({ projects, home, cwd, ref });
  if (!existsSync(ctx.taskFile)) throw new Error(`${ctx.ref}: task não encontrada`);
  const file = taskLeasePath(home, ctx.ref);
  return withLock(taskLeaseGuard(ctx.ref), () => {
    const current = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    if (mode === 'status') { log(current ? `${ctx.ref}: escritor ${current.pane} · ${current.agent}` : `${ctx.ref}: sem escritor registrado`); return 0; }
    if (!herdr.available() || !herdr.socketPath?.() || !herdr.currentPane?.()) throw new Error('abra o agente no Herdr para adquirir ou liberar a task');
    const socket = herdr.socketPath(), pane = herdr.currentPane();
    const own = herdr.agents().find((agent) => agent.pane_id === pane);
    const session = own?.agent_session?.value;
    if (!session || !own?.agent) throw new Error('sessão do escritor não identificada pelo Herdr');
    const same = current && current.socket === socket && current.pane === pane && current.session === session;
    if (mode === 'release') {
      if (!same) throw new Error('somente o escritor proprietário pode liberar esta task');
      rmSync(file); log(`${ctx.ref}: posse liberada`); return 0;
    }
    if (same) { log(`${ctx.ref}: posse já adquirida`); return 0; }
    if (current) {
      if (current.socket !== socket) throw new Error(`${ctx.ref}: escritor em outra sessão Herdr; estado incerto`);
      if (herdr.panes().some((item) => item.pane_id === current.pane)) throw new Error(`${ctx.ref}: já possui escritor no painel ${current.pane}`);
    }
    mkdirSync(join(home, '.agent-setup', 'state', 'task-leases'), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ ref: ctx.ref, socket, pane, session, agent: own.agent, since: new Date().toISOString() }));
    renameSync(temp, file);
    log(`${ctx.ref}: posse adquirida por ${pane}`);
    return 0;
  }, { home, timeoutMs: 5000 });
}
