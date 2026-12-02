import { spawnSync } from 'node:child_process';

/** Whether a command is on PATH. */
export function hasBin(bin) {
  return spawnSync('sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' }).status === 0;
}

/** Runs a shell check quietly; true when it exits 0 within the timeout. */
export function succeeds(command, { timeout = 10_000, env = process.env } = {}) {
  return spawnSync('sh', ['-c', command], { stdio: 'ignore', timeout, env }).status === 0;
}

/** First line of a command's stdout, or null when it fails. */
export function firstLine(command, { env = process.env } = {}) {
  const result = spawnSync('sh', ['-c', command], { encoding: 'utf8', timeout: 10_000, env });
  return result.status === 0 ? (result.stdout.split('\n')[0] ?? '').trim() : null;
}
