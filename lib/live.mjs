import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const fileOf = (home, ctx) => join(home, '.agent-setup', 'state', 'live', ctx.project, `${ctx.id}.json`);
export function startLive(home, ctx, phase, detail) {
  const file = fileOf(home, ctx);
  mkdirSync(join(home, '.agent-setup', 'state', 'live', ctx.project), { recursive: true });
  const write = (message) => {
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ phase, detail: message, pid: process.pid, at: Date.now() }));
    renameSync(temp, file);
  };
  write(detail);
  return { update: write, close: () => { try { const current = JSON.parse(readFileSync(file, 'utf8')); if (current.pid === process.pid) rmSync(file, { force: true }); } catch {} } };
}
export function readLive(home, project, id) {
  const file = fileOf(home, { project, id });
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    process.kill(data.pid, 0);
    return { phase: data.phase, detail: data.detail, at: data.at };
  } catch { return null; }
}
