import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { criteria } from './evidence.mjs';
import { getField, getSection, isInvestigation } from './task.mjs';

/** The task asks to merge without the human (`Aceite: automático`). */
export const wantsAutoMerge = (task) => /^autom/i.test(getField(task.text ?? '', 'Aceite') ?? '');

/**
 * Who reviews a task: always `reviewer`; `reviewer_2` when the policy matches, and always for a
 * task that may merge without the human (each reviewer alone misses about a third of real issues).
 */
export function reviewersFor(task, agents) {
  const reviewers = [{ role: 'reviewer', ...agents.roles.reviewer }];
  const when = agents.review.secondOpinion;
  if (agents.roles.reviewer_2 && (wantsAutoMerge(task) || (when.risco ?? []).includes(task.risk) || (when.tamanho ?? []).includes(task.size)))
    reviewers.push({ role: 'reviewer_2', ...agents.roles.reviewer_2 });
  return reviewers;
}

/**
 * Why an approved task still needs the human's acceptance ([] when gates and reviewers are
 * enough): the task must ask for it and fit the auto_merge policy, every one of at least two
 * reviewers must approve without findings, and every criterion must have its evidence.
 */
export function autoMergeBlockers({ task, types, results, policy }) {
  const blockers = [];
  if (!policy.risco.includes(task.risk)) blockers.push(`risco ${task.risk}`);
  if (!policy.tamanho.includes(task.size)) blockers.push(`tamanho ${task.size}`);
  const sensitive = types.filter((type) => policy.neverTypes.includes(type));
  if (sensitive.length) blockers.push(`mudança de ${sensitive.join(', ')}`);
  if (isInvestigation(task.text)) blockers.push('investigação');
  if (results.length < 2) blockers.push('só um revisor');
  if (results.some(({ review }) => !review || !review.verdict.startsWith('aprovad') || review.findings.length)) blockers.push('revisor sem aprovação limpa');
  const evidence = getSection(task.text, 'Evidência') ?? '';
  if (/\*\*não verificado:/.test(evidence)) blockers.push('critério sem evidência');
  // A criterion added after the last check has no row in its table yet.
  const indexed = new Set([...evidence.matchAll(/^\| (A\d+) \|/gm)].map((match) => match[1]));
  if (criteria(task.text).some(({ id }) => !indexed.has(id))) blockers.push('critério novo depois do último check');
  return blockers;
}

/** Highest review round recorded in the task, and the commit it reviewed. */
export function lastRound(text) {
  const rounds = [...text.matchAll(/^### Rodada (\d+) — .*?`([0-9a-f]{7,40})`/gm)];
  if (!rounds.length) return { round: 0, head: null };
  const last = rounds.reduce((best, match) => (Number(match[1]) >= Number(best[1]) ? match : best));
  return { round: Number(last[1]), head: last[2] };
}

export function reviewPrompt({ ref, taskFile, cwd, base, head, previousHead, round, types, task, root, repos = [], focus }) {
  const scope = previousHead
    ? `Round ${round}: look at what changed since the last review (\`git diff ${previousHead}..HEAD\`) and check that every earlier finding in the task was fixed; report an earlier finding again only if it persists.`
    : `Round 1: the whole task diff (\`git diff ${base}...HEAD\`).`;
  return `You are an independent reviewer for task ${ref}. Use your \`review\` skill (if it is not loaded, read ${join(root, 'skills', 'review', 'SKILL.md')} and the checklists next to it).

- Task file: ${taskFile} (acceptance criteria, gate evidence under "Evidência", earlier rounds under "Revisão").
- Worktree: ${cwd}${repos.length > 1 ? ` (one folder per repo: ${repos.join(', ')}; run each git command inside its folder)` : ''}, commit ${head}. Read-only: do not edit, create or delete any file.
- ${scope}
- Change types: ${types.join(', ') || 'docs/config only'}; risk ${task.risk}; size ${task.size}.${isInvestigation(task.text) ? '\n- This is an investigation: the deliverable is the task\'s "Relatório", not code. Review it with `checklists/investigation.md`.' : ''}
- Project rules: AGENTS.md at the repo root and in the areas the diff touches.${focus ? `\n- Your focus: ${focus}. Go deepest there, and still report any blocker you see outside it.` : ''}

End your answer with exactly one fenced json block, nothing after it:
\`\`\`json
{"verdict": "aprovada | correções necessárias | não verificável",
 "findings": [{"severity": 1, "file": "path", "line": 1, "summary": "the defect", "scenario": "input/state → wrong result", "evidence": "how you know", "human_decision": false}],
 "summary": "3 lines for the human: what changed, where the risk is, how to revert"}
\`\`\`
Set "human_decision": true only for a product question the code cannot answer.`;
}

/** argv from the harness's read-only review template, plus model/effort when the role sets them. */
export function reviewArgv(harness, reviewer, values) {
  if (!harness?.review) throw new Error(`o harness ${reviewer.harness} não tem "review" em agents.yaml`);
  const fill = (arg) => arg.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? '');
  const argv = harness.review.map(fill);
  if (reviewer.model && reviewer.model !== 'default' && harness.model_args) argv.push(...harness.model_args.map((arg) => fill(arg.replace('{model}', reviewer.model))));
  if (reviewer.effort && reviewer.effort !== 'default' && harness.effort_args) argv.push(...harness.effort_args.map((arg) => fill(arg.replace('{effort}', reviewer.effort))));
  return argv;
}

/** Runs one reviewer headless; resolves to its final text (the {out} file when the template writes one). */
export function runReviewer({ argv, cwd, out, logPath, timeoutMs = 45 * 60 * 1000 }) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    const finish = (code, error) => {
      clearTimeout(timer);
      writeFileSync(logPath, `${stdout}\n--- stderr ---\n${stderr}${error ? `\n${error.message}` : ''}`);
      const text = argv.includes(out) && existsSync(out) ? readFileSync(out, 'utf8') : stdout;
      writeFileSync(out, text);
      resolve({ code, text });
    };
    child.on('error', (error) => finish(127, error));
    child.on('close', (code) => finish(code));
  });
}

/** The verdict JSON at the end of a review, normalized; null when the reviewer gave none. */
export function parseReview(text) {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)].map((match) => match[1]).reverse();
  for (const candidate of [...blocks, text]) {
    try {
      const data = JSON.parse(candidate.trim());
      if (typeof data?.verdict !== 'string') continue;
      return {
        verdict: data.verdict.trim().toLowerCase(),
        summary: String(data.summary ?? '').trim(),
        findings: (Array.isArray(data.findings) ? data.findings : []).map((finding) => ({
          severity: Number(finding.severity) || 0,
          file: String(finding.file ?? ''),
          line: finding.line ?? '',
          summary: String(finding.summary ?? '').trim(),
          scenario: String(finding.scenario ?? '').trim(),
          evidence: String(finding.evidence ?? '').trim(),
          humanDecision: finding.human_decision === true,
        })),
      };
    } catch {
      // not this block
    }
  }
  return null;
}

/** Markdown block for the task's Revisão section. */
export function reviewBlock({ round, reviewer, head, review, logRel }) {
  const title = `### Rodada ${round} — ${reviewer.harness} (${reviewer.role}) · \`${head}\` · ${review?.verdict ?? 'sem veredito'}`;
  if (!review) return `${title}\n\nO revisor não devolveu o JSON de veredito; saída em \`${logRel}\`.`;
  const findings = [...review.findings]
    .sort((a, b) => b.severity - a.severity)
    .map((f) => `- [${f.severity}] \`${f.file}${f.line ? `:${f.line}` : ''}\` — ${f.summary}${f.scenario ? ` Cenário: ${f.scenario}` : ''}${f.evidence ? ` Evidência: ${f.evidence}` : ''}${f.humanDecision ? ' **(decisão sua)**' : ''}`);
  return [title, '', ...(findings.length ? findings : ['Sem achados.']), '', `Resumo: ${review.summary || '—'}`, '', `Saída completa: \`${logRel}\``].join('\n');
}

/**
 * Next status from all reviewers of a round. Only the human can settle a product question or a
 * review that never came back (no verdict JSON). "Não verificável" means the evidence is missing,
 * so it goes back to the implementer like a correction, with the reviewer's reason.
 */
export function decide(results) {
  const pendencias = [];
  for (const { reviewer, review, logRel } of results) {
    if (!review) pendencias.push(`- Decisão: o revisor ${reviewer.harness} não devolveu veredito (veja \`${logRel}\`); repetir ou seguir sem ele? (recomendação: repetir)`);
    for (const finding of review?.findings ?? [])
      if (finding.humanDecision) pendencias.push(`- Decisão: ${finding.summary} (levantada por ${reviewer.harness})`);
  }
  if (pendencias.length) return { status: 'bloqueada', pendencias, unverified: [] };
  const unverified = results.filter(({ review }) => review.verdict.startsWith('não verific')).map(({ reviewer, review }) => `${reviewer.harness}: ${review.summary || 'sem motivo'}`);
  const corrections = unverified.length || results.some(({ review }) => review.verdict.startsWith('correç') || review.findings.length > 0);
  return { status: corrections ? 'implementando' : 'revisada', pendencias, unverified };
}

export function ensureDir(path) {
  mkdirSync(path, { recursive: true });
  return path;
}
