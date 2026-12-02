import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, matchesGlob } from 'node:path';
import { withLock } from './lock.mjs';

const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Files changed but not committed (gates evaluate a commit, so check refuses to run with these). */
export function uncommittedFiles(cwd) {
  return git(cwd, ['status', '--porcelain', '--untracked-files=all'])
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3).split(' -> ').pop());
}

/** Files the task's commits changed since the base. */
export function changedFiles(cwd, base) {
  return git(cwd, ['diff', '--name-only', `${base}...HEAD`]).split('\n').map((file) => file.trim()).filter(Boolean).sort();
}

/**
 * Stable id of the task's change (`base...HEAD`, without the excluded paths): the same patch
 * keeps its id after a clean rebase, so an acceptance can tell whether the code it saw changed.
 */
export function taskPatchId(cwd, base, exclude = []) {
  const diff = execFileSync('git', ['-C', cwd, 'diff', `${base}...HEAD`, '--', '.', ...exclude.map((path) => `:(exclude)${path}`)], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (!diff.trim()) return 'vazio';
  // --verbatim: whitespace counts (indentation is behavior in Python and YAML); line numbers do not.
  return execFileSync('git', ['-C', cwd, 'patch-id', '--verbatim'], { input: diff, encoding: 'utf8' }).split(' ')[0].slice(0, 12);
}

/** Change types (ui, api, db…) whose path globs match any changed file. */
export function changeTypes(files, globsByType) {
  return Object.entries(globsByType)
    .filter(([, globs]) => files.some((file) => globs.some((glob) => matchesGlob(file, glob))))
    .map(([type]) => type);
}

export const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'go.sum', 'Cargo.lock', 'poetry.lock', 'uv.lock', 'Gemfile.lock'];

/**
 * Security gates every project gets, scoped to what the task changed so old debt never blocks it:
 * secrets in the task's commits, new vulnerable dependencies when a lockfile changed, and new
 * OWASP-pattern findings (semgrep against the base commit). `ag gate <name>` runs one.
 */
export function securityGates(files) {
  const gates = [
    { name: 'segredos', builtin: 'secrets' },
    { name: 'sast', builtin: 'sast', exclusive: true },
  ];
  if (files.some((file) => LOCKFILES.includes(basename(file)))) gates.splice(1, 0, { name: 'dependências', builtin: 'deps' });
  return gates;
}

/** Project gates that apply to these change types, then the built-in security gates. */
export function selectGates(config, files) {
  const types = changeTypes(files, config.changeTypes);
  const project = config.gates.filter((gate) => !gate.when || gate.when.some((type) => types.includes(type)));
  return { types, gates: [...project, ...securityGates(files)] };
}

/** KEY=VALUE lines printed by the project's env script (values never logged). */
export function loadTaskEnv(cwd, script, taskId) {
  if (!script) return {};
  const result = spawnSync('sh', ['-c', `${script} ${taskId}`], { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`env do projeto falhou (${script}): ${result.stderr.trim().split('\n').pop()}`);
  return Object.fromEntries(
    result.stdout
      .split('\n')
      .map((line) => line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/))
      .filter(Boolean)
      .map(([, key, value]) => [key, value]),
  );
}

export function osvIds(lockfile, cwd) {
  const result = spawnSync('osv-scanner', ['scan', 'source', '--format', 'json', '--lockfile', lockfile], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status === 128 && /No package sources found/.test(result.stderr)) return new Set();
  if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr.trim().split('\n').pop() || 'osv-scanner falhou');
  const report = JSON.parse(result.stdout || '{}');
  return new Set((report.results ?? []).flatMap((entry) => entry.packages ?? []).flatMap((pkg) => (pkg.vulnerabilities ?? []).map((vuln) => `${pkg.package.name}@${pkg.package.version} ${vuln.id}`)));
}

/**
 * Secrets in a commit range, one line per finding (rule, file:line, commit), never the value.
 * The repo's .gitleaks.toml, when present, is honored (gitleaks reads it from the root).
 */
export function gitleaksFindings(cwd, range) {
  const scratch = mkdtempSync(join(tmpdir(), 'ag-gitleaks-'));
  try {
    const report = join(scratch, 'report.json');
    const result = spawnSync('gitleaks', ['git', '--log-opts', range, '--redact', '--no-banner', '--no-color', '--report-format', 'json', '--report-path', report, '.'], { cwd, encoding: 'utf8' });
    if (result.status !== 0 && result.status !== 1) return { status: result.status, lines: [`gitleaks falhou: ${result.stderr.trim().split('\n').pop()}`] };
    const findings = JSON.parse(readFileSync(report, 'utf8') || '[]');
    return { status: findings.length ? 1 : 0, lines: findings.map((f) => `${f.RuleID} ${f.File}:${f.StartLine} (commit ${String(f.Commit).slice(0, 7)})`) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Runs a built-in gate; returns { status, output }. */
export function runBuiltin(name, { cwd, base, files }) {
  if (name === 'secrets') {
    const { status, lines } = gitleaksFindings(cwd, `${base}..HEAD`);
    return { status, output: lines.length ? `Segredos nos commits da task (regra arquivo:linha):\n${lines.join('\n')}` : 'Nenhum segredo nos commits da task.' };
  }
  if (name === 'deps') {
    // Only vulnerabilities the task introduces: compare each changed lockfile with the base.
    const lines = [];
    for (const lockfile of files.filter((file) => LOCKFILES.includes(basename(file)))) {
      const scratch = mkdtempSync(join(tmpdir(), 'ag-osv-'));
      try {
        const before = join(scratch, basename(lockfile));
        writeFileSync(before, spawnSync('git', ['-C', cwd, 'show', `${base}:${lockfile}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout ?? '');
        const old = osvIds(before, scratch);
        for (const id of osvIds(join(cwd, lockfile), cwd)) if (!old.has(id)) lines.push(`${lockfile}: ${id}`);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
    return { status: lines.length ? 1 : 0, output: lines.length ? `Vulnerabilidades novas:\n${lines.join('\n')}` : 'Nenhuma vulnerabilidade nova.' };
  }
  if (name === 'sast') {
    const result = spawnSync('semgrep', ['scan', '--config', 'p/owasp-top-ten', '--baseline-commit', base, '--metrics=off', '--error', '--quiet'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }
  throw new Error(`gate embutido desconhecido: ${name}`);
}

const tail = (text, lines = 40) => text.trimEnd().split('\n').slice(-lines).join('\n');

/**
 * Runs the gates in order and stops at the first failure (cheap gates come first, and only the
 * failure goes back to the agent). Each gate's full output goes to `logDir/<name>.log`.
 * Exclusive gates (heavy ones, like the browser suite) take a machine-wide lock per project.
 */
export function runGates({ cwd, base, files, gates, env, logDir, lockKey, home, log = () => {}, builtin = runBuiltin }) {
  mkdirSync(logDir, { recursive: true });
  const results = [];
  for (const gate of gates) {
    const logPath = join(logDir, `${gate.name}.log`);
    const started = Date.now();
    log(`→ ${gate.name}`);
    const execute = () =>
      gate.builtin
        ? builtin(gate.builtin, { cwd, base, files })
        : (({ status, stdout, stderr }) => ({ status, output: `${stdout}${stderr}` }))(
            spawnSync('sh', ['-c', gate.run], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }),
          );
    let outcome;
    try {
      outcome = gate.exclusive ? withLock(`${lockKey}-${gate.name}`, execute, { home, log }) : execute();
    } catch (error) {
      outcome = { status: 1, output: String(error.message) };
    }
    writeFileSync(logPath, outcome.output ?? '');
    const result = { name: gate.name, ok: outcome.status === 0, seconds: Math.round((Date.now() - started) / 1000), logPath };
    results.push(result);
    if (!result.ok) {
      result.tail = tail(outcome.output ?? '');
      break;
    }
  }
  for (const gate of gates.slice(results.length)) results.push({ name: gate.name, ok: null });
  return results;
}

/** Markdown table of a check run, for the task's Evidência section. */
export function gatesTable(results, { head, types, logBase }) {
  const rows = results.map((result) => {
    const mark = result.ok === null ? '– não rodou' : result.ok ? '✓' : '✗';
    const time = result.seconds === undefined ? '' : `${result.seconds}s`;
    const logLink = result.logPath ? `\`${logBase(result.logPath)}\`` : '';
    return `| ${result.name} | ${mark} | ${time} | ${logLink} |`;
  });
  return [
    `**Gates** em \`${head}\` (${new Date().toISOString().slice(0, 16).replace('T', ' ')}), mudanças: ${types.join(', ') || 'só docs/config'}`,
    '',
    '| Gate | Resultado | Tempo | Log |',
    '| --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}

export const readLog = (path) => readFileSync(path, 'utf8');
