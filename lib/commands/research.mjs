import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { taskContext } from '../project.mjs';
import { commitExternalTask } from '../cycle.mjs';
import { assertCaptain } from './captain.mjs';

/** Start a focused research session tied to an existing task, without changing its status. */
export async function researchTask({ args, home, cwd, agents, projects, herdr, log, byHuman = false }) {
  if (!byHuman) assertCaptain(home);
  const [ref, ...words] = args;
  const question = words.join(' ').trim();
  if (!ref || !question) throw new Error('uso: ag research <projeto/T-NNN> "<pergunta>"');
  const ctx = taskContext({ projects, home, cwd, ref });
  if (!existsSync(ctx.taskFile)) throw new Error(`${ctx.ref}: task não encontrada`);
  const dir = join(home, '.agent-setup', 'research', ctx.project, ctx.id);
  const resultFile = join(dir, `pesquisa-${randomBytes(6).toString('hex')}.md`);
  const researcher = agents.roles.researcher ?? agents.roles.planner;
  const harness = agents.harnesses?.[researcher.harness];
  const roleArgs = [];
  if (researcher.model && researcher.model !== 'default') {
    if (!harness?.model_args) throw new Error(`harness ${researcher.harness} não configura argumentos de modelo`);
    roleArgs.push(...harness.model_args.map((value) => value.replaceAll('{model}', researcher.model)));
  }
  if (researcher.effort && researcher.effort !== 'default') {
    if (!harness?.effort_args) throw new Error(`harness ${researcher.harness} não configura argumentos de esforço`);
    roleArgs.push(...harness.effort_args.map((value) => value.replaceAll('{effort}', researcher.effort)));
  }
  const prompt = `Use your research skill. Study ${ctx.ref} in ${ctx.taskFile}; question: ${question}\nWrite concise, sourced findings and unresolved questions in ${resultFile}. Preserve existing files and do not modify product code. Commit only your research files in ${join(home, '.agent-setup')}. If a named captain is available in Herdr, notify it of ${ctx.ref} and the result path; then stop. Never include credentials or secrets.`;
  if (!herdr.available()) {
    mkdirSync(dir, { recursive: true });
    const pending = join(dir, `pendente-${randomBytes(6).toString('hex')}.md`);
    writeFileSync(pending, `# Pesquisa pendente — ${ctx.ref}\n\n## Pergunta\n\n${question}\n\n## Retomada\n\nAbra ${researcher.harness} no projeto e peça a pesquisa. Resultado esperado: ${resultFile}\n`, { flag: 'wx' });
    commitExternalTask(home, pending, `docs(${ctx.ref}): pesquisa pendente`);
    log(`pesquisa pendente registrada em ${pending}; não iniciada automaticamente.\nabra ${researcher.harness} em ${ctx.homeRepo} e peça:\n${prompt}\nAo concluir, atualize ${pending} como concluída e versione-o junto do resultado.`);
    return 0;
  }
  const name = `research-${createHash('sha256').update(ctx.ref).digest('hex').slice(0, 16)}`;
  if (herdr.agents().some((agent) => agent.name === name)) throw new Error(`${ctx.ref}: já existe uma pesquisa ativa (${name})`);
  mkdirSync(dir, { recursive: true });
  const { pane } = herdr.createTab({ workspace: herdr.projectWorkspace(ctx.homeRepo), cwd: ctx.homeRepo, label: `${ctx.ref} pesquisa` });
  herdr.startAgent({ name, kind: researcher.harness, pane, args: roleArgs });
  try { herdr.trackAgent?.(name, pane, ctx.taskFile, { completionFile: resultFile }); } catch (error) { log(`! não registrei a aba para fechamento automático: ${error.message}`); }
  herdr.prompt(name, prompt);
  log(`pesquisa ${name} iniciada; resultados em ${dir} e na aba Pesquisa de ${ctx.ref}`);
  return 0;
}
