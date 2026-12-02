import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectBoard, formatBoard, openItems } from '../lib/board.mjs';

const task = (id, fields, pendencias = '') =>
  `# ${id} — Tarefa ${id}\n\n${Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join('\n')}\n\n## Objetivo\n\nx\n\n## Pendências\n\n${pendencias}\n\n## Retomada\n`;

function fixture(t, agents) {
  const home = mkdtempSync(join(tmpdir(), 'ag-board-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(join(repo, '.ag'), { recursive: true });
  mkdirSync(join(repo, 'docs', 'tasks'), { recursive: true });
  writeFileSync(join(repo, '.ag', 'project.yaml'), 'tasks: docs/tasks\n');
  const write = (dir, id, text) => writeFileSync(join(dir, `${id}.md`), text);
  const tasks = join(repo, 'docs', 'tasks');
  write(tasks, 'T-001', task('T-001', { Status: 'concluída' }));
  write(tasks, 'T-002', task('T-002', { Status: 'bloqueada' }, '- Decisão: cobrar frete na excursão? (recomendação: não)\n- Decidido pelo usuário em 2026-12-01. Saída manual.'));
  write(tasks, 'T-003', task('T-003', { Status: 'pronta', 'Depende de': 'T-001' }));
  write(tasks, 'T-004', task('T-004', { Status: 'pronta', 'Depende de': 'T-005' }));
  write(tasks, 'T-005', task('T-005', { Status: 'implementando', Risco: 'alto' }));
  write(tasks, 'T-006', task('T-006', { Status: 'pronta', Tamanho: 'G' }));
  write(tasks, 'T-007', task('T-007', { Status: 'rascunho' }, '- Decisão: pergunta fechada (recomendação: …)\n- Acesso: serviço → `comando de login`'));
  // T-005 runs in a worktree whose copy is ahead of the main one (reviewed, awaiting acceptance).
  const worktree = join(home, '.agent-setup', 'worktrees', 'demo', 'T-005', 'app', 'docs', 'tasks');
  mkdirSync(worktree, { recursive: true });
  write(worktree, 'T-005', task('T-005', { Status: 'revisada', Risco: 'alto' }, '- Acesso: railway → `railway login`'));
  execFileSync('git', ['init', '-q', join(home, '.agent-setup', 'worktrees', 'demo', 'T-005', 'app')]);
  const projects = { limits: { global: 5 }, projects: { demo: { home: '~/repo', repos: { app: '~/repo' }, limit: 3 } } };
  const herdr = { available: () => agents !== null, agents: () => agents ?? [] };
  return { home, projects, herdr };
}

test('open items skip decided lines and the template placeholders', () => {
  const text = task('T-1', { Status: 'rascunho' }, '- Decisão: A ou B? (recomendação: A)\n- Decidido pelo usuário em 2026-12-01. C.\n- Decisão: pergunta fechada (recomendação: …)\n- Acesso: aws → `aws sso login`');
  assert.deepEqual(openItems(text), { decisions: ['A ou B? (recomendação: A)'], accesses: ['aws → `aws sso login`'] });
});

test('board puts what needs the human first and reads the worktree copy of running tasks', (t) => {
  const { home, projects, herdr } = fixture(t, [{ name: 'demo-t005-impl', agent_status: 'idle' }]);
  const text = formatBoard(collectBoard({ projects, home, herdr }), { project: 'demo' });
  const order = ['Decisões suas', 'Para aceite', 'Acessos pendentes', 'Prontas:'].map((title) => text.indexOf(title));
  assert.ok(order.every((index, i) => index >= 0 && (i === 0 || index > order[i - 1])), text);
  assert.match(text, /demo\/T-002 {2}cobrar frete na excursão\?/);
  assert.match(text, /demo\/T-005 {2}Tarefa T-005 · ag accept demo\/T-005 · risco alto/);
  assert.match(text, /demo\/T-005 {2}railway → `railway login`/);
  assert.match(text, /Prontas: demo\/T-003, demo\/T-004 \(espera T-005\)/);
  assert.doesNotMatch(text, /T-006|T-007|pergunta fechada/);
  assert.doesNotMatch(text, /Anomalias/);
});

test('board flags a running task without its agent and an agent without a worktree', (t) => {
  const { home, projects, herdr } = fixture(t, [{ name: 'demo-t009-impl', agent_status: 'working' }]);
  // Make T-005's worktree copy "implementando" so it counts as running.
  writeFileSync(join(home, '.agent-setup', 'worktrees', 'demo', 'T-005', 'app', 'docs', 'tasks', 'T-005.md'), task('T-005', { Status: 'implementando' }));
  const text = formatBoard(collectBoard({ projects, home, herdr }));
  assert.match(text, /Portfólio · rodando 1\/5/);
  assert.match(text, /demo {2}rodando 1\/3 · prontas 1 · bloqueadas 1 · rascunhos 1/);
  assert.match(text, /demo\/T-005 está implementando sem implementador no Herdr/);
  assert.match(text, /agente demo-t009-impl sem worktree de task/);
});

test('board resolves dependencies in their own projects and keeps cancelled tasks blocking', (t) => {
  const { home, projects, herdr } = fixture(t, null);
  const other = join(home, 'other');
  mkdirSync(join(other, '.ag'), { recursive: true });
  mkdirSync(join(other, 'docs', 'tasks'), { recursive: true });
  writeFileSync(join(other, '.ag', 'project.yaml'), 'tasks: docs/tasks\n');
  writeFileSync(join(other, 'docs', 'tasks', 'T-001.md'), task('T-001', { Status: 'cancelada' }));
  projects.projects.other = { home: '~/other', repos: { app: '~/other' } };
  writeFileSync(join(home, 'repo', 'docs', 'tasks', 'T-003.md'), task('T-003', { Status: 'pronta', 'Depende de': 'other/T-001' }));
  const output = formatBoard(collectBoard({ projects, home, herdr }), { project: 'demo' });
  assert.match(output, /demo\/T-003 \(espera other\/T-001\)/);
});

test('openItems reads decisions and accesses written in bold or with a label, never decided ones', () => {
  const text = task('T-107', { Status: 'bloqueada' }, [
    '- **Decisão pendente (A5)**: ler o adaptador da worktree? (recomendação: sim)',
    '- **Decisão:** cobrar frete? (recomendação: não)',
    '- Acesso pendente: railway → `railway login`',
    '- Decidido: rodada extra de revisão autorizada em 2026-12-01',
    '- **Decisão (decidida em 01/12/2026 pelo humano): seguir sem o spec.**',
    '- Decisão aprovada D5: preservar ABC separada',
    '- Decisão técnica: usar a fila existente',
    '- Decisão: pergunta fechada (recomendação: …)',
  ].join('\n'));
  assert.deepEqual(openItems(text), {
    decisions: ['(A5) ler o adaptador da worktree? (recomendação: sim)', 'cobrar frete? (recomendação: não)'],
    accesses: ['railway → `railway login`'],
  });
});
