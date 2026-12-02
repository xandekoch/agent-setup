import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parse } from 'yaml';
import { expandHome } from './config.mjs';
import { getField, parseTaskRef } from './task.mjs';

const fail = (file, message) => {
  throw new Error(`${file}: ${message}`);
};

/**
 * The repo's adapter (`.ag/project.yaml`; or the `adapter:` file projects.yaml names, for repos
 * that cannot hold it): where tasks live, the gates and when each runs, how to prepare a worktree
 * and bring the app up. Validated here so commands can trust it.
 */
export function loadProjectConfig(repo, { adapter } = {}) {
  const own = join(repo, '.ag', 'project.yaml');
  const file = existsSync(own) ? own : adapter && existsSync(adapter) ? adapter : null;
  if (!file) throw new Error(`${own} não existe${adapter ? ` (nem ${adapter})` : ''}: copie templates/project.yaml do agent-setup e ajuste`);
  const data = parse(readFileSync(file, 'utf8')) ?? {};
  if (data.tasks_store && !['repo', 'external'].includes(data.tasks_store)) fail(file, 'tasks_store must be repo or external');
  const external = data.tasks_store === 'external';
  if (!external && !data.tasks) fail(file, 'needs "tasks" (folder of task files) or tasks_store: external');
  const changeTypes = data.change_types ?? {};
  const gates = data.gates ?? [];
  for (const gate of gates) {
    if (!gate.name || !gate.run) fail(file, 'each gate needs "name" and "run"');
    for (const type of gate.when ?? [])
      if (!changeTypes[type]) fail(file, `gate ${gate.name} uses unknown change type "${type}"`);
  }
  if (data.mode && !['local', 'pr'].includes(data.mode)) fail(file, 'mode must be local (merge into the base here) or pr (prepare a pull request)');
  return {
    tasks: external ? null : data.tasks,
    external,
    tasksDir: data.tasks_dir ?? null,
    base: data.base ?? 'main',
    mode: data.mode ?? 'local',
    index: external ? null : data.index ?? null,
    indexFile: !external && data.index ? data.index_file ?? join(data.tasks, 'INDEX.md') : null,
    copy: data.copy ?? [],
    prepare: data.prepare ?? null,
    env: data.env ?? null,
    accept: data.accept ?? null,
    clean: data.clean ?? null,
    changeTypes,
    gates,
  };
}

/** Absolute folder of a project's task files: in its home repo, or outside git (`tasks_store: external`). */
export function tasksDirOf(config, { repo, key, home }) {
  return config.external ? expandHome(config.tasksDir ?? `~/.agent-setup/tasks/${key}`, home) : join(repo, config.tasks);
}

/** One project as every command needs it: home repo and its name, repos, adapter and task folder. */
export function loadProject(projects, key, home) {
  const spec = projects.projects[key];
  if (!spec) throw new Error(`projeto desconhecido: ${key} (veja projects.yaml)`);
  const homeRepo = expandHome(spec.home, home);
  const repos = Object.fromEntries(Object.entries(spec.repos).map(([name, path]) => [name, expandHome(path, home)]));
  const homeName = Object.entries(repos).find(([, path]) => path === homeRepo)?.[0] ?? basename(homeRepo);
  // Each repo's adapter outside git: its own `adapter`, else the project's (one stack for all).
  const adapterFor = (name) => {
    const path = spec.adapters?.[name] ?? spec.adapter;
    return path ? expandHome(path, home) : undefined;
  };
  const adapter = adapterFor(homeName);
  const config = loadProjectConfig(homeRepo, { adapter });
  return { key, spec, homeRepo, homeName, repos, adapter, adapterFor, config, tasksDir: tasksDirOf(config, { repo: homeRepo, key, home }) };
}

/** Main checkout of the repo that holds `path` (a worktree resolves to its main repo). */
export function mainRepoOf(path) {
  try {
    const common = execFileSync('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return dirname(common);
  } catch {
    return null;
  }
}

const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Key of the project one of whose repos holds `path` (worktrees included), or undefined. */
export function projectForPath(projects, home, path) {
  const repo = mainRepoOf(path);
  if (!repo) return undefined;
  return Object.entries(projects.projects).find(([, spec]) => Object.values(spec.repos).some((candidate) => real(expandHome(candidate, home)) === real(repo)))?.[0];
}

/**
 * Everything a cycle command needs about one task: its project, repos, the task file (the
 * worktree copy while in progress, the main one otherwise), worktree paths and branch.
 */
export function taskContext({ projects, home, cwd, ref }) {
  const inferred = projectForPath(projects, home, cwd);
  const worktreeMatch = cwd.match(/\/\.agent-setup\/worktrees\/([a-z][a-z0-9-]*)\/T-(\d+)(?:\/|$)/);
  const task = parseTaskRef(ref ?? (worktreeMatch ? `${worktreeMatch[1]}/T-${worktreeMatch[2]}` : ''), inferred);
  if (!task.project) throw new Error('projeto não identificado: rode dentro do repo ou use <projeto>/T-NNN');
  const { spec, repos, homeRepo, homeName, adapterFor, config: main } = loadProject(projects, task.project, home);
  const root = join(home, '.agent-setup', 'worktrees', task.project, task.id);
  const worktreeOf = (name) => join(root, name);
  // A task that changes its repo's adapter must run its own gates: read it from the worktree when there.
  // How the task is delivered and where tasks live stay the main's: a task cannot change its own delivery.
  const DELIVERY = ['tasks', 'external', 'tasksDir', 'mode', 'index', 'indexFile'];
  const adapterOf = (name, repo) => loadProjectConfig(existsSync(join(worktreeOf(name), '.ag', 'project.yaml')) ? worktreeOf(name) : repo, { adapter: adapterFor(name) });
  let config = { ...adapterOf(homeName, homeRepo), ...Object.fromEntries(DELIVERY.map((field) => [field, main[field]])) };
  // External tasks live outside git: the main and the worktree read the very same file.
  const mainFile = join(tasksDirOf(config, { repo: homeRepo, key: task.project, home }), `${task.id}.md`);
  const worktreeFile = config.external ? mainFile : join(worktreeOf(homeName), config.tasks, `${task.id}.md`);
  const field = existsSync(mainFile) ? getField(readFileSync(mainFile, 'utf8'), 'Épico') : null;
  let epic = null;
  if (field && field !== '—' && field !== '-') {
    const parent = parseTaskRef(field, task.project);
    if (parent.project !== task.project) throw new Error(`${task.ref}: épicos entre projetos ainda não são suportados`);
    if (!config.external) throw new Error(`${task.ref}: branch de épico exige tasks no espaço pessoal (tasks_store: external)`);
    epic = { ...parent, branch: parent.ref, file: join(tasksDirOf(config, { repo: homeRepo, key: task.project, home }), `${parent.id}.md`), worktreeOf: (name) => join(home, '.agent-setup', 'worktrees', parent.project, parent.id, name) };
    config = { ...config, base: epic.branch };
  }
  return {
    ...task,
    home,
    spec,
    repos,
    homeRepo,
    homeName,
    config,
    epic,
    baseOf: (name) => epic?.branch ?? loadProjectConfig(repos[name], { adapter: adapterFor(name) }).base,
    configOf: (name) => (name === homeName ? config : { ...adapterOf(name, repos[name]), ...(epic ? { base: epic.branch } : {}) }),
    root,
    worktreeOf,
    branch: `${task.project}/${task.id}`,
    agentName: (role) => `${task.project}-t${task.number}-${role}`,
    mainFile,
    worktreeFile,
    taskFile: existsSync(worktreeFile) ? worktreeFile : mainFile,
  };
}
