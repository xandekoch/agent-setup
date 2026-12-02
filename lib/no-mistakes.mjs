import { homedir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from './config.mjs';
import { firstLine } from './shell.mjs';

/** The pinned, audited no-mistakes build lives inside this repo, off PATH; only `ag` calls it. */
export function noMistakesBin(root = ROOT) {
  return join(root, '.local', 'bin', 'no-mistakes');
}

/**
 * Environment for every no-mistakes call: state under ~/.agent-setup, telemetry and update
 * checks off, and the daemon started on demand instead of installed as a login service.
 */
export function noMistakesEnv(home = homedir(), base = process.env) {
  return {
    ...base,
    NM_HOME: join(home, '.agent-setup', 'no-mistakes'),
    NM_TEST_START_DAEMON: '1',
    NO_MISTAKES_TELEMETRY: '0',
    NO_MISTAKES_NO_UPDATE_CHECK: '1',
  };
}

/** Version line of the installed build, or null when it is missing. */
export function noMistakesVersion(root = ROOT, home = homedir()) {
  return firstLine(`'${noMistakesBin(root)}' --version`, { env: noMistakesEnv(home) });
}

/** Whether the installed build is the pinned commit (its version embeds the commit prefix). */
export function isPinned(version, commit) {
  return Boolean(version && commit && version.includes(commit.slice(0, 12)));
}
