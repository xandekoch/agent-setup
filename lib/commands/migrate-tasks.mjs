import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { loadProject } from '../project.mjs';
import { git } from '../cycle.mjs';
import { withLock } from '../lock.mjs';

const trailer = '\n\nCo-Authored-By: Codex <codex@openai.com>';

/** Move a clean, tracked task directory only after saving it in the space repository. */
export function migrateTasks({ args, home, projects, log }) {
  if (args.length !== 1) throw new Error('uso: ag migrate-tasks <projeto>');
  const key = args[0];
  const { homeRepo, repos, config, tasksDir, adapter } = loadProject(projects, key, home);
  if (config.external) throw new Error(`${key}: tasks já são externas`);
  return withLock(`${key}-migration`, () => {
    const space = join(home, '.agent-setup');
    if (!existsSync(join(space, '.git'))) throw new Error('espaço sem Git: rode ag init');
    for (const repo of new Set(Object.values(repos))) {
      const worktrees = git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree '));
      if (worktrees.length !== 1) throw new Error(`${key}: feche todas as worktrees antes de migrar`);
    }
    const relTasks = relative(homeRepo, resolve(tasksDir));
    if (!relTasks || relTasks.startsWith('..') || isAbsolute(relTasks)) throw new Error('diretório de tasks inválido');
    const adapterPath = join(homeRepo, '.ag', 'project.yaml');
    if (!existsSync(adapterPath) || adapter && resolve(adapter) !== resolve(adapterPath)) throw new Error('migração exige adaptador dentro do repo');
    const tracked = git(homeRepo, ['ls-files', '--', relTasks]).split('\n').filter(Boolean);
    const disk = readdirSync(tasksDir);
    const taskNames = disk.filter((name) => /^T-\d{3,}\.md$/.test(name));
    const indexPath = config.indexFile ? relative(homeRepo, resolve(homeRepo, config.indexFile)) : null;
    if (indexPath && (indexPath.startsWith('..') || isAbsolute(indexPath))) throw new Error('caminho do índice inválido');
    const dataNames = disk.filter((name) => !indexPath || join(relTasks, name) !== indexPath);
    if (!taskNames.length) throw new Error('nenhuma task encontrada');
    if (tracked.some((path) => !disk.includes(relative(relTasks, path)))) throw new Error('diretório de tasks contém caminhos aninhados ou arquivos ausentes');
    for (const name of disk) {
      const path = join(tasksDir, name);
      if (!lstatSync(path).isFile() || !tracked.includes(join(relTasks, name))) throw new Error(`arquivo não rastreado ou não regular em tasks: ${path}`);
    }
    const outsideIndex = indexPath && !indexPath.startsWith(`${relTasks}/`) && existsSync(join(homeRepo, indexPath)) ? indexPath : null;
    if (outsideIndex && !git(homeRepo, ['ls-files', '--', outsideIndex])) throw new Error(`índice não rastreado: ${outsideIndex}`);
    const affected = [relTasks, '.ag/project.yaml', ...(outsideIndex ? [outsideIndex] : [])];
    if (git(homeRepo, ['status', '--porcelain', '--', ...affected])) throw new Error('tasks ou adaptador têm alterações pendentes; preserve e commite antes da migração');
    const destination = join(space, 'tasks', key);
    const existing = existsSync(destination) ? readdirSync(destination) : [];
    const reuse = existing.length > 0;
    if (reuse) {
      const same = existing.length === dataNames.length && dataNames.every((name) => existing.includes(name) && lstatSync(join(destination, name)).isFile() && readFileSync(join(destination, name)).equals(readFileSync(join(tasksDir, name))));
      const clean = !git(space, ['status', '--porcelain', '--', `tasks/${key}`]);
      let committed = false;
      try { committed = Boolean(git(space, ['log', '-1', '--format=%H', '--', `tasks/${key}`])); } catch { /* uninitialized Git */ }
      if (!same || !clean || !committed) throw new Error(`destino contém arquivos diferentes ou não commitados: ${destination}`);
    }
    const doc = parseDocument(readFileSync(adapterPath, 'utf8'));
    const index = doc.get('index');
    doc.delete('tasks'); doc.delete('index'); doc.delete('index_file');
    doc.set('tasks_store', 'external');
    const gates = doc.get('gates');
    if (gates?.items) gates.items = gates.items.filter((gate) => {
      const name = String(gate.get('name') ?? '');
      const command = String(gate.get('run') ?? '');
      return !/^(índice|indice|index)$/i.test(name) && (!index || command !== index);
    });
    const sha = git(homeRepo, ['rev-parse', 'HEAD']);
    // Fail before copying if Git cannot commit, including missing identity.
    git(space, ['var', 'GIT_AUTHOR_IDENT']);
    git(homeRepo, ['var', 'GIT_AUTHOR_IDENT']);
    if (!reuse) {
      mkdirSync(destination, { recursive: true });
      for (const name of dataNames) copyFileSync(join(tasksDir, name), join(destination, name));
      const paths = dataNames.map((name) => `tasks/${key}/${name}`);
      git(space, ['add', '--', ...paths]);
      git(space, ['commit', '-q', '-m', `docs(${key}): tasks importadas de ${basename(homeRepo)}@${sha.slice(0, 7)}${trailer}`, '--', ...paths]);
    }
    try {
      git(homeRepo, ['rm', '-q', '--', ...tracked, ...(outsideIndex ? [outsideIndex] : [])]);
      writeFileSync(adapterPath, String(doc));
      git(homeRepo, ['add', '--', '.ag/project.yaml']);
      git(homeRepo, ['commit', '-q', '-m', `docs(${key}): mover tasks para o espaço${trailer}`, '--', ...affected]);
    } catch (error) {
      if (git(homeRepo, ['rev-parse', 'HEAD']) === sha) {
        throw new Error(`migração interrompida; cópia preservada em ${destination} e alterações locais mantidas em ${homeRepo}. Examine git status e preserve qualquer edição antes de restaurar os caminhos afetados; então execute novamente: ${error.message}`);
      }
      throw new Error(`migração interrompida e HEAD mudou; examine ${homeRepo} e ${destination}: ${error.message}`);
    }
    log(`${key}: ${taskNames.length} tasks importadas de ${sha.slice(0, 7)} para ${destination}`);
    return 0;
  }, { home });
}
