import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ROOT } from '../config.mjs';

/** The two loops: the nightly security sweep and the weekly cleanup report (never --apply). */
const JOBS = [
  { label: 'dev.agent-setup.security', args: ['security'], calendar: { Hour: 3, Minute: 0 } },
  { label: 'dev.agent-setup.clean', args: ['clean', '--report'], calendar: { Weekday: 1, Hour: 9, Minute: 0 } },
];

function plist({ label, args, calendar }, { home, root }) {
  const value = (v) => (typeof v === 'number' ? `<integer>${v}</integer>` : `<string>${v}</string>`);
  const dict = (object) => `<dict>${Object.entries(object).map(([k, v]) => `<key>${k}</key>${value(v)}`).join('')}</dict>`;
  const program = [process.execPath, join(root, 'bin', 'ag'), ...args].map((arg) => `<string>${arg}</string>`).join('');
  const path = [dirname(process.execPath), join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');
  const log = join(home, '.agent-setup', 'logs', `${args[0]}.log`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${program}</array>
<key>StartCalendarInterval</key>${dict(calendar)}
<key>EnvironmentVariables</key>${dict({ PATH: path, HOME: home })}
<key>StandardOutPath</key><string>${log}</string>
<key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`;
}

/**
 * `ag schedule [--install | --remove]`: shows the two macOS launchd jobs (nightly `ag security`,
 * weekly `ag clean --report`) and installs or removes them only when asked: a job that keeps
 * running on your machine is your call.
 */
export async function schedule({ flags, home = homedir(), root = ROOT, log, launchctl = (args) => spawnSync('launchctl', args, { encoding: 'utf8' }) }) {
  const agents = join(home, 'Library', 'LaunchAgents');
  const domain = `gui/${process.getuid()}`;
  for (const job of JOBS) {
    const path = join(agents, `${job.label}.plist`);
    if (flags.has('--remove')) {
      if (existsSync(path)) {
        launchctl(['bootout', domain, path]);
        rmSync(path);
        log(`removido ${job.label}`);
      }
      continue;
    }
    if (flags.has('--install')) {
      mkdirSync(agents, { recursive: true });
      mkdirSync(join(home, '.agent-setup', 'logs'), { recursive: true });
      if (existsSync(path)) launchctl(['bootout', domain, path]);
      writeFileSync(path, plist(job, { home, root }));
      const result = launchctl(['bootstrap', domain, path]);
      log(result.status === 0 ? `instalado ${job.label} (ag ${job.args.join(' ')})` : `! ${job.label}: ${result.stderr.trim()}`);
      continue;
    }
    log(`${job.label}: ag ${job.args.join(' ')} — ${job.calendar.Weekday ? 'segunda' : 'todo dia'} às ${job.calendar.Hour}h${existsSync(path) ? ' (instalado)' : ''}`);
  }
  if (!flags.has('--install') && !flags.has('--remove')) log('instale com ag schedule --install (remova com --remove); logs em ~/.agent-setup/logs');
  return 0;
}
