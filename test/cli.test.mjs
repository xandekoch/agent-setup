import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../lib/cli.mjs';

const run = async (argv) => {
  const lines = [];
  const code = await main(argv, { home: '/nonexistent-home', log: (line) => lines.push(line) });
  return { code, output: lines.join('\n') };
};

test('help is shown, never a real install, when asked inside a command', async () => {
  const { code, output } = await run(['setup', '--help']);
  assert.equal(code, 0);
  assert.match(output, /^ag — /);
});

test('an unknown flag is refused before the command runs', async () => {
  const { code, output } = await run(['setup', '--dryrun']);
  assert.equal(code, 1);
  assert.match(output, /argumento desconhecido para setup: --dryrun/);
});
