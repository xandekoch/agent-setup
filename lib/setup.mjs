import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { apply, desiredState } from './links.mjs';
import { isPinned, noMistakesVersion } from './no-mistakes.mjs';
import { hasBin } from './shell.mjs';

/**
 * Installs the setup on this machine, idempotently: builds the pinned no-mistakes from
 * source, then makes the desired state true (instructions, skills, `ag` on PATH),
 * moving anything in the way to a timestamped backup under ~/.agent-setup/backups.
 */
export function runSetup({ root, home, agents, projects, dryRun = false, log = console.log }) {
  const pinned = agents.tools.no_mistakes;
  if (!isPinned(noMistakesVersion(root, home), pinned.commit)) {
    log(`build no-mistakes ${pinned.commit.slice(0, 7)} (do código-fonte, fixado)`);
    if (!dryRun) {
      const result = spawnSync('go', ['install', `${pinned.module}@${pinned.commit}`], {
        stdio: 'inherit',
        env: { ...process.env, GOBIN: join(root, '.local', 'bin'), GOFLAGS: '-mod=readonly' },
      });
      if (result.status !== 0) throw new Error('falha ao compilar o no-mistakes (go install)');
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupRoot = join(home, '.agent-setup', 'backups', stamp);
  const entries = desiredState({ root, home, agents, projects, isInstalled: hasBin });
  const actions = apply(entries, { home, backupRoot, dryRun });
  for (const action of actions) log(`${dryRun ? '(dry-run) ' : ''}${action}`);
  if (!actions.length) log('links e instruções já estavam corretos');
  return actions;
}
