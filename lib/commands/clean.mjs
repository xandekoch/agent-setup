import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadProject } from '../project.mjs';
import { readTask } from '../task.mjs';
import { withLock } from '../lock.mjs';

const DONE = /^(concluída|cancelada)/i;
const git = (cwd, args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
const list = (dir) => (existsSync(dir) ? readdirSync(dir) : []);

// Heavy evidence a concluded task no longer needs; summaries, SQL and logs stay wherever they are.
const HEAVY = /\.(webm|mp4|png|jpe?g|zip)$|(^|\/)report\//i;
const KEEP = /\.(md|sql|log)$/i;
const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

/** Regular files under `dir`, never following a symlink (it could point outside the archive). */
function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const info = lstatSync(path);
    return info.isDirectory() ? walk(path) : info.isFile() ? [path] : [];
  });
}

/** The archived evidence of tasks concluded more than `days` ago: its heavy files and their size. */
export function expiredEvidence({ home, key, tasksDir, days }) {
  const archive = join(home, '.agent-setup', 'evidence', key);
  const cutoff = Date.now() - days * 86400 * 1000;
  return list(archive)
    .filter((id) => /^T-\d{3,}$/.test(id))
    .map((id) => ({ id, dir: join(archive, id), task: join(tasksDir, `${id}.md`) }))
    .filter(({ dir, task }) => statSync(dir).mtimeMs < cutoff && existsSync(task) && DONE.test(readTask(task).status))
    .map(({ id, dir }) => {
      const files = walk(dir).filter((path) => HEAVY.test(path.slice(dir.length + 1)) && !KEEP.test(path));
      return { id, files, bytes: files.reduce((sum, path) => sum + statSync(path).size, 0) };
    })
    .filter(({ files }) => files.length);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};

/**
 * `ag clean [--apply]`: lists what the cycle left behind and removes it only with --apply:
 * worktrees of concluded or cancelled tasks, task branches already merged into the base
 * (`git branch -d` refuses anything unmerged), locks whose owner died, and whatever the
 * project's own `clean` script reports (disposable databases, containers), given the tasks
 * still in progress.
 */
export async function cleanUp({ flags, home = homedir(), projects, log }) {
  let freed = 0;
  const apply = flags.has('--apply');
  const actions = [];
  const run = (label, fn) => {
    actions.push(label);
    if (apply) fn();
  };
  for (const [key, spec] of Object.entries(projects.projects)) {
    let project;
    try {
      project = loadProject(projects, key, home);
    } catch {
      continue;
    }
    const { config, repos, homeRepo, tasksDir } = project;
    const root = join(home, '.agent-setup', 'worktrees', key);
    const active = [];
    for (const id of list(root).filter((name) => /^T-\d{3,}$/.test(name))) {
      const mainFile = join(tasksDir, `${id}.md`);
      const status = existsSync(mainFile) ? readTask(mainFile).status : '';
      if (!DONE.test(status)) {
        active.push(id);
        continue;
      }
      for (const name of list(join(root, id)).filter((repo) => repos[repo]))
        run(`worktree ${key}/${id} (${name}, task ${status})`, () => {
          const result = git(repos[name], ['worktree', 'remove', join(root, id, name)]);
          if (result.status !== 0) log(`! ${key}/${id} ${name}: ${result.stderr.trim()} (resolva à mão)`);
        });
      if (apply) {
        try {
          rmdirSync(join(root, id));
        } catch {
          // something was left inside (a worktree git refused to remove): keep the folder
        }
      }
    }
    for (const repo of Object.values(repos)) {
      if (apply) git(repo, ['worktree', 'prune']);
      const merged = git(repo, ['branch', '--merged', config.base, '--list', `${key}/T-*`, '--format=%(refname:short)']).stdout.split('\n').filter(Boolean);
      for (const branch of merged.filter((name) => !active.includes(name.split('/')[1])))
        run(`branch ${branch} (já está em ${config.base}) em ${repo}`, () => git(repo, ['branch', '-q', '-d', branch]));
    }
    for (const { id, files, bytes } of expiredEvidence({ home, key, tasksDir, days: projects.retention?.evidenceDays ?? 90 })) {
      freed += bytes;
      run(`evidência pesada de ${key}/${id} (${files.length} arquivo(s), ${mb(bytes)}; resumo e SQL ficam)`, () => {
        for (const path of files) rmSync(path, { force: true });
      });
    }
    const script = config.clean;
    if (script) {
      const result = spawnSync('sh', ['-c', `${script} ${apply ? '--apply ' : ''}${active.join(' ')}`], { cwd: homeRepo, encoding: 'utf8' });
      for (const line of result.stdout.split('\n').filter(Boolean)) actions.push(`${key}: ${line}`);
      if (result.status !== 0) log(`! clean do projeto ${key} falhou: ${result.stderr.trim().split('\n').pop()}`);
    }
  }
  const locks = join(home, '.agent-setup', 'locks');
  for (const name of list(locks)) {
    if (name.endsWith('.recovery')) continue;
    let owner = 0;
    try {
      owner = Number(readFileSync(join(locks, name, 'pid'), 'utf8'));
    } catch {
      // no pid file: an interrupted acquire
    }
    if (owner && !alive(owner)) run(`lock ${name} (dono ${owner} encerrado)`, () => {
      try { withLock(name, () => {}, { home, timeoutMs: 0 }); }
      catch { log(`! lock ${name} mudou durante a limpeza; mantido`); }
    });
  }
  // The weekly job (`--report`) leaves the list where the board shows it; --apply clears it.
  const report = join(home, '.agent-setup', 'state', 'clean.txt');
  if (flags.has('--report') && actions.length) {
    mkdirSync(join(home, '.agent-setup', 'state'), { recursive: true });
    writeFileSync(report, `${actions.join('\n')}\n`);
  } else if (apply || !actions.length) rmSync(report, { force: true });
  if (!actions.length) {
    log('nada a limpar');
    return 0;
  }
  log(`${apply ? 'Removido' : 'Para remover (rode ag clean --apply)'}:\n${actions.map((action) => `  ${action}`).join('\n')}${freed ? `\n${apply ? 'Liberado' : 'Liberaria'}: ${mb(freed)} de evidência antiga.` : ''}`);
  return 0;
}
