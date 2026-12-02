import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadAgents, loadProjects, ROOT } from './config.mjs';
import { formatDoctor, runDoctor } from './doctor.mjs';
import { createHerdr } from './herdr.mjs';
import { runSetup } from './setup.mjs';
import { acceptTask } from './commands/accept.mjs';
import { showBoard } from './commands/board.mjs';
import { checkTask } from './commands/check.mjs';
import { cleanUp } from './commands/clean.mjs';
import { runEval } from './commands/eval.mjs';
import { evalImpl } from './commands/eval-impl.mjs';
import { mergeTask } from './commands/merge.mjs';
import { newTask } from './commands/new.mjs';
import { reviewTask } from './commands/review.mjs';
import { runTask } from './commands/run.mjs';
import { schedule } from './commands/schedule.mjs';
import { securitySweep } from './commands/security.mjs';
import { serveUi } from './commands/ui.mjs';
import { migrateTasks } from './commands/migrate-tasks.mjs';
import { researchTask } from './commands/research.mjs';
import { approvePlan } from './commands/approve-plan.mjs';
import { captainClaim } from './commands/captain.mjs';
import { taskLock } from './commands/task-lock.mjs';
import { checkSpace, initSpace } from './space.mjs';
import { onboard } from './onboard.mjs';
import { syncPr } from './commands/sync-pr.mjs';

const HELP = `ag — um ciclo só, do pedido ao merge, com qualquer agente

Ciclo de uma task (T-NNN ou projeto/T-NNN; dentro da worktree, pode omitir):
  ag task-lock <task> claim|release|status  posse de escrita
  ag approve-plan <task>         aprova a versão atual do plano
  ag research <task> "<pergunta>"  inicia pesquisa focada para a task
  ag new [projeto] "<pedido>"   cria a task e chama o planejador (skill brief)
  ag run <task> [--force]       worktree + implementador; exige Status pronta
  ag epic start <task>          cria as branches e worktrees de integração do épico
  ag check [task]               gates em código do commit atual; só a falha volta
  ag review [task] [--extra]    revisores independentes, em paralelo; até 2 rodadas (--extra: +1 só no delta)
                                task com "Aceite: automático" que passa em tudo faz merge sozinha
  ag accept [task]              sobe o app e mostra roteiro e evidência
           [task] --ok | --reject "<motivo>"   registra o veredito e fecha a aba do app
  ag merge [task] [--push]      depois do aceite: rebase, gates se a base andou; modo local faz o merge aqui,
                                modo pr prepara o PR (--push envia a branch e abre o PR com gh)
  ag sync-pr <task>             confirma o merge de todos os PRs no GitHub

Capitão:
  ag captain claim|release|status  exclusividade do captain no Herdr
  ag board [projeto]            decisões suas, aceites, acessos, o que roda e o que espera
  ag ui [--port 4317]           o mesmo quadro no navegador, ao vivo, com a task, o histórico e os vídeos
  ag clean [--apply]            worktrees e branches de tasks concluídas, locks órfãos, recursos do projeto
  ag security [projeto]         varredura da base: segredos, dependências e OWASP novos desde a última
  ag schedule [--install|--remove]  loops: security todo dia às 3h, relatório de limpeza às segundas
  ag eval [harness...]          antes de trocar um revisor: quantos bugs reais conhecidos cada papel acha
  ag eval impl <eval> --verify | --start <competidor> | --score <competidor> | --clean
                                compara setups inteiros num bug real com resposta conhecida (evals/impl)

Instalação:
  ag init                       cria o espaço pessoal versionado
  ag onboard                    configura um primeiro projeto interativamente
  ag migrate-tasks <projeto>    move tasks versionadas para o espaço
  ag setup [--dry-run]          no-mistakes fixado, instruções e skills em cada harness, ag no PATH
  ag doctor                     ferramentas, harnesses, skills, projetos e acessos (com a correção)
  ag help                       esta ajuda

Guia: ${ROOT}/TUTORIAL.md`;

// Flags each command accepts (value flags take the next argument); anything else is refused
// before the command runs, so a typo like `setup --dryrun` can never fall through.
const COMMANDS = {
  init: {},
  onboard: {},
  'migrate-tasks': { run: migrateTasks },
  setup: { flags: ['--dry-run'] },
  doctor: {},
  new: { run: newTask },
  research: { run: researchTask },
  'approve-plan': { run: approvePlan },
  'task-lock': { run: taskLock },
  run: { flags: ['--force'], run: runTask },
  epic: { run: (options) => {
    if (options.args[0] !== 'start' || options.args.length !== 2) throw new Error('uso: ag epic start <task>');
    return runTask({ ...options, args: [options.args[1]], epicStart: true });
  } },
  check: { run: checkTask },
  review: { flags: ['--extra'], run: reviewTask },
  accept: { flags: ['--ok'], values: ['--reject'], run: acceptTask },
  merge: { flags: ['--push'], run: mergeTask },
  'sync-pr': { run: syncPr },
  captain: { run: captainClaim },
  board: { run: showBoard },
  ui: { values: ['--port'], run: serveUi },
  clean: { flags: ['--apply', '--report'], run: cleanUp },
  security: { run: securitySweep },
  schedule: { flags: ['--install', '--remove'], run: schedule },
  eval: { flags: ['--verify', '--clean'], values: ['--start', '--score'], run: (options) => (options.args[0] === 'impl' ? evalImpl(options) : runEval(options)) },
};
const HELP_ARGS = ['help', '--help', '-h'];

function parse(command, spec, rest) {
  const args = [];
  const flags = new Set();
  const values = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if ((spec.values ?? []).includes(arg)) {
      if (i + 1 >= rest.length) throw new Error(`${arg} precisa de um valor`);
      values[arg] = rest[(i += 1)];
    } else if ((spec.flags ?? []).includes(arg)) flags.add(arg);
    else if (arg.startsWith('-')) throw new Error(`argumento desconhecido para ${command}: ${arg}`);
    else args.push(arg);
  }
  return { args, flags, values };
}

export async function main(argv, { home = homedir(), root = ROOT, cwd = process.cwd(), log = console.log, herdr = createHerdr({ home }), builtin, opener } = {}) {
  const [command = 'help', ...rest] = argv;
  if (HELP_ARGS.includes(command) || rest.some((arg) => HELP_ARGS.includes(arg))) {
    log(HELP);
    return 0;
  }
  const spec = COMMANDS[command];
  if (!spec) {
    log(`comando desconhecido: ${command}\n\n${HELP}`);
    return 1;
  }
  let parsed;
  try {
    parsed = parse(command, spec, rest);
  } catch (error) {
    log(`${error.message}\n\n${HELP}`);
    return 1;
  }
  try {
    if (command === 'onboard') return await onboard({ root, home, cwd, log });
    if (command === 'init') {
      log(`espaço: ${initSpace({ root, home, log })}`);
      return 0;
    }
    if (command === 'setup') {
      const dryRun = parsed.flags.has('--dry-run');
      if (!dryRun) initSpace({ root, home, log });
      const projects = dryRun && !existsSync(join(home, '.agent-setup', 'projects.yaml')) ? { projects: {} } : loadProjects(root, home);
      runSetup({ root, home, agents: loadAgents(root, home), projects, dryRun, log });
      if (dryRun) return 0;
    }
    if (command === 'setup' || command === 'doctor') {
      checkSpace(home);
      const report = runDoctor({ root, home, agents: loadAgents(root, home), projects: loadProjects(root, home) });
      log(`${command === 'setup' ? '\n' : ''}${formatDoctor(report)}`);
      return report.failures ? 1 : 0;
    }
    checkSpace(home);
    return await spec.run({ ...parsed, home, root, cwd, agents: loadAgents(root, home), projects: loadProjects(root, home), herdr, builtin, ...(opener ? { opener } : {}), log });
  } catch (error) {
    log(`erro: ${error.message}`);
    return 1;
  }
}
