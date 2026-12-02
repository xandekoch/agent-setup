import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withLock } from './lock.mjs';
import { getSection } from './task.mjs';

const run = (args) => execFileSync('herdr', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * The few Herdr operations the cycle uses: a workspace per task worktree, a named agent per
 * role, prompts, and the list the board and limits read. `exec` is injectable for tests.
 */
export function createHerdr({ exec = run, env = process.env, home = homedir(), watch = true } = {}) {
  // The project spaces ag created: Herdr reports no worktree for them, so ag remembers each one,
  // one file per repo, by its id and the random terminal ids of the tabs ag opened there (stable
  // across renames, never reused). Each file changes only under its repo's lock.
  const spacesDir = join(home, '.agent-setup', 'state', 'herdr-spaces');
  const keyOf = (repo) => createHash('sha1').update(repo).digest('hex').slice(0, 16);
  const spaceFile = (key) => join(spacesDir, `${key}.json`);
  const readSpace = (key) => (existsSync(spaceFile(key)) ? JSON.parse(readFileSync(spaceFile(key), 'utf8')) : null);
  const writeSpace = (key, space) => {
    mkdirSync(spacesDir, { recursive: true });
    const temp = `${spaceFile(key)}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(space, null, 2)}\n`);
    renameSync(temp, spaceFile(key));
  };
  const locked = (key, fn) => withLock(`herdr-space-${key}`, fn, { home, timeoutMs: 60 * 1000 });
  /** A tab ag opened in a project space it created: its terminal also identifies that space. */
  const noteTerminal = (workspace, terminal) => {
    if (!terminal || !existsSync(spacesDir)) return;
    for (const name of readdirSync(spacesDir).filter((file) => file.endsWith('.json'))) {
      const key = basename(name, '.json');
      if (readSpace(key)?.workspace !== workspace) continue;
      locked(key, () => {
        const space = readSpace(key);
        if (space?.workspace === workspace && !space.terminals.includes(terminal)) writeSpace(key, { ...space, terminals: [...space.terminals, terminal] });
      });
    }
  };
  const result = (args) => {
    const data = JSON.parse(exec(args));
    if (data.error) throw Object.assign(new Error(`herdr ${args.slice(0, 2).join(' ')}: ${data.error.code}: ${data.error.message}`), { code: data.error.code });
    return data.result;
  };
  return {
    available: () => Boolean(env.HERDR_ENV),
    currentWorkspace: () => env.HERDR_WORKSPACE_ID ?? null,
    currentPane: () => env.HERDR_PANE_ID ?? null,
    socketPath: () => env.HERDR_SOCKET_PATH ?? null,
    agents: () => result(['agent', 'list']).agents ?? [],
    panes: () => (result(['workspace', 'list']).workspaces ?? []).flatMap((entry) => result(['pane', 'list', '--workspace', entry.workspace_id]).panes ?? []),
    /** Creates the worktree and its workspace; returns the root pane to start an agent in. */
    createWorktree({ repo, branch, base, path, label }) {
      const created = result(['worktree', 'create', '--cwd', repo, '--branch', branch, '--base', base, '--path', path, '--label', label, '--no-focus']);
      return { workspace: created.workspace.workspace_id, pane: created.root_pane.pane_id };
    },
    /** A new tab (for planners and the acceptance server); returns its root pane. */
    createTab({ workspace, cwd, label }) {
      const created = result(['tab', 'create', ...(workspace ? ['--workspace', workspace] : []), '--cwd', cwd, '--label', label, '--no-focus']);
      if (workspace) noteTerminal(workspace, created.root_pane.terminal_id);
      return { pane: created.root_pane.pane_id };
    },
    /** Closes every tab with this label in the workspace (ending what runs in it); returns how many. */
    closeTabs({ workspace, label }) {
      const tabs = (result(['tab', 'list', ...(workspace ? ['--workspace', workspace] : [])]).tabs ?? []).filter((tab) => tab.label === label);
      for (const tab of tabs) result(['tab', 'close', tab.tab_id]);
      return tabs.length;
    },
    /** A freshly created pane takes a moment to reach its shell prompt: retry while it is busy. */
    startAgent({ name, kind, pane, attempts = 15, args = [] }) {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return result(['agent', 'start', name, '--kind', kind, '--pane', pane, ...(args.length ? ['--', ...args] : [])]);
        } catch (error) {
          if (attempt >= attempts || !/agent_pane_busy|not an available shell/.test(`${error.stdout ?? ''}${error.message}`)) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
        }
      }
    },
    prompt(name, text) {
      exec(['agent', 'prompt', name, text]);
    },
    /** Record only tabs created by ag, with stable Herdr IDs. */
    trackAgent(name, pane, taskFile, { completionFile } = {}) {
      const agent = (result(['agent', 'list']).agents ?? []).find((item) => item.name === name && item.pane_id === pane);
      if (!agent?.tab_id || !agent.workspace_id) return;
      const dir = join(home, '.agent-setup', 'state', 'owned-tabs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${name}.json`), JSON.stringify({ name, pane, tab: agent.tab_id, workspace: agent.workspace_id, taskFile, completionFile }));
      if (watch && env.HERDR_ENV) {
        const worker = spawn(process.execPath, [fileURLToPath(new URL('./tab-watch.mjs', import.meta.url)), home, name], { detached: true, stdio: 'ignore', env });
        worker.unref();
      }
    },
    /** Never close a user tab or an agent still working, blocked, or without a handoff. */
    closeFinishedAgents() {
      if (!env.HERDR_ENV) return;
      const dir = join(home, '.agent-setup', 'state', 'owned-tabs');
      if (!existsSync(dir)) return;
      const agents = result(['agent', 'list']).agents ?? [];
      for (const file of readdirSync(dir).filter((entry) => entry.endsWith('.json'))) {
        const record = JSON.parse(readFileSync(join(dir, file), 'utf8'));
        const agent = agents.find((item) => item.name === record.name && item.pane_id === record.pane && item.tab_id === record.tab && item.workspace_id === record.workspace);
        if (!agent || !['idle', 'done'].includes(agent.agent_status) || record.tab === env.HERDR_TAB_ID || !existsSync(record.taskFile)) continue;
        const task = readFileSync(record.taskFile, 'utf8');
        const handoff = getSection(task, 'Retomada') ?? '';
        if (record.completionFile && /^research-/.test(record.name)) {
          const space = join(home, '.agent-setup');
          const path = relative(join(space, 'research'), record.completionFile);
          if (!path || path.startsWith('..') || isAbsolute(path) || !existsSync(record.completionFile)) continue;
          try {
            execFileSync('git', ['-C', space, 'diff', '--quiet', 'HEAD', '--', record.completionFile], { stdio: 'ignore' });
            execFileSync('git', ['-C', space, 'cat-file', '-e', `HEAD:${relative(space, record.completionFile)}`], { stdio: 'ignore' });
          } catch { continue; }
        } else {
          const done = /-plan$/.test(record.name) ? /^Status:\s*(pronta|bloqueada)\b/im : /-impl$/.test(record.name) ? /^Status:\s*(revisada|aceite|concluída|bloqueada)\b/im : null;
          if (!done?.test(task) || !/\d{4}-\d{2}-\d{2}/.test(handoff) || !/^\s*-\s*(Feito|Próximo passo):\s*\S/im.test(handoff)) continue;
        }
        const panes = (result(['pane', 'list', '--workspace', record.workspace]).panes ?? []).filter((pane) => pane.tab_id === record.tab);
        if (panes.length !== 1 || panes[0].pane_id !== record.pane) continue;
        result(['tab', 'close', record.tab]);
        rmSync(join(dir, file), { force: true });
      }
    },
    /** Types a command into a pane's shell and presses Enter. */
    runInPane(pane, command) {
      exec(['pane', 'run', pane, command]);
    },
    /**
     * The project's own space: the workspace on its home checkout (not a task's linked worktree),
     * created unfocused (labeled like Herdr labels a checkout) when it is not open, so planners
     * and acceptance apps never land beside whoever ran the command. A space ag created is found
     * again while any tab ag opened there (its root, a planner, an acceptance app) is still in it;
     * failing that, a space with a pane on the checkout is adopted before creating one.
     * `create: false` only looks.
     */
    projectWorkspace(repo, { create = true } = {}) {
      const key = keyOf(repo);
      return locked(key, () => {
        const workspaces = result(['workspace', 'list']).workspaces ?? [];
        const onCheckout = workspaces.find(({ worktree }) => worktree?.checkout_path === repo && !worktree.is_linked_worktree);
        if (onCheckout) return onCheckout.workspace_id;
        const panesOf = (workspace) => result(['pane', 'list', '--workspace', workspace]).panes ?? [];
        const ours = readSpace(key);
        if (ours && workspaces.some((entry) => entry.workspace_id === ours.workspace && !entry.worktree) && panesOf(ours.workspace).some((pane) => ours.terminals.includes(pane.terminal_id))) return ours.workspace;
        // Record lost (or none of ag's tabs left): a space with a pane on the checkout is adopted.
        for (const entry of workspaces.filter((candidate) => !candidate.worktree)) {
          const onRepo = panesOf(entry.workspace_id).filter((pane) => pane.cwd === repo);
          if (!onRepo.length) continue;
          writeSpace(key, { repo, workspace: entry.workspace_id, terminals: onRepo.map((pane) => pane.terminal_id) });
          return entry.workspace_id;
        }
        if (!create) return null;
        const created = result(['workspace', 'create', '--cwd', repo, '--label', basename(repo), '--no-focus']);
        writeSpace(key, { repo, workspace: created.workspace.workspace_id, terminals: [created.root_pane.terminal_id] });
        return created.workspace.workspace_id;
      });
    },
    worktreeWorkspace(repo, path) {
      return result(['worktree', 'list', '--cwd', repo]).worktrees?.find((entry) => entry.path === path)?.open_workspace_id ?? null;
    },
    removeWorktree(workspace) {
      result(['worktree', 'remove', '--workspace', workspace]);
    },
  };
}
