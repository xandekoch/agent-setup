import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, relative, sep } from 'node:path';
import { getSection } from './task.mjs';

/**
 * Evidence contract: during `ag check` every gate gets AG_EVIDENCE_DIR and may write, per change
 * type, `$AG_EVIDENCE_DIR/<type>/summary.md` (a few lines for the human) plus any artifacts
 * (videos, screenshots, an HTML report at `report/index.html`, SQL). ag indexes it into the task.
 */
export const EVIDENCE_TYPES = {
  ui: /\b(ui|browser|navegador|tela|playwright|visual)\b/i,
  api: /\b(api|http)\b/i,
  db: /(banco|postgres|sql|migra)/i,
  integration: /integra/i,
  job: /\b(job|outbox|worker)\b/i,
  nfr: /(nfr|p95|carga|latênc)/i,
};

const LABEL = { ui: 'UI', api: 'API', db: 'banco', integration: 'integração', job: 'job', nfr: 'NFR' };

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

/** What each change type left in the evidence folder: its summary and artifacts by kind. */
export function collectEvidence(dir) {
  if (!existsSync(dir)) return {};
  const result = {};
  for (const type of readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory())) {
    // Hidden files are tool bookkeeping (Playwright's .last-run.json), never evidence.
    const all = files(join(dir, type)).filter((path) => !basename(path).startsWith('.'));
    const summaryPath = join(dir, type, 'summary.md');
    const by = (extensions) => all.filter((path) => extensions.includes(extname(path).toLowerCase()));
    result[type] = {
      summary: existsSync(summaryPath) ? readFileSync(summaryPath, 'utf8').trim() : '',
      report: all.find((path) => path.endsWith(join('report', 'index.html'))) ?? null,
      videos: by(['.webm', '.mp4']),
      screenshots: by(['.png', '.jpg', '.jpeg']),
      other: all.filter((path) => path !== summaryPath && !['.webm', '.mp4', '.png', '.jpg', '.jpeg'].includes(extname(path).toLowerCase()) && !path.includes(`${sep}report${sep}`)),
    };
  }
  return result;
}

/** Acceptance criteria and the evidence types each one asks for ("· evidência: browser e HTTP"). */
export function criteria(text) {
  return (getSection(text, 'Critérios de aceite') ?? '')
    .split('\n')
    .map((line) => line.match(/^- \[[ xX]\] (A\d+)\b.*?(?:·\s*evid[êe]ncia:\s*(.*))?$/))
    .filter(Boolean)
    .map(([, id, asks = '']) => ({ id, types: Object.keys(EVIDENCE_TYPES).filter((type) => EVIDENCE_TYPES[type].test(asks)) }));
}

/** Markdown for the task: criterion × evidence available, then what each type collected. */
export function evidenceBlock({ text, evidence, head, base }) {
  const available = Object.keys(evidence).filter((type) => evidence[type].summary || evidence[type].report || evidence[type].videos.length || evidence[type].screenshots.length || evidence[type].other.length);
  const rows = criteria(text).map(({ id, types }) => {
    const missing = types.filter((type) => !available.includes(type));
    const have = types.filter((type) => available.includes(type)).map((type) => LABEL[type]);
    return `| ${id} | ${types.map((type) => LABEL[type]).join(', ') || '—'} | ${have.join(', ') || '—'}${missing.length ? ` · **não verificado: ${missing.map((type) => LABEL[type]).join(', ')}**` : ''} |`;
  });
  const lines = [`**Evidência coletada** em \`${head}\` (só existe enquanto a worktree existe; o merge arquiva em \`~/.agent-setup/evidence/\`)`];
  if (rows.length) lines.push('', '| Critério | Pede | Disponível |', '| --- | --- | --- |', ...rows);
  for (const type of available) {
    const entry = evidence[type];
    const parts = [
      entry.report && `relatório \`${relative(base, entry.report)}\``,
      entry.videos.length && `${entry.videos.length} vídeo(s)`,
      entry.screenshots.length && `${entry.screenshots.length} captura(s)`,
      entry.other.length && entry.other.slice(0, 5).map((path) => `\`${relative(base, path)}\``).join(', '),
    ].filter(Boolean);
    lines.push('', `**${LABEL[type] ?? type}**${parts.length ? ` — ${parts.join(' · ')}` : ''}`);
    if (entry.summary) lines.push('', entry.summary);
  }
  if (!available.length) lines.push('', 'Nenhum gate deixou evidência; os critérios ficam não verificados até o implementador registrar a evidência à mão.');
  return lines.join('\n');
}
