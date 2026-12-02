import { join, relative } from 'node:path';
import { taskContext } from '../project.mjs';
import { appendToSection, getSection, readTask, setSection } from '../task.mjs';
import { changeTypes, changedFiles, uncommittedFiles } from '../gates.mjs';
import { autoMergeBlockers, decide, ensureDir, lastRound, parseReview, reviewArgv, reviewBlock, reviewersFor, reviewPrompt, runReviewer, wantsAutoMerge } from '../review.mjs';
import { checkedHeads, git, notifyImplementer, requireWorktree, sameCode, saveTask, shortHead, taskRepos } from '../cycle.mjs';
import { recordAcceptance } from './accept.mjs';
import { mergeTask } from './merge.mjs';
import { startLive } from '../live.mjs';
import { assertTaskWriter } from './task-lock.mjs';

const today = () => new Date().toISOString().slice(0, 10);
const EXTRA = '- Decidido: rodada extra de revisão autorizada';
const EXHAUSTED = /^- Decisão: \d+ rodadas de revisão sem aprovação.*$/m;


/** Rounds the human added past max_rounds (`ag review --extra`). */
const extraRounds = (text) => (getSection(text, 'Pendências') ?? '').split('\n').filter((line) => line.startsWith(EXTRA)).length;

/** Settles the "rounds exhausted" decision (or records one) as one extra round authorized. */
function authorizeExtra(text) {
  const pending = getSection(text, 'Pendências') ?? '';
  const line = `${EXTRA} em ${today()} (só o delta desde a última revisão)`;
  return EXHAUSTED.test(pending) ? setSection(text, 'Pendências', pending.replace(EXHAUSTED, () => line)) : appendToSection(text, 'Pendências', line);
}

/**
 * `ag review [task] [--extra]`: independent, read-only reviewers in parallel (the second one when
 * risk, size or an automatic acceptance calls for it), at most `max_rounds` rounds; `--extra`
 * authorizes one more round over what changed since the last one. Findings go to the task;
 * corrections go back to the implementer; product questions go to the human. A task marked
 * `Aceite: automático` that every reviewer approves and fits the policy merges right away.
 */
export async function reviewTask({ args, flags = new Set(), home, root, cwd, agents, projects, herdr, log, builtin }) {
  const ctx = taskContext({ projects, home, cwd, ref: args[0] });
  assertTaskWriter(home, ctx.ref);
  const worktree = requireWorktree(ctx);
  if (uncommittedFiles(worktree).length) throw new Error('commite antes da revisão: ela avalia um commit');
  let task = readTask(ctx.worktreeFile);
  const repos = taskRepos(ctx, task);
  const checked = checkedHeads(task.text);
  if (!/^verificada/i.test(task.status) || checked.length < repos.length) throw new Error(`${ctx.ref} está "${task.status}": rode ag check até ficar verde`);
  repos.forEach(({ name, path, config }, index) => {
    if (name !== ctx.homeName && uncommittedFiles(path).length) throw new Error(`commite antes da revisão (${name}): ela avalia um commit`);
    const since = git(path, ['diff', '--name-only', `${checked[index]}..HEAD`, '--', '.', `:(exclude)${config.tasks}`]);
    if (since) throw new Error(`há código commitado${repos.length > 1 ? ` em ${name}` : ''} depois do último check verde (${checked[index]}): rode ag check`);
  });

  const previous = lastRound(task.text);
  const round = previous.round + 1;
  let maxRounds = agents.review.maxRounds + extraRounds(task.text);
  let text = task.text;
  if (flags.has('--extra')) {
    if (round <= maxRounds) throw new Error(`ainda há rodada disponível (${round} de ${maxRounds}): rode ag review sem --extra`);
    text = authorizeExtra(text);
    maxRounds += 1;
  }
  if (round > maxRounds) {
    saveTask({
      ctx,
      cwd: worktree,
      text: appendToSection(text, 'Pendências', `- Decisão: ${maxRounds} rodadas de revisão sem aprovação; repensar a abordagem, aceitar o risco ou autorizar mais uma rodada só sobre as correções (\`ag review ${ctx.ref} --extra\`)? (recomendação: repensar)`),
      expectedText: task.text,
      status: 'bloqueada',
      message: `docs(${ctx.id}): revisão esgotou as rodadas`,
      log,
    });
    log(`${ctx.ref} bloqueada: ${maxRounds} rodadas sem aprovação; decisão sua no quadro`);
    return 1;
  }

  const head = shortHead(worktree);
  // What the reviewers see, per repo: an automatic merge only delivers these exact commits.
  const heads = repos.map(({ path }) => git(path, ['rev-parse', 'HEAD']));
  const types = [...new Set(repos.flatMap(({ path, config }) => changeTypes(changedFiles(path, config.base), config.changeTypes)))];
  const runDir = ensureDir(join(worktree, '.ag', 'runs', ctx.id, 'review'));
  // Several repos: reviewers start in the task folder, which holds one worktree per repo.
  const reviewCwd = repos.length > 1 ? ctx.root : worktree;
  const reviewers = reviewersFor(task, agents);
  log(`${ctx.ref} rodada ${round} em ${head}: ${reviewers.map((reviewer) => `${reviewer.harness}${reviewer.model && reviewer.model !== 'default' ? ` ${reviewer.model}` : ''} (${reviewer.role})`).join(' + ')}`);
  const live = startLive(home, ctx, 'review', reviewers.map((reviewer) => `${reviewer.harness} (${reviewer.role})`).join(' + '));
  let results;
  try { results = await Promise.all(
    reviewers.map(async (reviewer) => {
      const out = join(runDir, `r${round}-${reviewer.role}.md`);
      const logPath = join(runDir, `r${round}-${reviewer.role}.log`);
      const prompt = reviewPrompt({ ref: ctx.ref, taskFile: ctx.worktreeFile, cwd: reviewCwd, base: ctx.config.base, head, previousHead: previous.head, round, types, task, root, repos: repos.map(({ name }) => name), focus: reviewer.focus });
      const argv = reviewArgv(agents.harnesses[reviewer.harness], reviewer, { prompt, out, root });
      const { text: answer } = await runReviewer({ argv, cwd: reviewCwd, out, logPath });
      return { reviewer, review: parseReview(answer), logRel: relative(worktree, logPath) };
    }),
  ); } finally { live.close(); }

  for (const result of results) text = appendToSection(text, 'Revisão', reviewBlock({ round, head, ...result }));
  const { status, pendencias, unverified } = decide(results);
  for (const line of pendencias) text = appendToSection(text, 'Pendências', line);
  task = saveTask({ ctx, cwd: worktree, text, expectedText: task.text, status, message: `docs(${ctx.id}): revisão rodada ${round} (${status})`, log });

  for (const { reviewer, review } of results)
    log(`${reviewer.harness} (${reviewer.role}): ${review?.verdict ?? 'sem veredito'}${review ? `, ${review.findings.length} achado(s)` : ''}${review?.summary ? `\n  ${review.summary.replace(/\n/g, '\n  ')}` : ''}`);
  if (status === 'implementando')
    notifyImplementer({
      herdr,
      ctx,
      log,
      text: unverified.length
        ? `ag review (rodada ${round}): o revisor não conseguiu verificar com a evidência que existe — ${unverified.join(' | ')}. Produza evidência verificável (um teste ou um artefato em AG_EVIDENCE_DIR, nunca só o relato), commite, rode ag check e depois ag review.`
        : `ag review (rodada ${round}) pediu correções: veja a seção Revisão de ${ctx.worktreeFile}. Corrija, commite, rode ag check e depois ag review.`,
    });
  if (status === 'bloqueada') log('decisão sua: veja Pendências da task (o capitão mostra no quadro)');
  if (status !== 'revisada') return 1;

  if (wantsAutoMerge(task)) {
    const blockers = autoMergeBlockers({ task, types, results, policy: agents.autoMerge });
    if (repos.some(({ path, config }, index) => uncommittedFiles(path).length || !sameCode(path, config, heads[index]))) blockers.push('o código mudou durante a revisão');
    if (!blockers.length) {
      recordAcceptance({ ctx, worktree, task, by: 'automático', detail: `gates verdes e ${results.length} revisores aprovaram sem achados`, log });
      log(`${ctx.ref}: aceite automático (a task pede e cabe na política auto_merge); fazendo o merge`);
      try {
        return await mergeTask({ args: [ctx.ref], home, cwd, projects, herdr, log, builtin });
      } catch (error) {
        log(`merge automático parou: ${error.message}\n(o aceite automático fica registrado; o capitão mostra a task em aceite)`);
        return 1;
      }
    }
    log(`aceite automático não se aplica (${blockers.join('; ')}): o aceite é seu`);
  }
  log(`revisada: rode ag accept ${ctx.ref}`);
  return 0;
}
