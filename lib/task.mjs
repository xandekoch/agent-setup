import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** `app/T-102`, `T-102`, `t102` or `102` → { project, number: '102', id: 'T-102', ref }. */
export function parseTaskRef(input, defaultProject) {
  const match = String(input).trim().match(/^(?:([a-z][a-z0-9-]*)\/)?(?:t-?)?(\d{1,4})$/i);
  if (!match) throw new Error(`task inválida: ${input} (use T-102 ou app/T-102)`);
  const number = match[2].padStart(3, '0');
  const project = match[1]?.toLowerCase() ?? defaultProject;
  const id = `T-${number}`;
  return { project, number, id, ref: project ? `${project}/${id}` : id };
}

const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Value of a header line such as `Status: pronta`, or null. */
export function getField(text, name) {
  return text.match(new RegExp(`^${escape(name)}:[ \\t]*(.*)$`, 'm'))?.[1]?.trim() ?? null;
}

/** Replaces a header line, or adds it right below the title when the task predates the field. */
export function setField(text, name, value) {
  const line = new RegExp(`^${escape(name)}:.*$`, 'm');
  if (line.test(text)) return text.replace(line, `${name}: ${value}`);
  return text.replace(/^(# .*\n\n?)/, `$1${name}: ${value}\n`);
}

function sectionRange(text, heading) {
  const start = text.search(new RegExp(`^## ${escape(heading)}[ \\t]*$`, 'm'));
  if (start < 0) return null;
  const bodyStart = text.indexOf('\n', start) + 1 || text.length;
  const next = text.slice(bodyStart).search(/^## /m);
  return { start, bodyStart, end: next < 0 ? text.length : bodyStart + next };
}

/** Body of a `## heading` section (without the heading), or null. */
export function getSection(text, heading) {
  const range = sectionRange(text, heading);
  return range ? text.slice(range.bodyStart, range.end).trim() : null;
}

/** Replaces a section body, or appends the section when missing. */
export function setSection(text, heading, body) {
  const range = sectionRange(text, heading);
  const block = `\n${body.trim()}\n\n`;
  if (!range) return `${text.trimEnd()}\n\n## ${heading}\n${block}`;
  return `${text.slice(0, range.bodyStart)}${block}${text.slice(range.end)}`.replace(/\n{3,}$/, '\n');
}

/** Appends to a section without touching what agents or the human wrote there. */
export function appendToSection(text, heading, block) {
  const current = getSection(text, heading) ?? '';
  return setSection(text, heading, current ? `${current}\n\n${block.trim()}` : block);
}

/** Replaces the block ag owns inside a section (between ag markers), keeping the rest. */
export function setOwnedBlock(text, heading, name, block) {
  const open = `<!-- ag:${name} -->`;
  const close = `<!-- /ag:${name} -->`;
  const owned = `${open}\n${block.trim()}\n${close}`;
  const current = getSection(text, heading) ?? '';
  const pattern = new RegExp(`${escape(open)}[\\s\\S]*?${escape(close)}`);
  return setSection(text, heading, pattern.test(current) ? current.replace(pattern, () => owned) : `${owned}\n\n${current}`);
}

/** `Tipo: investigação`: the deliverable is the task's Relatório, never production code. */
export const isInvestigation = (text) => /^investiga/i.test(getField(text, 'Tipo') ?? '');

export function readTask(path) {
  const text = readFileSync(path, 'utf8');
  return {
    path,
    text,
    title: text.match(/^# (.+)$/m)?.[1] ?? '',
    status: getField(text, 'Status') ?? '',
    size: (getField(text, 'Tamanho') ?? 'M').charAt(0).toUpperCase(),
    risk: /^alto/i.test(getField(text, 'Risco') ?? '') ? 'alto' : 'baixo',
    repos: [...new Set((getField(text, 'Repos') ?? '').split(/[,\s]+/).filter((repo) => repo && repo !== '—'))],
  };
}

/** Rewrites one header field in the file and returns the new text. */
export function updateField(path, name, value) {
  const text = setField(readFileSync(path, 'utf8'), name, value);
  writeFileSync(path, text);
  return text;
}

/** Next free task number in a tasks folder ('001' when empty). */
export function nextNumber(dir) {
  const numbers = readdirSync(dir)
    .map((name) => name.match(/^T-(\d{3,})\.md$/)?.[1])
    .filter(Boolean)
    .map(Number);
  return String((numbers.length ? Math.max(...numbers) : 0) + 1).padStart(3, '0');
}

/**
 * A new task file from the template, with its number, title and repo filled in, and the whole
 * request quoted under Objetivo so it survives even when handing it to the planner fails.
 */
export function createTask({ templatePath, dir, number, title, repo, request = '' }) {
  let text = readFileSync(templatePath, 'utf8').replace(/^# .*$/m, `# T-${number} — ${title}`);
  text = setField(text, 'Status', 'rascunho');
  if (request.trim()) text = setSection(text, 'Objetivo', `Pedido (ag new, ${new Date().toISOString().slice(0, 10)}):\n\n${request.trim().split('\n').map((line) => `> ${line}`.trimEnd()).join('\n')}\n\n${getSection(text, 'Objetivo') ?? ''}`);
  if (repo) text = setField(text, 'Repos', repo);
  const path = join(dir, `T-${number}.md`);
  writeFileSync(path, text, { flag: 'wx' });
  return path;
}
