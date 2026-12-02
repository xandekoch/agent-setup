import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { expandHome } from '../config.mjs';
import { reviewArgv, runReviewer } from '../review.mjs';

const JSON_CONTRACT = `

End your answer with exactly one fenced json block listing every finding, nothing after it:
\`\`\`json
{"findings": [{"file": "path", "line": 1, "summary": "the defect", "scenario": "input/state → wrong result"}]}
\`\`\``;

/** Findings from the last fenced json block of a reviewer's answer ([] when there is none). */
export function parseFindings(text) {
  for (const block of [...text.matchAll(/```json\s*([\s\S]*?)```/g)].map((match) => match[1]).reverse()) {
    try {
      const data = JSON.parse(block.trim());
      if (Array.isArray(data.findings)) return data.findings;
    } catch {
      // not this block
    }
  }
  return [];
}

/** Known issues a set of findings hits: a finding naming one of the issue's files and keywords. */
export function score(issues, findings) {
  const found = new Set();
  for (const issue of issues)
    for (const finding of findings) {
      const file = String(finding.file ?? '');
      const text = `${finding.summary ?? ''} ${finding.scenario ?? ''} ${finding.evidence ?? ''}`.toLowerCase();
      if (issue.files.some((name) => file.endsWith(name) || file.includes(name)) && issue.keywords.some((keyword) => text.includes(String(keyword).toLowerCase()) || file.toLowerCase().includes(String(keyword).toLowerCase()))) {
        found.add(issue.id);
        break;
      }
    }
  return found;
}

/**
 * Who competes: each harness named on the command line (with the model of the role that uses it),
 * or else each reviewer role as configured (two Claude reviewers with different models or focus
 * count as two).
 */
export function contestants(args, agents) {
  if (args.length) return args.map((harness) => ({ ...(Object.values(agents.roles).find((role) => role.harness === harness) ?? {}), harness, role: harness, label: harness }));
  return ['reviewer', 'reviewer_2']
    .filter((role) => agents.roles[role])
    .map((role) => {
      const spec = agents.roles[role];
      return { ...spec, role, label: `${role} (${spec.harness}${spec.model && spec.model !== 'default' ? ` ${spec.model}` : ''})` };
    });
}

/**
 * `ag eval [harness...]`: replays an eval (the first cross-model audit by default) on the code as it
 * was, with each reviewer harness (the reviewer roles when none is named), and reports how many of
 * the known real issues each one finds. Run it before switching a reviewer's model or harness.
 */
export async function runEval({ args, home, root, agents, log, evalFile = existsSync(join(home, '.agent-setup', 'evals', 'setup-audit.yaml')) ? join(home, '.agent-setup', 'evals', 'setup-audit.yaml') : join(root, 'evals', 'setup-audit.yaml') }) {
  const spec = parse(readFileSync(evalFile, 'utf8'));
  const reviewers = contestants(args, agents);
  const scratch = mkdtempSync(join(tmpdir(), 'ag-eval-'));
  const checkouts = {};
  try {
    for (const [name, repo] of Object.entries(spec.repos)) {
      const path = join(scratch, name);
      const added = spawnSync('git', ['-C', expandHome(repo.path, home), 'worktree', 'add', '-q', '--detach', path, repo.commit], { encoding: 'utf8' });
      if (added.status !== 0) throw new Error(`não consegui abrir ${name} em ${repo.commit}: ${added.stderr.trim()}`);
      checkouts[name] = path;
    }
    const prompt = readFileSync(join(dirname(evalFile), spec.prompt), 'utf8').replace(/\{(\w[\w-]*)\}/g, (match, key) => checkouts[key] ?? match);
    const cwd = Object.values(checkouts)[0];
    log(`eval ${spec.prompt}: ${spec.issues.length} problemas conhecidos · revisores: ${reviewers.map((reviewer) => reviewer.label).join(', ')}`);
    const results = await Promise.all(
      reviewers.map(async (reviewer, index) => {
        const started = Date.now();
        const out = join(scratch, `${index}-${reviewer.role}.md`);
        const focused = `${prompt}${reviewer.focus ? `\n\nYour focus: ${reviewer.focus}. Go deepest there, and still report anything real outside it.` : ''}${JSON_CONTRACT}`;
        const argv = reviewArgv(agents.harnesses[reviewer.harness], reviewer, { prompt: focused, out, root });
        const { text } = await runReviewer({ argv, cwd, out, logPath: join(scratch, `${index}-${reviewer.role}.log`) });
        const findings = parseFindings(text);
        return { harness: reviewer.label, findings, found: score(spec.issues, findings), minutes: Math.round((Date.now() - started) / 60000) };
      }),
    );
    log('\n| Revisor | Achados | Bugs conhecidos achados | Tempo |\n| --- | --- | --- | --- |');
    for (const result of results) log(`| ${result.harness} | ${result.findings.length} | ${result.found.size}/${spec.issues.length} | ${result.minutes} min |`);
    const union = new Set(results.flatMap((result) => [...result.found]));
    log(`\nJuntos: ${union.size}/${spec.issues.length}.`);
    for (const result of results) {
      const only = [...result.found].filter((id) => results.every((other) => other === result || !other.found.has(id)));
      if (only.length) log(`Só ${result.harness}: ${only.join(', ')}.`);
    }
    const missed = spec.issues.filter((issue) => !union.has(issue.id));
    if (missed.length) log(`Ninguém achou: ${missed.map((issue) => `${issue.id} (${issue.title})`).join('; ')}.`);
    return 0;
  } finally {
    for (const [name, path] of Object.entries(checkouts)) spawnSync('git', ['-C', expandHome(spec.repos[name].path, home), 'worktree', 'remove', '--force', path]);
    rmSync(scratch, { recursive: true, force: true });
  }
}
