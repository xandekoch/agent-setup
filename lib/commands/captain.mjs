import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from '../lock.mjs';
import { execFileSync } from 'node:child_process';

export function assertCaptain(home, env = process.env) {
  const file = join(home, '.agent-setup', 'state', 'captain-lease.json');
  if (!existsSync(file)) return;
  const owner = JSON.parse(readFileSync(file, 'utf8'));
  if (!env.HERDR_ENV || owner.socket !== env.HERDR_SOCKET_PATH || owner.pane !== env.HERDR_PANE_ID) throw new Error(`captain ativo no painel ${owner.pane}; outra sessão não pode coordenar`);
  let agents;
  try { agents = JSON.parse(execFileSync('herdr', ['agent', 'list'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })).result.agents; } catch { throw new Error('não foi possível verificar a sessão do captain'); }
  if (!agents?.some((agent) => agent.pane_id === owner.pane && agent.agent_session?.value === owner.session)) throw new Error('sessão do captain não confirmada');
}

/** A captain claim belongs to a Herdr pane and session, never just a short-lived CLI PID. */
export function captainClaim({ args, home, herdr, log }) {
  const mode = args[0] ?? 'status';
  if (args.length > 1 || !['claim', 'release', 'status'].includes(mode)) throw new Error('uso: ag captain claim|release|status');
  const dir = join(home, '.agent-setup', 'state');
  const file = join(dir, 'captain-lease.json');
  return withLock('captain-lease-guard', () => {
    const current = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    if (mode === 'status') { log(current ? `captain: ${current.pane} · ${current.agent}` : 'nenhum captain registrado'); return 0; }
    if (!herdr.available() || !herdr.socketPath?.() || !herdr.currentPane?.()) throw new Error('abra o captain no Herdr para adquirir ou liberar a posse');
    const socket = herdr.socketPath(), pane = herdr.currentPane();
    const own = herdr.agents().find((agent) => agent.pane_id === pane);
    const session = own?.agent_session?.value;
    if (!session || !own?.agent) throw new Error('sessão do captain não identificada pelo Herdr');
    const same = current && current.socket === socket && current.pane === pane && current.session === session;
    if (mode === 'release') {
      if (!same) throw new Error('somente o captain proprietário pode liberar esta posse');
      rmSync(file); log('posse de captain liberada'); return 0;
    }
    if (same) { log('posse de captain já adquirida'); return 0; }
    if (current) {
      if (current.socket !== socket) throw new Error(`captain registrado em outra sessão Herdr (${current.pane}); estado anterior incerto`);
      if (herdr.panes().some((item) => item.pane_id === current.pane)) throw new Error(`captain já registrado no painel ${current.pane}; encerre a sessão anterior`);
    }
    mkdirSync(dir, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ socket, pane, session, agent: own.agent, since: new Date().toISOString() }));
    renameSync(temp, file);
    log(`posse de captain adquirida: ${pane}`);
    return 0;
  }, { home, timeoutMs: 5000 });
}
