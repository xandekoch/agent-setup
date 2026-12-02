import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../lib/config.mjs';

test('concurrent processes cannot enter the same critical section', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-lock-race-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'counter');
  writeFileSync(file, '0');
  const source = `import { withLock } from ${JSON.stringify(pathToFileURL(join(ROOT, 'lib/lock.mjs')).href)}; import {readFileSync,writeFileSync} from 'node:fs'; const [home,file]=process.argv.slice(1); withLock('test',()=>{const n=Number(readFileSync(file,'utf8')); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30); writeFileSync(file,String(n+1));},{home});`;
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, home, file], { stdio: 'ignore' });
    child.once('error', reject); child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`child exited ${code}`)));
  });
  await Promise.all(Array.from({ length: 5 }, run));
  assert.equal(readFileSync(file, 'utf8'), '5');
});
