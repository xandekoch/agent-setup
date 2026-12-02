import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ROOT } from '../config.mjs';
import { loadProject } from '../project.mjs';
import { gitleaksFindings, LOCKFILES, osvIds } from '../gates.mjs';
import { appendToSection, createTask, nextNumber, readTask, setField, setSection } from '../task.mjs';
import { commitExternalTask, regenerateIndex } from '../cycle.mjs';
import { withLock } from '../lock.mjs';
import { assertTaskWriter, taskLeaseGuard } from './task-lock.mjs';

const git = (cwd, args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const tail = (text, lines = 30) => text.trimEnd().split('\n').slice(-lines).join('\n');
const today = () => new Date().toISOString().slice(0, 10);

/** Default scanners; tests inject fakes. Each returns { findings: [text], state } for one checkout. */
export const scanners = {
  secrets({ cwd, since }) {
    const range = since ? `${since}..HEAD` : 'HEAD';
    const { status, lines } = gitleaksFindings(cwd, range);
    return status === 0 ? [] : [`Segredos em commits (${range}; regra arquivo:linha):\n${lines.slice(0, 30).join('\n')}${lines.length > 30 ? `\n… e mais ${lines.length - 30}` : ''}`];
  },
  deps({ cwd, known }) {
    const ids = new Set();
    for (const lockfile of readdirSync(cwd).filter((name) => LOCKFILES.includes(name))) for (const id of osvIds(join(cwd, lockfile), cwd)) ids.add(id);
    return { ids: [...ids], fresh: known ? [...ids].filter((id) => !known.includes(id)) : [] };
  },
  sast({ cwd, since }) {
    if (!since) return [];
    const result = spawnSync('semgrep', ['scan', '--config', 'p/owasp-top-ten', '--baseline-commit', since, '--metrics=off', '--error', '--quiet'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return result.status === 0 ? [] : [`Padrões OWASP novos desde ${since.slice(0, 7)}:\n${tail(`${result.stdout}${result.stderr}`)}`];
  },
};

/**
 * `ag security [projeto]` (the nightly loop): scans each repo's base branch in a throwaway
 * worktree and reports only what is new since the last sweep: secrets in new commits, newly
 * disclosed vulnerabilities in the dependencies, new OWASP-pattern findings. The first sweep
 * records a baseline. New findings become one high-risk draft task with a decision for the human
 * (appended to the open one, never a new task per night).
 */
export async function securitySweep({ args, home = homedir(), root = ROOT, projects, log, scan = scanners }) {
  const stateDir = join(home, '.agent-setup', 'state', 'security');
  mkdirSync(stateDir, { recursive: true });
  let alerts = 0;
  for (const [key, spec] of Object.entries(projects.projects).filter(([name]) => !args[0] || name === args[0])) {
    let project;
    try {
      project = loadProject(projects, key, home);
    } catch (error) {
      log(`${key}: ${error.message}`);
      continue;
    }
    const { config, homeRepo, repos, tasksDir } = project;
    const findings = [];
    const pendingStates = [];
    for (const [name, path] of Object.entries(repos)) {
      const statePath = join(stateDir, `${key}-${name}.json`);
      const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
      const scratch = mkdtempSync(join(tmpdir(), 'ag-security-'));
      const checkout = join(scratch, name);
      try {
        const added = git(path, ['worktree', 'add', '-q', '--detach', checkout, config.base]);
        if (added.status !== 0) throw new Error(added.stderr.trim());
        const head = git(checkout, ['rev-parse', 'HEAD']).stdout.trim();
        if (state?.commit === head && state.date === today()) continue;
        const since = state?.commit && git(checkout, ['merge-base', '--is-ancestor', state.commit, 'HEAD']).status === 0 ? state.commit : null;
        const deps = scan.deps({ cwd: checkout, known: state?.vulns ?? null });
        const repoFindings = [
          ...scan.secrets({ cwd: checkout, since }),
          ...(deps.fresh.length ? [`Vulnerabilidades novas nas dependências:\n${deps.fresh.join('\n')}`] : []),
          ...scan.sast({ cwd: checkout, since }),
        ];
        for (const finding of repoFindings) findings.push(`**${name}** (${head.slice(0, 7)}): ${finding}`);
        pendingStates.push([statePath, JSON.stringify({ commit: head, date: today(), vulns: deps.ids }, null, 2)]);
        log(`${key}/${name}: ${state ? `${repoFindings.length} achado(s) novo(s)` : `linha de base gravada (${deps.ids.length} vulnerabilidade(s) conhecida(s)${repoFindings.length ? `; ${repoFindings.length} achado(s) no histórico` : ''})`}`);
      } catch (error) {
        log(`${key}/${name}: varredura falhou: ${error.message}`);
      } finally {
        git(path, ['worktree', 'remove', '--force', checkout]);
        rmSync(scratch, { recursive: true, force: true });
      }
    }
    if (!findings.length) { for (const [path, state] of pendingStates) writeFileSync(path, state); continue; }
    alerts += findings.length;
    const dir = tasksDir;
    mkdirSync(dir, { recursive: true });
    withLock(`task-create-${key}`, () => {
    const open = readdirSync(dir)
      .filter((file) => /^T-\d{3,}\.md$/.test(file))
      .map((file) => readTask(join(dir, file)))
      .find((task) => /^Segurança: achados novos/.test(task.title.replace(/^T-\d+\s*[—-]\s*/, '')) && !/^(concluída|cancelada)/i.test(task.status));
    const block = `### Varredura de ${today()}\n\n${findings.join('\n\n')}`;
    if (open) {
      const ref = `${key}/${basename(open.path, '.md')}`;
      withLock(taskLeaseGuard(ref), () => {
        assertTaskWriter(home, ref);
        const current = readTask(open.path);
        writeFileSync(open.path, appendToSection(current.text, 'Evidência', block));
        if (config.external) commitExternalTask(home, open.path, `docs(${ref}): varredura de segurança`);
      }, { home, timeoutMs: 5000 });
      log(`${key}: achados acrescentados a ${basename(open.path)}`);
    } else {
      const path = createTask({ templatePath: join(root, 'templates', 'task.md'), dir, number: nextNumber(dir), title: `Segurança: achados novos na ${config.base}`, repo: Object.keys(spec.repos).join(', ') });
      let text = setField(readFileSync(path, 'utf8'), 'Risco', 'alto (segurança)');
      text = setSection(text, 'Objetivo', 'A varredura noturna (`ag security`) achou problemas novos na base. Confirme, corrija ou registre o risco aceito.');
      text = setSection(text, 'Pendências', '- Decisão: corrigir agora? (recomendação: sim, priorizar antes da próxima task)');
      writeFileSync(path, appendToSection(text, 'Evidência', block));
      if (config.external) commitExternalTask(home, path, `docs(${key}/${basename(path, '.md')}): task de segurança`);
      log(`${key}: ${basename(path)} criada (rascunho, risco alto)`);
    }
    regenerateIndex(config, homeRepo, log);
    }, { home });
    for (const [path, state] of pendingStates) writeFileSync(path, state);
  }
  return alerts ? 1 : 0;
}
