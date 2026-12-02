import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROOT } from '../lib/config.mjs';
import { main } from '../lib/cli.mjs';
import { initSpace } from '../lib/space.mjs';
import { createUiServer } from '../lib/ui.mjs';
import { evidencePath, recordEvidence } from './evidence.mjs';
import { startLive } from '../lib/live.mjs';

const hostOf = (base) => `localhost:${new URL(base).port}`;
/** A request with headers fetch refuses to send (Host), straight to 127.0.0.1. */
const raw = (base, path, headers) =>
  new Promise((resolve, reject) => {
    request(`${base}${path}`, { headers }, (response) => {
      let body = '';
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    }).on('error', reject).end();
  });

/** A task shaped like app/T-107: two rounds asking for corrections, then the human decided, accepted and it merged. */
const CONCLUDED = `# T-002 — Gate de contratos

Status: concluída

## Objetivo

> Pedido citado com um exemplo: <!-- ag:aceite -->**Aceite** de exemplo, não real.<!-- /ag:aceite -->

## Pendências

- Decidido em 01/12/2026 pelo humano: (a) A5 aceito como verificação pós-merge. Revisão 2 sem achados.

Escolhas técnicas feitas pelo padrão do projeto:

- Tirar a data em vez de regravar.

## Resumo para aceite

Resultado: a entrega está pronta para validação.

Como validar: abra a tela e confira o resultado.

## Evidência

<!-- ag:aceite -->
**Aceite** do usuário em 2026-12-01.
<!-- /ag:aceite -->

<!-- ag:merge -->
**Merge** em 2026-12-01T18:02Z: app \`aaa1111..bbb2222\`.
<!-- /ag:merge -->

## Revisão

### Rodada 1 — codex (reviewer) · \`637689fc\` · correções necessárias

- achado

### Rodada 2 — codex (reviewer) · \`f23a5dd2\` · correções necessárias
`;

function fixture(t, { portfolio = null, capture = () => {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ag-ui-'));
  capture(home);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(join(repo, '.ag'), { recursive: true });
  mkdirSync(join(repo, 'docs', 'tasks'), { recursive: true });
  writeFileSync(join(repo, '.ag', 'project.yaml'), 'tasks: docs/tasks\n');
  writeFileSync(join(repo, 'docs', 'tasks', 'T-001.md'), '# T-001 — Excursões\n\nStatus: revisada\nTicket: JIRA-7\n\n## Pendências\n\n- **Decisão:** cobrar frete? (recomendação: não)\n\n## Resumo para aceite\n\nResultado validado no vídeo `evidence/ui/jornada.webm`.\n\n## Revisão\n\n### Rodada 1 — codex (reviewer) · `abc1234` · aprovada\n');
  writeFileSync(join(repo, 'docs', 'tasks', 'T-002.md'), CONCLUDED);
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'docs(T-001): concluída']);
  const archive = join(home, '.agent-setup', 'evidence', 'demo', 'T-001', 'evidence', 'ui');
  mkdirSync(join(archive, 'report'), { recursive: true });
  writeFileSync(join(archive, 'jornada.webm'), Buffer.from('0123456789'));
  writeFileSync(join(archive, 'report', 'index.html'), '<h1>relatório</h1>');
  // A symlink planted in the evidence that points outside it.
  writeFileSync(join(home, 'segredo.txt'), 'não sirva');
  symlinkSync(join(home, 'segredo.txt'), join(archive, 'segredo.txt'));
  mkdirSync(join(repo, 'docs', 'decisions'));
  writeFileSync(join(repo, 'docs', 'decisions', 'decisao.json'), '{"ok":true}');
  symlinkSync(join(home, 'segredo.txt'), join(repo, 'docs', 'decisions', 'segredo.txt'));
  const research = join(home, '.agent-setup', 'research', 'demo', 'T-001');
  mkdirSync(research, { recursive: true });
  execFileSync('git', ['-C', join(home, '.agent-setup'), 'init', '-q']);
  execFileSync('git', ['-C', join(home, '.agent-setup'), 'config', 'user.name', 'test']);
  execFileSync('git', ['-C', join(home, '.agent-setup'), 'config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(research, 'estudo.md'), '# Estudo\n\nUma explicação.\n');
  writeFileSync(join(research, 'diagrama.html'), '<h1>Diagrama</h1><script>window.bad = true</script>');
  const projects = { limits: { global: 5 }, projects: { demo: { home: '~/repo', repos: { app: '~/repo' } } } };
  const server = createUiServer({ projects: portfolio ? () => portfolio(projects, home) : projects, home, root: ROOT, herdr: { available: () => false }, intervalMs: 50 });
  t.after(() => server.close());
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

test('ag ui serves the board, a task in full and its evidence with byte ranges, nothing outside it', async (t) => {
  const base = await fixture(t);
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Ponte do Capitão<\/title>/);

  const summary = await (await fetch(`${base}/api/summary`)).json();
  assert.deepEqual(summary.tasks.map(({ ref, phase, ticket, decisions }) => [ref, phase, ticket, decisions]), [
    ['demo/T-001', 'revisada', 'JIRA-7', ['cobrar frete? (recomendação: não)']],
    ['demo/T-002', 'concluída', null, []],
  ]);

  const detail = await (await fetch(`${base}/api/task/demo/T-001`)).json();
  assert.equal(detail.reviews[0].verdict, 'aprovada');
  assert.deepEqual(detail.closure, { status: 'revisada', decisions: [], acceptance: null, merge: null }, 'only the rounds when nothing closed the cycle');
  assert.equal(detail.commits[0].subject, 'docs(T-001): concluída');
  const video = detail.evidence.find((file) => file.path.endsWith('jornada.webm'));
  assert.match(video.url, /^\/files\/[a-f0-9]{64}\/demo\/T-001\/arquivada\/evidence\/ui\/jornada\.webm$/);

  // Evidence lives in its own origin (localhost): the board's links are sent there.
  const moved = await fetch(`${base}${video.url}`, { redirect: 'manual' });
  assert.equal(moved.status, 302);
  assert.equal(moved.headers.get('location'), `${base.replace('127.0.0.1', 'localhost')}${video.url}`);
  const part = await raw(base, video.url, { Host: hostOf(base), Range: 'bytes=2-5' });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], 'bytes 2-5/10');
  assert.equal(part.headers['content-type'], 'video/webm');
  assert.equal(part.body, '2345');
  const reportFile = detail.evidence.find((file) => file.path.endsWith('report/index.html'));
  const report = await raw(base, reportFile.url, { Host: hostOf(base) });
  assert.match(report.body, /relatório/);
  assert.equal((await raw(base, '/api/summary', { Host: hostOf(base) })).status, 403, 'a report cannot read the API');
  const stolen = detail.research[0].url.replace(/^\/research-files\/[a-f0-9]{64}\//, `/research-files/${video.url.split('/')[2]}/`);
  assert.equal((await raw(base, stolen, { Host: hostOf(base) })).status, 404, 'evidence token cannot access research');

  assert.equal((await raw(base, '/files/demo/T-001/arquivada/%E0%A4%A', { Host: hostOf(base) })).status, 400);
  for (const path of ['/files/demo/T-001/arquivada/evidence/ui/segredo.txt', '/files/demo/T-001/arquivada/..%2F..%2F..%2F..%2Frepo%2F.ag%2Fproject.yaml', '/files/demo/T-001/outra/x', '/files/nope/T-001/arquivada/x'])
    assert.equal((await raw(base, path, { Host: hostOf(base) })).status, 404, path);
  assert.equal((await fetch(`${base}/api/task/demo/..`)).status, 404);
  // fetch cannot forge Host; a raw request can, like a DNS-rebinding page would.
  assert.equal((await raw(base, '/api/summary', { Host: 'evil.example' })).status, 403);
});

test('UI actions reject cross-origin and unauthenticated requests', async (t) => {
  const base = await fixture(t);
  const page = await (await fetch(base)).text();
  const token = page.match(/name="ag-action-token" content="([a-f0-9]+)"/)?.[1];
  assert.ok(token);
  const send = (origin, secret) => fetch(`${base}/api/action`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Ag-Token': secret }, body: JSON.stringify({ action: 'new', project: 'demo', text: 'pedido' }) });
  assert.equal((await send('https://attacker.invalid', token)).status, 403);
  assert.equal((await send(base, 'invalid')).status, 403);
  const response = await send(base, token);
  assert.equal(response.status, 200);
  assert.match((await response.json()).message, /criada demo\/T-003/);
  const summary = await (await fetch(`${base}/api/summary`)).json();
  assert.ok(summary.tasks.some((task) => task.ref === 'demo/T-003'));
  const research = await fetch(`${base}/api/action`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', 'X-Ag-Token': token }, body: JSON.stringify({ action: 'research', project: 'demo', id: 'T-001', text: 'Como funciona?' }) });
  assert.equal(research.status, 200);
  assert.match((await research.json()).message, /pesquisa pendente registrada[\s\S]*abra claude/);
  const detail = await (await fetch(`${base}/api/task/demo/T-001`)).json();
  assert.ok(detail.research.some((file) => file.path.startsWith('pendente-')));
});

test('viewer formats JSON and refuses traversal and symlinks', async (t) => {
  const base = await fixture(t);
  const query = (name) => `${base}/api/view?${new URLSearchParams({ project: 'demo', category: 'decisions', name })}`;
  const valid = await (await fetch(query('decisao.json'))).json();
  assert.equal(valid.content, '{\n  "ok": true\n}');
  assert.equal((await fetch(query('segredo.txt'))).status, 404);
  assert.equal((await fetch(query('../segredo.txt'))).status, 404);
});

test('research files appear with sandboxed HTML and safe Markdown', async (t) => {
  const base = await fixture(t);
  const task = await (await fetch(`${base}/api/task/demo/T-001`)).json();
  assert.deepEqual(task.research.map((file) => file.path), ['diagrama.html', 'estudo.md']);
  const markdown = await (await fetch(`${base}/api/view?${new URLSearchParams({ project: 'demo', category: 'research', id: 'T-001', name: 'estudo.md' })}`)).json();
  assert.match(markdown.content, /Uma explicação/);
  const redirect = await fetch(`${base}${task.research[0].url}`, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  const html = await fetch(redirect.headers.get('location'));
  assert.match(html.headers.get('content-security-policy'), /sandbox/);
  assert.match(html.headers.get('content-security-policy'), /default-src 'none'/);
});

test('ag ui tells open pages when the board changed', async (t) => {
  const base = await fixture(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(`${base}/events`, { signal: controller.signal });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /^event: changed\ndata: [0-9a-f]{40}\n\n/);
});

test('status ao vivo chega ao quadro enquanto o check está rodando', async (t) => {
  let home;
  const base = await fixture(t, { capture: (value) => { home = value; } });
  const live = startLive(home, { project: 'demo', id: 'T-001' }, 'check', 'testes');
  t.after(() => live.close());
  const summary = await (await fetch(`${base}/api/summary`)).json();
  assert.deepEqual(summary.tasks.find((task) => task.ref === 'demo/T-001').live.phase, 'check');
  assert.equal(summary.tasks.find((task) => task.ref === 'demo/T-001').live.detail, 'testes');
  live.close();
  const after = await (await fetch(`${base}/api/summary`)).json();
  assert.equal(after.tasks.find((task) => task.ref === 'demo/T-001').live, null);
});

test('ag ui task detail shows what closed the review cycle after the rounds (decision, acceptance, merge, final status)', async (t) => {
  const base = await fixture(t);
  const detail = await (await fetch(`${base}/api/task/demo/T-002`)).json();
  assert.match(detail.acceptanceSummary, /Como validar/);
  assert.deepEqual(detail.reviews.map(({ round, verdict }) => [round, verdict]), [[1, 'correções necessárias'], [2, 'correções necessárias']]);
  assert.deepEqual(detail.closure, {
    status: 'concluída',
    decisions: ['Decidido em 01/12/2026 pelo humano: (a) A5 aceito como verificação pós-merge. Revisão 2 sem achados.'],
    acceptance: '**Aceite** do usuário em 2026-12-01.',
    merge: '**Merge** em 2026-12-01T18:02Z: app `aaa1111..bbb2222`.',
  });
  recordEvidence('api', `GET /api/task/demo/T-002 (task no formato da app/T-107) → rodadas ${detail.reviews.map(({ round, verdict }) => `${round} ${verdict}`).join(', ')}; closure:\n\n\`\`\`json\n${JSON.stringify(detail.closure, null, 2)}\n\`\`\``);
});

/**
 * Chromium for the browser journeys: Playwright's cache, else the system Chrome; null only when
 * neither is installed. A browser that exists but fails to start is an error, never a skip.
 */
async function launchBrowser() {
  const { chromium } = await import('playwright-core');
  const missing = /Executable doesn't exist|distribution '[^']+' is not found/i;
  for (const options of [{}, { channel: 'chrome' }]) {
    try {
      return await chromium.launch(options);
    } catch (error) {
      if (!missing.test(error.message)) throw error;
    }
  }
  return null;
}

test('board groups epic children, preserves standalone tasks and navigates between them', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium');
  t.after(() => browser.close());
  let home;
  const base = await fixture(t, { capture: (path) => { home = path; } });
  const dir = join(home, 'repo', 'docs', 'tasks');
  writeFileSync(join(dir, 'T-003.md'), '# T-003 — Migração\n\nStatus: pronta\nTamanho: G\n');
  writeFileSync(join(dir, 'T-004.md'), '# T-004 — Primeiro serviço\n\nStatus: pronta\nTamanho: M\nÉpico: T-003\nDepende de: T-001\n');
  const page = await browser.newPage();
  await page.route(/cdnjs\.cloudflare\.com/, (route) => route.abort());
  await page.goto(base);
  const group = page.getByRole('region', { name: 'Épico demo/T-003' });
  await group.getByText('Primeiro serviço').waitFor();
  assert.match(await group.innerText(), /espera demo\/T-001/);
  assert.equal(await page.getByText('TASKS INDEPENDENTES').count(), 1);
  await group.getByRole('link', { name: /Migração/ }).click();
  await page.getByText('Tasks do épico').waitFor();
  await page.getByRole('tabpanel').getByRole('link', { name: /Primeiro serviço/ }).click();
  await page.getByText('Parte do épico').waitFor();
});

test('a interface inicia o épico sem enviar código', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium');
  t.after(() => browser.close());
  let home;
  const base = await fixture(t, { capture: (path) => { home = path; } });
  writeFileSync(join(home, 'repo', '.ag', 'project.yaml'), 'tasks_store: external\nbase: main\nmode: local\n');
  const dir = join(home, '.agent-setup', 'tasks', 'demo'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'T-003.md'), '# T-003 — Migração\n\nStatus: pronta\nTamanho: G\nRepos: app\n');
  const page = await browser.newPage();
  await page.route(/cdnjs\.cloudflare\.com/, (route) => route.abort());
  await page.goto(base);
  await page.getByRole('link', { name: /Migração/ }).click();
  await page.getByRole('button', { name: 'Iniciar épico', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Iniciar épico' });
  await dialog.getByRole('button', { name: 'Enviar' }).click();
  await dialog.getByRole('status').getByText(/branches do épico prontas/).waitFor();
  assert.equal(execFileSync('git', ['-C', join(home, 'repo'), 'branch', '--show-current'], { encoding: 'utf8' }).trim(), 'main');
  assert.equal(execFileSync('git', ['-C', join(home, '.agent-setup', 'worktrees', 'demo', 'T-003', 'app'), 'branch', '--show-current'], { encoding: 'utf8' }).trim(), 'demo/T-003');
});

test('refresh sem mudança preserva o vídeo aberto', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium');
  t.after(() => browser.close());
  const base = await fixture(t);
  const page = await browser.newPage();
  await page.route(/cdnjs\.cloudflare\.com/, (route) => route.abort());
  await page.addInitScript(() => {
    const original = EventSource.prototype.addEventListener;
    EventSource.prototype.addEventListener = function (type, listener, options) {
      if (type === 'changed') window.refreshForTest = listener;
      return original.call(this, type, listener, options);
    };
  });
  await page.goto(base);
  await page.locator('a.trow[href="#t-demo-T-001"]').click();
  await page.getByRole('tab', { name: /Evidência/ }).click();
  await page.locator('video').waitFor();
  await page.evaluate(() => { window.savedVideo = document.querySelector('video'); window.refreshForTest(); });
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.savedVideo === document.querySelector('video')), true);
});

test('atualização real preserva vídeo em reprodução', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium');
  t.after(() => browser.close());
  let home;
  const base = await fixture(t, { capture: (value) => { home = value; } });
  const page = await browser.newPage();
  await page.route(/cdnjs\.cloudflare\.com/, (route) => route.abort());
  await page.goto(base);
  await page.locator('a.trow[href="#t-demo-T-001"]').click();
  await page.getByRole('tab', { name: /Evidência/ }).click();
  await page.locator('video').waitFor();
  await page.evaluate(() => { window.savedVideo = document.querySelector('video'); Object.defineProperty(window.savedVideo, 'paused', { configurable: true, get: () => false }); });
  const live = startLive(home, { project: 'demo', id: 'T-001' }, 'check', 'testes');
  t.after(() => live.close());
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => window.savedVideo === document.querySelector('video')), true);
  await page.evaluate(() => { delete window.savedVideo.paused; window.savedVideo.dispatchEvent(new Event('pause')); });
});

test('novo pedido pela interface cria uma task', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium');
  t.after(() => browser.close());
  const base = await fixture(t);
  const page = await browser.newPage();
  await page.route(/cdnjs\.cloudflare\.com/, (route) => route.abort());
  await page.goto(base);
  await page.getByRole('button', { name: 'Novo pedido' }).click();
  await page.getByRole('textbox', { name: 'Pedido' }).fill('Melhorar a busca');
  await page.getByRole('button', { name: 'Enviar' }).click();
  await page.getByRole('status').filter({ hasText: 'criada demo/T-003' }).waitFor();
  const summary = await (await fetch(`${base}/api/summary`)).json();
  assert.ok(summary.tasks.some((task) => task.ref === 'demo/T-003'));
});

test('aprovação de plano apresenta o texto ao usuário', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium');
  t.after(() => browser.close());
  let home;
  const base = await fixture(t, { capture: (value) => { home = value; } });
  writeFileSync(join(home, 'repo', 'docs', 'tasks', 'T-001.md'), '# T-001 — Autenticação\n\nStatus: pronta\nRisco: alto\n\n## Plano\n\n1. Verificar autenticação.\n\n## Pendências\n');
  const page = await browser.newPage();
  await page.route(/cdnjs\.cloudflare\.com/, (route) => route.abort());
  await page.goto(base);
  await page.locator('a.trow[href="#t-demo-T-001"]').click();
  await page.getByRole('button', { name: 'Aprovar plano' }).click();
  const dialog = page.getByRole('dialog', { name: 'Aprovar plano' });
  assert.match(await dialog.textContent(), /1\. Verificar autenticação\./);
});

test('arquivo do projeto abre formatado em modal', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium');
  t.after(() => browser.close());
  const base = await fixture(t);
  const page = await browser.newPage();
  await page.route(/cdnjs\.cloudflare\.com/, (route) => route.abort());
  await page.goto(base);
  await page.getByRole('button', { name: 'decisao.json', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Arquivo decisao.json' });
  await dialog.locator('pre').waitFor();
  assert.equal(await dialog.locator('pre').textContent(), '{\n  "ok": true\n}');
});

test('resumo para aceite liga à evidência citada mesmo sem biblioteca Markdown', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium');
  t.after(() => browser.close());
  const base = await fixture(t);
  const page = await browser.newPage();
  await page.route(/cdnjs\.cloudflare\.com/, (route) => route.abort());
  await page.goto(`${base}/#t-demo-T-001`);
  await page.getByRole('tab', { name: /Evidência/ }).click();
  await page.getByLabel('Resumo para aceite').getByRole('button', { name: 'evidence/ui/jornada.webm' }).click();
  assert.equal(await page.getByRole('dialog', { name: 'Arquivo evidence/ui/jornada.webm' }).locator('video').count(), 1);
});

test('pesquisa da task abre HTML isolado em modal', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium');
  t.after(() => browser.close());
  const base = await fixture(t);
  const page = await browser.newPage();
  await page.route(/cdnjs\.cloudflare\.com/, (route) => route.abort());
  await page.goto(base);
  await page.locator('a.trow[href="#t-demo-T-001"]').click();
  await page.getByRole('tab', { name: /Pesquisa/ }).click();
  await page.getByRole('button', { name: 'diagrama.html', exact: true }).click();
  const frame = page.frameLocator('iframe[title="diagrama.html"]');
  await frame.getByText('Diagrama').waitFor();
  assert.equal(await page.locator('iframe[title="diagrama.html"]').getAttribute('sandbox'), '');
});

test('relatório não consegue ler pesquisa da mesma task pelo seu token', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium');
  t.after(() => browser.close());
  const base = await fixture(t);
  const detail = await (await fetch(`${base}/api/task/demo/T-001`)).json();
  const report = detail.evidence.find((file) => file.path.endsWith('report/index.html'));
  const evidenceToken = report.url.split('/')[2];
  const page = await browser.newPage();
  await page.goto(`${base.replace('127.0.0.1', 'localhost')}${report.url}`);
  const status = await page.evaluate(async (token) => (await fetch(`/research-files/${token}/demo/T-001/diagrama.html`)).status, evidenceToken);
  assert.equal(status, 404);
});

test('ag ui drawer: none before opening, exactly one with its overlay when open, gone on ×, Esc or overlay click', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium (cache do Playwright ou Chrome do sistema): jornada do drawer não rodou');
  t.after(() => browser.close());
  const base = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5000);
  // Hermetic: the markdown libraries come from a CDN; the page has a plain-text fallback.
  await page.route(/cdnjs\.cloudflare\.com/, (route) => route.abort());
  await page.goto(base);
  const dialogs = page.locator('[role="dialog"]:visible');
  const overlay = page.locator('#scrim');
  const open = async (ref) => {
    await page.locator(`a.trow[href="#t-${ref.replace('/', '-')}"]`).click();
    await page.locator('#drawer .ref', { hasText: ref }).waitFor();
    assert.equal(await dialogs.count(), 1, `exactly one drawer for ${ref}`);
    assert.equal(await overlay.isVisible(), true, 'overlay behind the drawer');
    const shot = evidencePath('ui', `drawer-aberto-${ref.replace('/', '-')}.png`);
    if (shot) await page.screenshot({ path: shot });
  };
  const assertClosed = async (how) => {
    assert.equal(await dialogs.count(), 0, `no drawer after ${how}`);
    assert.equal(await overlay.isVisible(), false, `no overlay after ${how}`);
  };

  await page.locator('a.trow').first().waitFor();
  await assertClosed('loading the board');
  await page.getByRole('button', { name: 'Todas' }).click();
  await open('demo/T-001');
  await page.getByRole('button', { name: 'Fechar' }).click();
  await assertClosed('×');
  await open('demo/T-001');
  await page.keyboard.press('Escape');
  await assertClosed('Esc');
  await open('demo/T-002');
  await overlay.click({ position: { x: 20, y: 20 } });
  await assertClosed('a click on the overlay');
  await open('demo/T-001');
  await page.getByRole('button', { name: 'Fechar' }).click();
  await assertClosed('× on a reopened drawer');
  const shot = evidencePath('ui', 'drawer-fechado.png');
  if (shot) await page.screenshot({ path: shot });
  recordEvidence('ui', 'Drawer (Chromium headless): nenhum drawer ao carregar; um drawer com overlay ao abrir T-001 e T-002; fechado por ×, Esc e clique no overlay, sem drawer nem overlay depois. Capturas `drawer-*.png`.');
});

test('ag ui Evidência tab: the Revisões panel shows the rounds, then what closed the cycle; a task without it shows only the rounds', async (t) => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('sem Chromium (cache do Playwright ou Chrome do sistema): painel de revisões não rodou');
  t.after(() => browser.close());
  const base = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5000);
  await page.route(/cdnjs\.cloudflare\.com/, (route) => route.abort());
  const panel = page.getByLabel('Revisões');

  await page.goto(`${base}/#t-demo-T-002`);
  await page.getByRole('tab', { name: /Evidência/ }).click();
  const summary = page.getByLabel('Resumo para aceite');
  assert.match(await summary.innerText(), /Resultado: a entrega está pronta.*Como validar: abra a tela/s);
  const text = (await panel.innerText()).replace(/\s+/g, ' ');
  assert.match(text, /Rodada 1 .*correções necessárias.*Rodada 2 .*correções necessárias.*Decisão Decidido em 01\/12\/2026 pelo humano: \(a\) A5 aceito como verificação pós-merge.*Aceite Aceite do usuário em 2026-12-01\..*Entrega Merge em 2026-12-01T18:02Z.*Status final concluída/i);
  const closedShot = evidencePath('ui', 'revisoes-com-encerramento.png');
  if (closedShot) await page.screenshot({ path: closedShot });

  await page.goto(`${base}/#t-demo-T-001`);
  await page.getByRole('tab', { name: /Evidência/ }).click();
  const plain = (await panel.innerText()).replace(/\s+/g, ' ');
  assert.match(plain, /Rodada 1 .*aprovada/);
  assert.doesNotMatch(plain, /Decisão|Aceite|Entrega|Status final/);
  const plainShot = evidencePath('ui', 'revisoes-so-rodadas.png');
  if (plainShot) await page.screenshot({ path: plainShot });
  recordEvidence('ui', 'Painel Revisões (aba Evidência): task no formato da app/T-107 mostra Rodada 1 e 2, a decisão humana, o aceite, o merge e o status final; task só com rodadas mostra só as rodadas. Capturas `revisoes-*.png`.');
});

test('ag ui rereads the portfolio: a project added while it runs shows up, a broken edit keeps the last good one', async (t) => {
  let current = null;
  let broken = false;
  const base = await fixture(t, {
    portfolio: (projects, home) => {
      if (broken) throw new Error('projects.yaml inválido');
      if (!current) {
        current = structuredClone(projects);
        // A second project, not in the portfolio yet.
        const repo = join(home, 'novo');
        mkdirSync(join(repo, '.ag'), { recursive: true });
        mkdirSync(join(repo, 'docs', 'tasks'), { recursive: true });
        writeFileSync(join(repo, '.ag', 'project.yaml'), 'tasks: docs/tasks\n');
        writeFileSync(join(repo, 'docs', 'tasks', 'T-001.md'), '# T-001 — Novo projeto\n\nStatus: implementando\n');
        execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
      }
      return current;
    },
  });
  const refs = async () => (await (await fetch(`${base}/api/summary`)).json()).tasks.map(({ ref }) => ref);
  assert.deepEqual(await refs(), ['demo/T-001', 'demo/T-002']);
  current.projects.novo = { home: '~/novo', repos: { app: '~/novo' } };
  assert.deepEqual(await refs(), ['demo/T-001', 'demo/T-002', 'novo/T-001']);
  assert.equal((await fetch(`${base}/api/task/novo/T-001`)).status, 200);
  broken = true;
  assert.deepEqual(await refs(), ['demo/T-001', 'demo/T-002', 'novo/T-001']);
});

const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

test('ag ui stops at once on SIGTERM, even with a live page connected', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-ui-stop-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'setup');
  mkdirSync(join(root, 'ui'), { recursive: true });
  copyFileSync(join(ROOT, 'ui', 'index.html'), join(root, 'ui', 'index.html'));
  copyFileSync(join(ROOT, 'agents.yaml'), join(root, 'agents.yaml'));
  writeFileSync(join(root, 'projects.yaml'), 'projects: {}\n');
  initSpace({ root, home });
  const port = await freePort();
  const opened = [];
  let ready;
  const listening = new Promise((resolve) => (ready = resolve));
  const running = main(['ui', '--port', String(port)], { home, root, herdr: { available: () => false }, opener: (url) => opened.push(url), log: (line) => line.startsWith('ag ui em') && ready() });
  await listening;
  assert.deepEqual(opened, [`http://127.0.0.1:${port}`]);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const live = await fetch(`http://127.0.0.1:${port}/events`, { signal: controller.signal });
  await live.body.getReader().read();

  process.emit('SIGTERM', 'SIGTERM');
  const stopped = await Promise.race([running, new Promise((resolve) => setTimeout(() => resolve('ainda rodando'), 2000).unref())]);
  assert.equal(stopped, 0, 'ag ui exits on SIGTERM');
  assert.equal(process.listenerCount('SIGTERM') + process.listenerCount('SIGINT'), 0, 'no signal handler left behind');
});
