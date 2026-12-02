import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskLock, assertTaskWriter } from '../lib/commands/task-lock.mjs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../lib/config.mjs';

test('a task has one writer and recovery requires a missing owner pane', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-task-lease-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(join(repo, '.ag'), { recursive: true }); mkdirSync(join(repo, 'docs/tasks'), { recursive: true });
  writeFileSync(join(repo, '.ag/project.yaml'), 'tasks: docs/tasks\n');
  writeFileSync(join(repo, 'docs/tasks/T-001.md'), '# T-001\n\nStatus: pronta\n');
  const projects = { projects: { demo: { home: repo, repos: { app: repo } } } };
  let panes = [{ pane_id: 'w1:p1' }, { pane_id: 'w1:p2' }];
  const herdr = (pane, socket = 's1') => ({ available: () => true, socketPath: () => socket, currentPane: () => pane, agents: () => [{ pane_id: pane, agent: 'claude', agent_session: { value: `session-${pane}` } }], panes: () => panes });
  const call = (pane, mode, socket) => taskLock({ args: ['demo/T-001', mode], home, cwd: home, projects, herdr: herdr(pane, socket), log() {} });
  assert.equal(call('w1:p1', 'claim'), 0);
  assert.throws(() => call('w1:p2', 'claim'), /já possui escritor/);
  assert.throws(() => assertTaskWriter(home, 'demo/T-001', {}), /reservada/);
  assert.throws(() => call('w1:p2', 'claim', 's2'), /incerto/);
  panes = [{ pane_id: 'w1:p2' }];
  assert.equal(call('w1:p2', 'claim'), 0);
  assert.equal(call('w1:p2', 'release'), 0);
  assert.doesNotThrow(() => assertTaskWriter(home, 'demo/T-001', {}));
});

test('two processes racing to claim a task leave exactly one owner', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-lease-race-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(join(repo, '.ag'), { recursive: true }); mkdirSync(join(repo, 'docs/tasks'), { recursive: true });
  writeFileSync(join(repo, '.ag/project.yaml'), 'tasks: docs/tasks\n');
  writeFileSync(join(repo, 'docs/tasks/T-001.md'), '# T-001\n\nStatus: pronta\n');
  const module = pathToFileURL(join(ROOT, 'lib/commands/task-lock.mjs')).href;
  const source = `import {taskLock} from ${JSON.stringify(module)}; const [home,repo,pane]=process.argv.slice(1); const herdr={available:()=>true,socketPath:()=> 'socket',currentPane:()=>pane,agents:()=>[{pane_id:pane,agent:'claude',agent_session:{value:pane}}],panes:()=>[{pane_id:'p1'},{pane_id:'p2'}]}; try { taskLock({args:['demo/T-001','claim'],home,cwd:home,projects:{projects:{demo:{home:repo,repos:{app:repo}}}},herdr,log(){}}); } catch { process.exitCode=1; }`;
  const run = (pane) => new Promise((resolve, reject) => { const child = spawn(process.execPath, ['--input-type=module', '-e', source, home, repo, pane], { stdio: 'ignore' }); child.once('error', reject); child.once('exit', resolve); });
  assert.deepEqual((await Promise.all([run('p1'), run('p2')])).sort(), [0, 1]);
});
