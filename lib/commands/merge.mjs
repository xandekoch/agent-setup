import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { taskContext } from '../project.mjs';
import { getField, getSection, readTask, setOwnedBlock } from '../task.mjs';
import { uncommittedFiles } from '../gates.mjs';
import { withLock } from '../lock.mjs';
import { acceptancePatch, acceptedPatch, checkedHeads, git, requireWorktree, sameCode, saveTask } from '../cycle.mjs';
import { hasBin } from '../shell.mjs';
import { runCheck } from './check.mjs';
import { assertTaskWriter } from './task-lock.mjs';
import { assertEpicActive, assertEpicChildrenDone } from '../epic.mjs';

const stamp = () => `${new Date().toISOString().slice(0, 16)}Z`;
const withoutMarkers = (text) => (text ?? '').replace(/^<!-- \/?ag:[a-z]+ -->\n?/gm, '').trim();

/** The pull request body, from the task: why, what proves it, what the reviewers concluded. */
export function prBody(task, ref) {
  const ticket = (getField(task.text, 'Ticket') ?? '').replace(/^—$/, '');
  const summaries = [...(getSection(task.text, 'Revisão') ?? '').matchAll(/^### Rodada \d+ — (.+?) · `[0-9a-f]+` · (.+)$[\s\S]*?^Resumo: (.+)$/gm)].slice(-2);
  return [
    ticket && `Ticket: ${ticket}`,
    '## Objetivo',
    getSection(task.text, 'Objetivo'),
    '## Critérios de aceite',
    getSection(task.text, 'Critérios de aceite'),
    '## Evidência',
    withoutMarkers(getSection(task.text, 'Evidência')),
    summaries.length && '## Revisão',
    summaries.map(([, reviewer, verdict, summary]) => `- ${reviewer}: ${verdict.trim()} — ${summary.trim()}`).join('\n'),
    `Gerado pelo ciclo ag a partir de ${ref}.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * `ag merge [task] [--push]`, after your acceptance (or an automatic one). Rebases each repo of the
 * task on its target and re-runs the gates if it moved, marks the task concluded and archives the
 * evidence. Then, by the adapter's `mode`:
 * - `local`: fast-forwards the base here and removes the worktrees and branches;
 * - `pr`: writes the pull request body from the task and prints the push and PR commands; with
 *   `--push` (yours, never automatic) pushes the branch and opens the PR with gh.
 * One merge at a time per project (lock).
 */
export async function mergeTask({ args, flags = new Set(), home, cwd, projects, herdr, log, builtin }) {
  const ctx = taskContext({ projects, home, cwd, ref: args[0] });
  assertTaskWriter(home, ctx.ref);
  const worktree = requireWorktree(ctx);
  const task = readTask(ctx.worktreeFile);
  // "concluída" with the worktree still here: a previous merge stopped at the fast-forward; resume.
  if (!/^(aceite|concluída)/i.test(task.status)) throw new Error(`${ctx.ref} está "${task.status}": o merge vem depois do seu aceite (ag accept --ok)`);
  const { mode } = ctx.config;
  const pr = mode === 'pr' && !ctx.epic;
  if (pr && !ctx.config.external) throw new Error(`${ctx.ref}: entrega por PR exige tasks no espaço pessoal (tasks_store: external)`);
  const repoNames = [ctx.homeName, ...task.repos.filter((name) => name !== ctx.homeName)];
  // A PR goes onto the shared base: rebase on the remote one when there is a remote.
  const remote = (repo) => pr && spawnSync('git', ['-C', repo, 'remote', 'get-url', 'origin']).status === 0;
  const target = (name) => (remote(ctx.repos[name]) ? `origin/${ctx.baseOf(name)}` : ctx.baseOf(name));
  const destination = (name) => ctx.epic ? ctx.epic.worktreeOf(name) : ctx.repos[name];

  return withLock(`${ctx.project}-merge`, () => {
    assertTaskWriter(home, ctx.ref);
    if (readTask(ctx.worktreeFile).text !== task.text) throw new Error(`${ctx.ref}: task mudou enquanto aguardava o merge; confira e tente novamente`);
    assertEpicActive(ctx, task);
    assertEpicChildrenDone(ctx, task, projects, home, herdr);
    if (task.size === 'G' && (!acceptedPatch(task.text) || acceptedPatch(task.text) !== acceptancePatch(ctx, task))) throw new Error(`${ctx.ref}: o código do épico mudou após o aceite; refaça check e revisão`);
    // Check every destination before rebasing or advancing any of them. Git cannot atomically
    // update branches across repositories, so a predictable error must not cause a partial merge.
    for (const name of repoNames) {
      if (!ctx.repos[name]) throw new Error(`repo desconhecido: ${name}`);
      const path = ctx.worktreeOf(name);
      if (uncommittedFiles(path).length) throw new Error(`${path} tem mudanças não commitadas`);
      if (!pr && git(destination(name), ['branch', '--show-current']) !== ctx.baseOf(name))
        throw new Error(`${destination(name)} não está em ${ctx.baseOf(name)}: o merge local avança a base no checkout principal`);
      if (!pr && uncommittedFiles(destination(name)).length)
        throw new Error(`${destination(name)} tem mudanças não commitadas: limpe o checkout antes do merge`);
    }
    for (const [index, name] of repoNames.entries()) {
      const path = ctx.worktreeOf(name);
      const base = ctx.baseOf(name);
      if (uncommittedFiles(path).length) throw new Error(`${path} tem mudanças não commitadas`);
      if (!pr && git(destination(name), ['branch', '--show-current']) !== base)
        throw new Error(`${destination(name)} não está em ${base}: o merge local avança ${base}`);
      if (remote(ctx.repos[name])) git(path, ['fetch', '-q', 'origin', base]);
      const before = git(path, ['rev-parse', 'HEAD']);
      // Only the task's own commits move: local base commits never published stay out of a PR.
      const onto = remote(ctx.repos[name]) ? ['--onto', target(name), git(path, ['merge-base', 'HEAD', base])] : [base];
      const rebase = spawnSync('git', ['-C', path, 'rebase', '-q', ...onto], { encoding: 'utf8' });
      if (rebase.status !== 0) {
        spawnSync('git', ['-C', path, 'rebase', '--abort']);
        throw new Error(`conflito ao rebasear ${name} em ${target(name)}: resolva na worktree (${path}) e rode ag check`);
      }
      // Gates again when the rebase moved the code, or when no green check covers the code as it is
      // (say, a merge retried after the post-rebase check failed).
      const moved = git(path, ['rev-parse', 'HEAD']) !== before;
      const config = ctx.configOf(name);
      if (moved || !sameCode(path, config, checkedHeads(task.text)[index])) {
        log(moved ? `${target(name)} andou: gates de novo antes do merge` : 'nenhum check verde cobre o código atual: gates antes do merge');
        const { ok, results } = runCheck({ ctx, worktree: path, config: { ...config, base: target(name) }, home, log, builtin });
        if (!ok) throw new Error(`check falhou depois do rebase (${results.find((result) => result.ok === false).name}): rode ag check ${ctx.ref}`);
      }
    }
    if (acceptedPatch(task.text) && acceptedPatch(task.text) !== acceptancePatch(ctx, task, { baseOf: target })) throw new Error(`${ctx.ref}: rebase ou merge parcial alterou o conjunto aceito; refaça check e revisão`);
    const runs = join(worktree, '.ag', 'runs', ctx.id);
    // A PR is delivered when it is pushed: until then the task stays accepted (and its worktree kept).
    const delivered = !pr;
    if (!/^concluída/i.test(task.status)) {
      // Which commits this delivery brings in, per repo: what to revert if it must be undone.
      const short = (repo, ref) => git(repo, ['rev-parse', '--short', ref]);
      const ranges = repoNames.map((name) => `${name} \`${short(ctx.worktreeOf(name), target(name))}..${short(ctx.worktreeOf(name), 'HEAD')}\``).join(', ');
      const text = readTask(ctx.worktreeFile).text;
      const auto = /\*\*Aceite\*\* automático/.test(getSection(text, 'Evidência') ?? '');
      const block = pr
        ? `**PR** ${auto ? 'automático ' : ''}${flags.has('--push') ? 'enviado' : 'preparado'} em ${stamp()}: ${ranges} (branch \`${ctx.branch}\`).`
        : `**Merge** ${auto ? 'automático ' : ''}em ${stamp()}: ${ranges}.`;
      const status = delivered ? 'concluída' : 'aceite';
      saveTask({ ctx, cwd: worktree, text: setOwnedBlock(text, 'Evidência', 'merge', block), expectedText: text, status, message: `docs(${ctx.id}): ${delivered ? 'concluída' : 'PR preparado'}${auto ? ` (${pr ? 'PR' : 'merge'} automático)` : ''}`, log });
    }
    const body = join(runs, 'pr.md');
    if (pr) {
      mkdirSync(runs, { recursive: true });
      writeFileSync(body, `${prBody(readTask(ctx.worktreeFile), ctx.ref)}\n`);
    }
    if (existsSync(runs)) {
      const archive = join(home, '.agent-setup', 'evidence', ctx.project, ctx.id);
      cpSync(runs, archive, { recursive: true });
      log(`evidência arquivada em ${archive}`);
    }
    if (pr) {
      try {
        const pushedHeads = Object.fromEntries(repoNames.map((name) => [name, git(ctx.worktreeOf(name), ['rev-parse', 'HEAD'])]));
        const result = deliverPr({ ctx, repoNames, body, task: readTask(ctx.worktreeFile), push: flags.has('--push'), remote, log });
        if (flags.has('--push')) {
          if (repoNames.some((name) => git(ctx.worktreeOf(name), ['rev-parse', 'HEAD']) !== pushedHeads[name])) throw new Error('código mudou durante a publicação; confira os PRs antes de continuar');
          const current = readTask(ctx.worktreeFile).text;
          const heads = `**Heads dos PRs**: \`${JSON.stringify(pushedHeads)}\``;
          saveTask({ ctx, cwd: worktree, text: setOwnedBlock(current, 'Evidência', 'prheads', heads), expectedText: current, status: 'aguardando PR', message: `docs(${ctx.id}): aguardando merge do PR`, log });
          log(`PR enviado; confirme o merge de todos os repos com ag sync-pr ${ctx.ref}`);
        }
        return result;
      } catch (error) {
        // Not published after all: back to accepted, so the next ag merge --push retries.
        const current = readTask(ctx.worktreeFile).text;
        const retry = setOwnedBlock(current, 'Evidência', 'merge', `**PR** envio incompleto em ${stamp()}; confira cada repositório e tente novamente.`);
        saveTask({ ctx, cwd: worktree, text: retry, expectedText: current, status: 'aceite', message: `docs(${ctx.id}): PR não enviado`, log });
        throw error;
      }
    }
    // Keep every worktree until all targets advance. A cross-repository merge cannot be atomic;
    // on failure retain the accepted task and branches so retry can finish safely.
    const advanced = [];
    try {
      for (const name of repoNames) {
        git(destination(name), ['merge', '--ff-only', '-q', ctx.branch]);
        advanced.push(name);
      }
    } catch (error) {
      const current = readTask(ctx.worktreeFile).text;
      saveTask({ ctx, cwd: worktree, text: current, expectedText: current, status: 'aceite', message: `docs(${ctx.id}): merge incompleto`, log });
      throw new Error(`merge incompleto; avançaram: ${advanced.join(', ') || 'nenhum'}. Worktrees preservadas; confira os destinos e execute ag merge ${ctx.ref} novamente. ${error.message}`);
    }
    for (const name of repoNames) {
      const path = ctx.worktreeOf(name);
      const workspace = herdr.available() ? herdr.worktreeWorkspace(ctx.repos[name], path) : null;
      if (workspace) herdr.removeWorktree(workspace);
      else git(ctx.repos[name], ['worktree', 'remove', path]);
      if (ctx.epic) {
        git(ctx.repos[name], ['merge-base', '--is-ancestor', ctx.branch, ctx.baseOf(name)]);
        git(ctx.repos[name], ['branch', '-q', '-D', ctx.branch]);
      } else git(ctx.repos[name], ['branch', '-q', '-d', ctx.branch]);
      log(`${name}: ${ctx.baseOf(name)} avançou para ${git(destination(name), ['rev-parse', '--short', 'HEAD'])}`);
    }
    const lessons = (getSection(readTask(ctx.mainFile).text, 'Retomada') ?? '').split('\n').filter((line) => /li[cç](ão|ões)/i.test(line));
    log(`${ctx.ref} concluída.${lessons.length ? `\nLições para promover (código → checagem → uma linha no AGENTS.md):\n${lessons.join('\n')}` : ''}`);
    return 0;
  }, { home });
}

/** PR mode: the branch stays for the team's review; pushing is the human's call (`--push`). */
function deliverPr({ ctx, repoNames, body, task, push, remote, log }) {
  const ticket = (getField(task.text, 'Ticket') ?? '').replace(/^—$/, '');
  const title = `${ticket ? `${ticket}: ` : ''}${task.title.replace(/^T-\d+\s*[—-]\s*/, '')}`;
  const commands = repoNames.map((name) => {
    const path = ctx.worktreeOf(name);
    return { name, path, push: ['git', '-C', path, 'push', '-u', 'origin', ctx.branch], pr: ['gh', 'pr', 'create', '--head', ctx.branch, '--base', ctx.baseOf(name), '--title', title, '--body-file', body] };
  });
  if (!push) {
    log(`${ctx.ref} pronta para PR (corpo em ${body}). Para publicar, rode ag merge ${ctx.ref} --push, ou:`);
    for (const { path, push: pushArgv, pr } of commands) log(`  ${pushArgv.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}\n  (cd ${path} && ${pr.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')})`);
    return 0;
  }
  for (const { name, path, push: pushArgv, pr } of commands) {
    if (!remote(ctx.repos[name])) throw new Error(`${name} não tem remote origin: não há para onde enviar`);
    const pushed = spawnSync(pushArgv[0], pushArgv.slice(1), { encoding: 'utf8' });
    if (pushed.status !== 0) throw new Error(`push de ${name} falhou: ${pushed.stderr.trim()}`);
    log(`${name}: ${ctx.branch} enviada`);
    if (!hasBin('gh')) throw new Error('gh não instalado: instale e autentique antes de criar PRs');
    const opened = spawnSync(pr[0], pr.slice(1), { cwd: path, encoding: 'utf8' });
    if (opened.status === 0) { log(`  PR: ${opened.stdout.trim()}`); continue; }
    // A retry after a partial multi-repo delivery may find an already-created PR.
    const existing = spawnSync('gh', ['pr', 'view', ctx.branch, '--json', 'state,baseRefName,headRefOid'], { cwd: path, encoding: 'utf8' });
    let details;
    try { details = JSON.parse(existing.stdout); } catch { /* report below */ }
    if (existing.status !== 0 || details?.state !== 'OPEN' || details.baseRefName !== ctx.baseOf(name) || details.headRefOid !== git(path, ['rev-parse', 'HEAD']))
      throw new Error(`${name}: não foi possível criar ou confirmar o PR; confira gh auth status e o PR existente`);
    log(`${name}: PR existente confirmado`);
  }
  return 0;
}
