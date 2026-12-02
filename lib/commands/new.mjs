import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadProject, projectForPath } from '../project.mjs';
import { createTask, nextNumber } from '../task.mjs';
import { commitExternalTask, regenerateIndex } from '../cycle.mjs';
import { withLock } from '../lock.mjs';
import { assertCaptain } from './captain.mjs';

/**
 * `ag new [projeto] "<pedido>"`: creates the next task file (rascunho) and hands it to the
 * planner role with the brief skill, in its own Herdr tab so you can follow or answer it.
 */
export async function newTask({ args, home, root, cwd, agents, projects, herdr, log, byHuman = false }) {
  if (!byHuman) assertCaptain(home);
  const [first, second] = args;
  const request = (second ?? first ?? '').trim();
  if (!request) throw new Error('uso: ag new [projeto] "<pedido>"');
  const key = second !== undefined ? first : projectForPath(projects, home, cwd);
  const spec = projects.projects[key];
  if (!spec) throw new Error(key ? `projeto desconhecido: ${key}` : 'projeto não identificado: rode dentro do repo ou use ag new <projeto> "<pedido>"');
  const { homeRepo, homeName, config, tasksDir: dir } = loadProject(projects, key, home);
  const { number, path } = withLock(`${key}-merge`, () => withLock(`task-create-${key}`, () => {
    mkdirSync(dir, { recursive: true });
    const number = nextNumber(dir);
    const title = request.split('\n')[0].slice(0, 80);
    const path = createTask({ templatePath: join(root, 'templates', 'task.md'), dir, number, title, repo: homeName, request });
    if (config.external) commitExternalTask(home, path, `docs(${key}/T-${number}): task criada`);
    regenerateIndex(config, homeRepo, log);
    return { number, path };
  }, { home }), { home });
  log(`criada ${key}/T-${number}: ${path}`);

  const prompt = `Use your \`brief\` skill on ${path} for this request: «${request}». Investigate the repo, then fill size, risk, acceptance criteria (each with its evidence type) and the acceptance script. Put every product decision the code cannot answer under Pendências as a closed question with your recommendation. When nothing is pending, set \`Status: pronta\`. Do not implement.`;
  const planner = agents.roles.planner;
  if (!herdr.available()) {
    log(`abra ${planner.harness} em ${homeRepo} e peça:\n${prompt}`);
    return 0;
  }
  const name = `${key}-t${number}-plan`;
  const { pane } = herdr.createTab({ workspace: herdr.projectWorkspace(homeRepo), cwd: homeRepo, label: `${key} T-${number} plano` });
  herdr.startAgent({ name, kind: planner.harness, pane });
  try { herdr.trackAgent?.(name, pane, path); } catch (error) { log(`! não registrei a aba para fechamento automático: ${error.message}`); }
  herdr.prompt(name, prompt);
  log(`planejador ${name} (${planner.harness}) trabalhando; as decisões dele aparecem em Pendências da task`);
  return 0;
}
