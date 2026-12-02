import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { parse } from 'yaml';

export const SPACE_VERSION = 1;

export function checkSpace(home) {
  const space = join(home, '.agent-setup');
  const file = join(space, 'space.yaml');
  if (!existsSync(file)) throw new Error(`${file} não existe: rode ag init`);
  const version = parse(readFileSync(file, 'utf8'))?.version;
  if (version !== SPACE_VERSION) throw new Error(`formato do espaço ${version} incompatível; versão suportada: ${SPACE_VERSION}`);
  if (!existsSync(join(space, '.git')) || !existsSync(join(space, 'projects.yaml'))) throw new Error('espaço incompleto: rode ag init');
  try {
    const top = execFileSync('git', ['-C', space, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (realpathSync(top) !== realpathSync(space)) throw new Error();
  } catch { throw new Error('Git do espaço inválido: rode ag init'); }
}

/** Initialize a personal space without overwriting any existing files. */
export function initSpace({ root, home, log = () => {} }) {
  const space = join(home, '.agent-setup');
  const versionFile = join(space, 'space.yaml');
  if (existsSync(versionFile)) {
    const version = parse(readFileSync(versionFile, 'utf8'))?.version;
    if (version !== SPACE_VERSION) throw new Error(`formato do espaço ${version} incompatível; versão suportada: ${SPACE_VERSION}`);
  }
  mkdirSync(space, { recursive: true });
  const copyIfMissing = (source, target) => {
    if (!existsSync(target) && existsSync(source)) copyFileSync(source, target);
  };
  copyIfMissing(join(root, 'projects.yaml'), join(space, 'projects.yaml'));
  copyIfMissing(join(root, 'examples', 'projects.yaml'), join(space, 'projects.yaml'));
  copyIfMissing(join(root, 'global', 'AGENTS.md'), join(space, 'AGENTS.md'));
  // Legacy personal material is copied only once; existing personal edits always win.
  for (const name of ['setup-audit.yaml', 'setup-audit-prompt.md', '2026-12-01-setup-audit.md']) {
    const dest = join(space, 'evals', name);
    if (existsSync(join(root, 'evals', name)) && !existsSync(dest)) {
      mkdirSync(join(space, 'evals'), { recursive: true });
      copyFileSync(join(root, 'evals', name), dest);
    }
  }
  const impl = join(root, 'evals', 'impl');
  if (existsSync(impl)) for (const name of readdirSync(impl)) {
    if (name === 'contestants.yaml') continue;
    const dest = join(space, 'evals', 'impl', name);
    if (!existsSync(dest)) {
      mkdirSync(join(space, 'evals', 'impl'), { recursive: true });
      cpSync(join(impl, name), dest, { recursive: true, errorOnExist: true, force: false });
    }
  }
  for (const name of ['como-funciona.html', 'pedidos-capitao-2026-12-01.md']) {
    const dest = join(space, 'notes', name);
    if (existsSync(join(root, 'docs', name)) && !existsSync(dest)) {
      mkdirSync(join(space, 'notes'), { recursive: true });
      copyFileSync(join(root, 'docs', name), dest);
    }
  }
  const ignore = join(space, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '/worktrees/\n/evidence/\n/state/\n/locks/\n/backups/\n/captain/\n');
  if (!existsSync(join(space, '.git'))) execFileSync('git', ['init', '-q', space]);
  if (!existsSync(versionFile)) writeFileSync(versionFile, `version: ${SPACE_VERSION}\n`);
  // Bootstrap only files not yet tracked; never stage or commit the user's other edits.
  const bootstrap = ['.gitignore', 'space.yaml', 'projects.yaml', 'AGENTS.md'].filter((name) => existsSync(join(space, name)) && spawnSync('git', ['-C', space, 'ls-files', '--error-unmatch', '--', name], { stdio: 'ignore' }).status !== 0);
  if (bootstrap.length) {
    if (spawnSync('git', ['-C', space, 'var', 'GIT_AUTHOR_IDENT'], { stdio: 'ignore' }).status !== 0) log('! configure a identidade Git do espaço e rode ag init novamente para versionar a configuração inicial');
    else {
      execFileSync('git', ['-C', space, 'add', '--', ...bootstrap], { stdio: 'ignore' });
      execFileSync('git', ['-C', space, 'commit', '-q', '-m', 'chore: inicializar configuração pessoal', '--', ...bootstrap], { stdio: 'ignore' });
      log('configuração inicial versionada no espaço');
    }
  }
  return space;
}
