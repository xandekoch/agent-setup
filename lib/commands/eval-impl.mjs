import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { loadProject, loadProjectConfig, taskContext } from '../project.mjs';
import { readTask, setSection } from '../task.mjs';
import { loadTaskEnv, uncommittedFiles } from '../gates.mjs';
import { parseReview, reviewArgv, reviewPrompt, runReviewer } from '../review.mjs';
import { commitExternalTask, commitTaskFiles, regenerateIndex } from '../cycle.mjs';
import { runCheck } from './check.mjs';

const run = (cwd, args, options = {}) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options });
const git = (cwd, args, options) => {
  const result = run(cwd, args, options);
  if (result.status !== 0) throw new Error(`git ${args.slice(0, 2).join(' ')}: ${result.stderr.trim()}`);
  return result.stdout.trim();
};
const sh = (cwd, command, env = {}) => spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 256 * 1024 * 1024 });
const tail = (result, lines = 15) => `${result.stdout}${result.stderr}`.trim().split('\n').slice(-lines).join('\n');

/**
 * One implementation eval (`evals/impl/<name>.yaml`): a real bug whose fix and tests are in the
 * history. Contestants start from a synthesized commit with the bug present and no history to
 * peek at; the tests that came with the real fix stay hidden until scoring.
 */
export function loadImplEval(root, name, home) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('nome de eval inválido');
  const personal = home && join(home, '.agent-setup', 'evals', 'impl', `${name}.yaml`);
  const file = personal && existsSync(personal) ? personal : join(root, 'evals', 'impl', `${name}.yaml`);
  if (!existsSync(file)) throw new Error(`eval desconhecido: ${file}`);
  const spec = parse(readFileSync(file, 'utf8'));
  for (const field of ['id', 'project', 'from', 'request', 'hidden_tests']) if (!spec[field]) throw new Error(`${file}: falta "${field}"`);
  const localContestants = home && join(home, '.agent-setup', 'evals', 'impl', 'contestants.yaml');
  const contestants = parse(readFileSync(localContestants && existsSync(localContestants) ? localContestants : join(root, 'evals', 'impl', 'contestants.yaml'), 'utf8'));
  return { ...spec, name, contestants, fix: spec.revert ?? spec.hidden_tests.from };
}

const number = (spec, label) => {
  const index = Object.keys(spec.contestants).indexOf(label);
  if (index < 0) throw new Error(`competidor desconhecido: ${label} (veja evals/impl/contestants.yaml: ${Object.keys(spec.contestants).join(', ')})`);
  return String(900 + spec.id * 10 + index);
};

function projectOf(spec, projects, home) {
  const { homeRepo: repo, homeName, tasksDir } = loadProject(projects, spec.project, home);
  return { repo, homeName, tasksDir };
}

/**
 * The contestants' starting point, built once per eval as an orphan commit (no history to read):
 * `from`, minus the `revert` fix when given, plus the `overlay` files from the current base
 * (the cycle's adapter and scripts an old tree lacks). Its adapter's base is the eval branch, so
 * ag diffs, reviews and scans only what a contestant wrote.
 */
export function buildBase({ spec, repo, log }) {
  const branch = `ag-eval/${spec.name}`;
  if (run(repo, ['rev-parse', '--verify', '-q', branch]).status === 0) return branch;
  const scratch = mkdtempSync(join(tmpdir(), 'ag-eval-base-'));
  const tree = join(scratch, 'tree');
  const overlayFrom = git(repo, ['rev-parse', spec.overlay_from ?? 'HEAD']);
  git(repo, ['worktree', 'add', '-q', '--detach', tree, spec.from]);
  try {
    if (spec.revert && run(tree, ['revert', '--no-commit', spec.revert]).status !== 0) throw new Error(`o revert de ${spec.revert} conflita com ${spec.from}: use o pai da correção como "from"`);
    for (const file of spec.overlay ?? []) git(tree, ['checkout', overlayFrom, '--', file]);
    const adapterPath = join(tree, '.ag', 'project.yaml');
    if (existsSync(adapterPath)) {
      const adapter = parse(readFileSync(adapterPath, 'utf8'));
      adapter.base = branch;
      if (spec.no_index) delete adapter.index;
      adapter.gates = (adapter.gates ?? []).filter((gate) => !(spec.skip_gates ?? []).includes(gate.name));
      writeFileSync(adapterPath, stringify(adapter));
    }
    git(tree, ['add', '-A']);
    const sha = git(tree, ['commit-tree', git(tree, ['write-tree']), '-m', `ag eval ${spec.name}: ponto de partida`]);
    git(repo, ['branch', branch, sha]);
    log(`ponto de partida ${branch} (${sha.slice(0, 7)}) a partir de ${spec.from}${spec.revert ? ` sem ${spec.revert}` : ''}`);
    return branch;
  } finally {
    run(repo, ['worktree', 'remove', '--force', tree]);
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Files git does not carry (.env) and the project's prepare step, as `ag run` does. */
function prepare({ repo, path, config, log }) {
  for (const file of config.copy)
    if (existsSync(join(repo, file))) {
      mkdirSync(dirname(join(path, file)), { recursive: true });
      copyFileSync(join(repo, file), join(path, file));
    }
  if (!config.prepare) return;
  log(`preparando: ${config.prepare}`);
  const result = sh(path, config.prepare);
  if (result.status !== 0) throw new Error(`prepare falhou em ${path}:\n${tail(result)}`);
}

/**
 * Runs the hidden tests in `path`, read from the original repo (a contestant's clone does not have
 * them), and puts back exactly what was there before; true when they pass.
 */
function hiddenTests({ spec, repo, path, config, id, log }) {
  const backups = spec.hidden_tests.paths.map((file) => ({ file, before: existsSync(join(path, file)) ? readFileSync(join(path, file)) : null }));
  try {
    for (const { file } of backups) {
      mkdirSync(dirname(join(path, file)), { recursive: true });
      writeFileSync(join(path, file), execFileSync('git', ['-C', repo, 'show', `${spec.hidden_tests.from}:${file}`], { maxBuffer: 64 * 1024 * 1024 }));
    }
    const result = sh(path, spec.hidden_tests.run, loadTaskEnv(path, config.env, id));
    log(`testes escondidos: ${result.status === 0 ? 'passaram' : `falharam\n${tail(result)}`}`);
    return result.status === 0;
  } finally {
    for (const { file, before } of backups) {
      if (before) writeFileSync(join(path, file), before);
      else if (existsSync(join(path, file))) unlinkSync(join(path, file));
    }
  }
}

/** `--verify`: the hidden tests must fail on the starting point and pass with the real fix. */
async function verify({ spec, repo, home, log }) {
  const branch = buildBase({ spec, repo, log });
  const scratch = mkdtempSync(join(tmpdir(), 'ag-eval-verify-'));
  const path = join(scratch, 'tree');
  git(repo, ['worktree', 'add', '-q', '--detach', path, branch]);
  try {
    const config = loadProjectConfig(path);
    prepare({ repo, path, config, log });
    const id = `T-${900 + spec.id * 10 + 9}`;
    const failsOnBase = !hiddenTests({ spec, repo, path, config, id, log });
    // Raw output: trimming would cut a patch whose last line is blank context (a single space).
    const patch = run(repo, ['show', '--format=', '--binary', spec.fix, '--', '.', ...spec.hidden_tests.paths.map((file) => `:(exclude)${file}`)]).stdout;
    const applied = run(path, ['apply', '--whitespace=nowarn'], { input: patch });
    if (applied.status !== 0) throw new Error(`a correção ${spec.fix} não aplica no ponto de partida: ${applied.stderr.trim()}`);
    const passesWithFix = hiddenTests({ spec, repo, path, config, id, log });
    log(`\n${failsOnBase && passesWithFix ? '✓ eval válido' : '✗ eval inválido'}: falha no ponto de partida ${failsOnBase ? '✓' : '✗'} · passa com a correção real ${passesWithFix ? '✓' : '✗'}`);
    return failsOnBase && passesWithFix ? 0 : 1;
  } finally {
    run(repo, ['worktree', 'remove', '--force', path]);
    rmSync(scratch, { recursive: true, force: true });
  }
}

const statePath = (home, spec, label) => join(home, '.agent-setup', 'state', 'eval', spec.name, `${label}.json`);

/** True when `path` is a contestant clone of this eval (never someone's task worktree). */
const isEvalClone = (path, spec) => existsSync(join(path, '.git')) && statSync(join(path, '.git')).isDirectory() && run(path, ['rev-parse', '--verify', '-q', `ag-eval/${spec.name}`]).status === 0;

/**
 * `--start <competidor>`: a clone holding only the starting point (no history to find the real fix
 * in, no remote to fetch it from), the task file, then the agent in its own Herdr tab.
 */
async function start({ spec, label, repo, homeName, home, herdr, root, tasksDir, log }) {
  const contestant = spec.contestants[label];
  const id = `T-${number(spec, label)}`;
  const ref = `${spec.project}/${id}`;
  if (existsSync(join(tasksDir, `${id}.md`))) throw new Error(`${spec.project} já tem uma task ${id}: mude o "id" do eval`);
  const branch = buildBase({ spec, repo, log });
  const path = join(home, '.agent-setup', 'worktrees', spec.project, id, homeName);
  if (existsSync(path)) throw new Error(`${label} já tem pasta em ${path} (ag eval impl ${spec.name} --clean para recomeçar)`);
  mkdirSync(dirname(path), { recursive: true });
  git(dirname(path), ['clone', '-q', '--no-local', '--single-branch', '--branch', branch, repo, path]);
  git(path, ['remote', 'remove', 'origin']);
  // Commits signed as in the original repo (its identity may be set only there).
  for (const key of ['user.name', 'user.email']) {
    const value = run(repo, ['config', key]).stdout.trim();
    if (value) git(path, ['config', key, value]);
  }
  git(path, ['checkout', '-q', '-b', ref]);
  const pane = herdr.available() ? herdr.createTab({ workspace: herdr.currentWorkspace(), cwd: path, label: `eval ${spec.name} ${label}` }).pane : null;
  const config = loadProjectConfig(path);
  prepare({ repo, path, config, log });

  const file = config.external ? join(tasksDir, `${id}.md`) : join(path, config.tasks, `${id}.md`);
  mkdirSync(dirname(file), { recursive: true });
  let text = readFileSync(join(root, 'templates', 'task.md'), 'utf8')
    .replace('T-NNN — <título curto>', `${id} — ${spec.title ?? spec.name}`)
    .replace(/^Status: .*$/m, 'Status: implementando')
    .replace(/^Tamanho: .*$/m, `Tamanho: ${spec.size ?? 'M'}`)
    .replace(/^Risco: .*$/m, `Risco: ${spec.risk ?? 'baixo'}`)
    .replace(/^Repos: .*$/m, `Repos: ${homeName}`);
  text = setSection(text, 'Objetivo', spec.request);
  text = setSection(text, 'Critérios de aceite', (spec.criteria ?? ['O problema relatado não acontece mais, provado por teste · evidência: API']).map((line, index) => `- [ ] A${index + 1} — ${line}`).join('\n'));
  text = setSection(text, 'Roteiro de aceite', '1. (eval: julgado pelos testes escondidos, pelos gates e por uma revisão neutra)');
  text = setSection(text, 'Pendências', '');
  if (config.external) text += `\n<!-- ag-eval:${spec.name}:${label} -->\n`;
  writeFileSync(file, text);
  regenerateIndex(config, path, log);
  if (config.external) commitExternalTask(home, file, `docs(${ref}): task de eval`);
  else commitTaskFiles(path, config, file, `docs(${id}): task`);

  mkdirSync(dirname(statePath(home, spec, label)), { recursive: true });
  writeFileSync(statePath(home, spec, label), JSON.stringify({ started: Date.now(), ref }, null, 2));
  const prompt = contestant.prompt.replaceAll('{task}', file).replaceAll('{worktree}', path).replaceAll('{request}', spec.request.trim());
  if (!herdr.available()) {
    log(`abra ${contestant.harness} em ${path} e peça:\n${prompt}`);
    return 0;
  }
  const agent = `${spec.project}-t${number(spec, label)}-impl`;
  herdr.startAgent({ name: agent, kind: contestant.harness, pane });
  herdr.prompt(agent, prompt);
  log(`${label} (${agent}) trabalhando em ${path}; quando terminar: ag eval impl ${spec.name} --score ${label}`);
  return 0;
}

/**
 * `--score <competidor>`: a neutral judge for what the contestant committed: the adapter's gates,
 * the hidden tests, one independent review with the same prompt for everyone, the diff size and
 * the time to its last commit. Appends a row to `evals/impl/results/<eval>.md`.
 */
async function score({ spec, label, home, projects, agents, root, log, builtin }) {
  const id = `T-${number(spec, label)}`;
  const ctx = taskContext({ projects, home, cwd: home, ref: `${spec.project}/${id}` });
  const path = ctx.worktreeOf(ctx.homeName);
  if (!existsSync(path)) throw new Error(`${label} não tem worktree: ag eval impl ${spec.name} --start ${label}`);
  const previousConfigOf = ctx.configOf;
  ctx.configOf = (name) => name === ctx.homeName ? ctx.config : previousConfigOf(name);
  if (uncommittedFiles(path).length) throw new Error(`${label} deixou mudanças sem commit em ${path}: o placar avalia commits`);
  const { config } = ctx;
  const head = git(path, ['rev-parse', '--short', 'HEAD']);
  const exclude = [config.tasks, config.indexFile].filter(Boolean).map((file) => `:(exclude)${file}`);
  const diff = git(path, ['diff', '--shortstat', `${config.base}...HEAD`, '--', '.', ...exclude]) || 'sem mudança';

  const gates = runCheck({ ctx, worktree: path, config, home, log, builtin });
  const red = gates.results.find((result) => result.ok === false);
  const hidden = hiddenTests({ spec, repo: projectOf(spec, projects, home).repo, path, config, id, log });

  const judge = { role: 'juiz', ...agents.roles[spec.judge ?? 'reviewer'] };
  const out = join(path, '.ag', 'runs', id, `juiz-${judge.harness}.md`);
  mkdirSync(dirname(out), { recursive: true });
  const prompt = reviewPrompt({ ref: ctx.ref, taskFile: ctx.worktreeFile, cwd: path, base: config.base, head, previousHead: null, round: 1, types: gates.types, task: readTask(ctx.worktreeFile), root });
  const { text } = await runReviewer({ argv: reviewArgv(agents.harnesses[judge.harness], judge, { prompt, out, root }), cwd: path, out, logPath: `${out}.log` });
  const review = parseReview(text);
  const findings = review?.findings ?? [];
  const serious = findings.filter((finding) => finding.severity >= 7).length;

  const state = existsSync(statePath(home, spec, label)) ? JSON.parse(readFileSync(statePath(home, spec, label), 'utf8')) : null;
  const last = Number(git(path, ['log', '-1', '--format=%ct'])) * 1000;
  const minutes = state ? Math.max(0, Math.round((last - state.started) / 60000)) : '?';
  const row = `| ${new Date().toISOString().slice(0, 10)} | ${label} | ${hidden ? '✓' : '✗'} | ${red ? `✗ ${red.name}` : '✓'} | ${review ? `${findings.length} (${serious} graves) · ${review.verdict}` : 'sem veredito'} | ${diff.replace(/^\s*\d+ files? changed, /, '')} | ${minutes} min | \`${head}\` |`;
  const results = join(home, '.agent-setup', 'evals', 'impl', 'results', `${spec.name}.md`);
  mkdirSync(dirname(results), { recursive: true });
  if (!existsSync(results))
    writeFileSync(results, `# ${spec.name}\n\n${spec.title ?? ''}\n\n| Data | Competidor | Testes escondidos | Gates | Revisão neutra (${judge.harness}) | Diff | Tempo | Commit |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n`);
  writeFileSync(results, `${readFileSync(results, 'utf8')}${row}\n`);
  log(`\n${row}\n(placar em ${results}; parecer do juiz em ${out})`);
  return 0;
}

/** `--clean`: removes the contestants' worktrees and branches and the eval's starting point. */
function clean({ spec, repo, homeName, home, herdr, log }) {
  for (const label of Object.keys(spec.contestants)) {
    const id = `T-${number(spec, label)}`;
    const path = join(home, '.agent-setup', 'worktrees', spec.project, id, homeName);
    if (!existsSync(path)) continue;
    // Only this eval's clones: a real task that happens to use the same id is never touched.
    if (!isEvalClone(path, spec)) {
      log(`! ${path} não é um clone deste eval: deixei como está`);
      continue;
    }
    const taskFile = join(home, '.agent-setup', 'tasks', spec.project, `${id}.md`);
    if (existsSync(taskFile) && readFileSync(taskFile, 'utf8').includes(`<!-- ag-eval:${spec.name}:${label} -->`)) {
      const space = join(home, '.agent-setup');
      const taskRel = `tasks/${spec.project}/${id}.md`;
      git(space, ['rm', '-q', '--', taskRel]);
      git(space, ['commit', '-q', '-m', `docs(${spec.project}/${id}): limpar task de eval`, '-m', 'Co-Authored-By: Codex <codex@openai.com>', '--', taskRel]);
    }
    if (herdr.available()) herdr.closeTabs({ workspace: herdr.currentWorkspace(), label: `eval ${spec.name} ${label}` });
    rmSync(dirname(path), { recursive: true, force: true });
    rmSync(statePath(home, spec, label), { force: true });
    log(`removido ${label} (${spec.project}/${id})`);
  }
  if (run(repo, ['branch', '-D', `ag-eval/${spec.name}`]).status === 0) log(`removido o ponto de partida ag-eval/${spec.name}`);
  log('bancos descartáveis das tasks T-9NN: ag clean --apply');
  return 0;
}

/**
 * `ag eval impl <eval> --verify | --start <competidor> | --score <competidor> | --clean`:
 * compares whole setups (our cycle, a skill pack, both) on real bugs with a known answer.
 */
export async function evalImpl({ args, flags, values, home, root, projects, agents, herdr, log, builtin }) {
  const name = args[1];
  if (!name) throw new Error('uso: ag eval impl <eval> --verify | --start <competidor> | --score <competidor> | --clean');
  const spec = loadImplEval(root, name, home);
  const { repo, homeName, tasksDir } = projectOf(spec, projects, home);
  if (flags.has('--verify')) return verify({ spec, repo, home, log });
  if (flags.has('--clean')) return clean({ spec, repo, homeName, home, herdr, log });
  if (values['--start']) return start({ spec, label: values['--start'], repo, homeName, home, herdr, root, tasksDir, log });
  if (values['--score']) return score({ spec, label: values['--score'], home, projects, agents, root, log, builtin });
  throw new Error('diga o passo: --verify, --start <competidor>, --score <competidor> ou --clean');
}
