import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertCaptain, captainClaim } from '../lib/commands/captain.mjs';

test('one captain owns the portfolio; only a vanished pane permits recovery', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ag-captain-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let panes = [{ pane_id: 'w1:p1' }, { pane_id: 'w1:p2' }];
  const make = (pane, socket = 'socket-a') => ({ available: () => true, socketPath: () => socket, currentPane: () => pane, agents: () => [{ pane_id: pane, agent: 'claude', agent_session: { value: `session-${pane}` } }], panes: () => panes });
  const call = (mode, herdr) => captainClaim({ args: [mode], home, herdr, log() {} });
  assert.equal(call('claim', make('w1:p1')), 0);
  assert.throws(() => assertCaptain(home, {}), /outra sessão não pode coordenar/);
  assert.equal(call('claim', make('w1:p1')), 0);
  assert.throws(() => call('claim', make('w1:p2')), /já registrado/);
  assert.throws(() => call('release', make('w1:p2')), /somente/);
  assert.throws(() => call('claim', make('w1:p2', 'socket-b')), /incerto/);
  panes = [{ pane_id: 'w1:p2' }];
  assert.equal(call('claim', make('w1:p2')), 0);
  assert.equal(call('release', make('w1:p2')), 0);
});
