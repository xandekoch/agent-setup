import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHerdr } from './herdr.mjs';

const [, , home, name] = process.argv;
if (home && /^[a-z][a-z0-9_-]*$/.test(name ?? '') && process.env.HERDR_ENV) {
  const record = join(home, '.agent-setup', 'state', 'owned-tabs', `${name}.json`);
  const herdr = createHerdr({ home, watch: false });
  const end = Date.now() + 8 * 60 * 60 * 1000;
  const timer = setInterval(() => {
    if (!existsSync(record) || Date.now() >= end) { clearInterval(timer); return; }
    try { herdr.closeFinishedAgents(); } catch { /* retry while Herdr is restarting */ }
  }, 3000);
}
