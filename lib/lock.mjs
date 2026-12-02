import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Runs `fn` holding a machine-wide lock (an atomic mkdir), so parallel tasks never merge at the
 * same time or run the heavy browser suite together. A lock whose owner died is taken over.
 */
export function withLock(name, fn, { home = homedir(), dir = join(home, '.agent-setup', 'locks'), timeoutMs = 60 * 60 * 1000, log = () => {} } = {}) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name.replace(/[^a-z0-9_-]/gi, '_'));
  const deadline = Date.now() + timeoutMs;
  let announced = false;
  for (;;) {
    try {
      mkdirSync(path);
      writeFileSync(join(path, 'pid'), String(process.pid));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = Number(readFileSafe(join(path, 'pid')));
      if (owner && !alive(owner)) {
        // Serialize recovery: another contender may have already replaced the stale lock.
        const recovery = `${path}.recovery`;
        try {
          mkdirSync(recovery);
        } catch (recoveryError) {
          if (recoveryError.code !== 'EEXIST') throw recoveryError;
          if (Date.now() > deadline) throw new Error(`lock ${name} em recuperação`);
          sleep(20);
          continue;
        }
        try {
          const current = Number(readFileSafe(join(path, 'pid')));
          if (current === owner && !alive(current)) rmSync(path, { recursive: true, force: true });
        } finally { rmSync(recovery, { recursive: true, force: true }); }
        continue;
      }
      if (Date.now() > deadline) throw new Error(`lock ${name} ocupado há mais de ${timeoutMs / 60000} min (pid ${owner})`);
      if (!announced) log(`aguardando ${name} (em uso pelo pid ${owner})`);
      announced = true;
    sleep(100);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
}

function readFileSafe(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}
