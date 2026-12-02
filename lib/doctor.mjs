import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expandHome } from './config.mjs';
import { desiredState, inspect, isDir } from './links.mjs';
import { isPinned, noMistakesVersion } from './no-mistakes.mjs';
import { hasBin, succeeds } from './shell.mjs';
import { spawnSync } from 'node:child_process';

const BREW_TOOLS = ['gh', 'herdr', 'gitleaks', 'osv-scanner', 'semgrep'];
const brewFix = (root) => `brew bundle --file ${root}/Brewfile`;

/**
 * Checks the machine against the setup: tools, each harness's instructions and skills,
 * duplicates, and every project's repos and access. Each failing item carries the one-line
 * command that fixes it.
 */
export function runDoctor({ root, home, agents, projects, isInstalled = hasBin, check = succeeds, nmVersion = () => noMistakesVersion(root, home) }) {
  const sections = [];

  const space = join(home, '.agent-setup');
  const identity = spawnSync('git', ['-C', space, 'var', 'GIT_AUTHOR_IDENT'], { stdio: 'ignore' }).status === 0;
  sections.push({ title: 'Espaço', items: [identity ? ok('identidade Git configurada') : fail('identidade Git ausente no espaço', `git -C ${space} config user.name "Seu nome" && git -C ${space} config user.email "seu@email"`)] });

  const tools = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  tools.push(nodeMajor >= 20 ? ok(`node ${process.versions.node}`) : fail('node >= 20', 'brew install node'));
  for (const tool of BREW_TOOLS)
    tools.push(isInstalled(tool) ? ok(tool) : fail(tool, brewFix(root)));
  if (!isInstalled('git')) tools.push(fail('git', 'xcode-select --install'));
  if (!isInstalled('go')) tools.push(fail('go (compila o no-mistakes)', 'brew install go'));
  const version = nmVersion();
  const pinned = agents.tools.no_mistakes?.commit;
  tools.push(
    isPinned(version, pinned)
      ? ok(`no-mistakes ${pinned.slice(0, 7)}`)
      : fail(version ? `no-mistakes fora do commit fixado (${version})` : 'no-mistakes', 'ag setup'),
  );
  sections.push({ title: 'Ferramentas', items: tools });

  const entries = desiredState({ root, home, agents, projects, isInstalled });
  const harnessItems = [];
  for (const [name, harness] of Object.entries(agents.harnesses)) {
    if (!isInstalled(harness.bin)) {
      harnessItems.push(skip(`${name}: não instalado`));
      continue;
    }
    // Harnesses can share a skill folder (Codex and Pi read ~/.agents/skills): match by path.
    const instructions = entries.find((entry) => entry.path === expandHome(harness.instructions.path, home));
    const skillDir = expandHome(harness.skills, home);
    const skills = entries.filter((entry) => entry.skill && entry.kind !== 'retire' && dirname(entry.path) === skillDir);
    const projectSkills = entries.filter((entry) => entry.project && entry.harness === name);
    const skillsOk = skills.filter((entry) => inspect(entry) === 'ok').length;
    const projectOk = projectSkills.filter((entry) => inspect(entry) === 'ok').length;
    const good = inspect(instructions) === 'ok' && skillsOk === skills.length && projectOk === projectSkills.length;
    const label = `${name}: instruções ${inspect(instructions) === 'ok' ? 'ok' : 'faltando'}, skills ${skillsOk}/${skills.length}${projectSkills.length ? `, skills de projeto ${projectOk}/${projectSkills.length}` : ''}`;
    harnessItems.push(good ? ok(label) : fail(label, 'ag setup'));
  }
  const agOnPath = entries.find((entry) => entry.path.endsWith('/.local/bin/ag'));
  if (inspect(agOnPath) !== 'ok') harnessItems.push(fail('ag no PATH', 'ag setup'));
  else if (!isInstalled('ag'))
    harnessItems.push(fail(`ag fora do PATH (${dirname(agOnPath.path)})`, `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc`));
  else harnessItems.push(ok('ag no PATH'));
  const leftovers = entries.filter((entry) => entry.kind === 'retire' && inspect(entry) === 'pending');
  harnessItems.push(
    leftovers.length
      ? fail(`skills duplicadas ou aposentadas: ${leftovers.map((entry) => entry.path).join(', ')}`, 'ag setup')
      : ok('sem skills duplicadas'),
  );
  sections.push({ title: 'Harnesses e skills', items: harnessItems });
  sections.push({ title: 'Papéis', items: reviewerIndependence(agents.roles) });

  const projectItems = [];
  for (const [key, project] of Object.entries(projects.projects)) {
    const projectHome = expandHome(project.home, home);
    const hasHome = isDir(projectHome);
    const missingRepos = Object.entries(project.repos)
      .filter(([, path]) => !existsSync(join(expandHome(path, home), '.git')))
      .map(([name]) => name);
    projectItems.push(
      !hasHome || missingRepos.length
        ? fail(`${key}: casa ou repos git não encontrados (${missingRepos.join(', ') || project.home})`, `ajuste ${join(home, '.agent-setup', 'projects.yaml')}`)
        : ok(`${key}: casa e ${Object.keys(project.repos).length} repo(s)`),
    );
    // Repos that cannot hold the adapter (work, open source) point to one outside git.
    const homeName = Object.entries(project.repos).find(([, path]) => expandHome(path, home) === projectHome)?.[0];
    const external = project.adapters?.[homeName] ?? project.adapter;
    const adapter = external ? expandHome(external, home) : join(projectHome, '.ag', 'project.yaml');
    if (hasHome && !existsSync(join(projectHome, '.ag', 'project.yaml')) && !existsSync(adapter))
      projectItems.push(warn(`${key}: adaptador ausente (${adapter})`, `copie ${root}/templates/project.yaml para ${adapter} e ajuste`));
    for (const service of project.access ?? []) {
      const spec = projects.services[service];
      projectItems.push(check(spec.check) ? ok(`${key}: ${service}`) : fail(`${key}: ${service} sem acesso`, spec.login));
    }
    for (const service of project.optional_access ?? []) {
      const spec = projects.services[service];
      projectItems.push(check(spec.check) ? ok(`${key}: ${service}`) : warn(`${key}: ${service} sem acesso (opcional)`, spec.login));
    }
  }
  sections.push({ title: 'Projetos e acessos', items: projectItems });

  const failures = sections.flatMap((section) => section.items).filter((item) => item.status === 'fail').length;
  return { sections, failures };
}

/**
 * Same-harness reviewers are allowed (at work there may be only Claude), but a reviewer with the
 * implementer's or the other reviewer's harness *and* model mostly repeats its blind spots.
 */
export function reviewerIndependence(roles) {
  const id = (role) => `${role.harness} ${role.model && role.model !== 'default' ? role.model : '(modelo padrão)'}`;
  const items = [];
  for (const [name, others] of [['reviewer', ['implementer']], ['reviewer_2', ['implementer', 'reviewer']]]) {
    const role = roles[name];
    if (!role) continue;
    const twin = others.find((other) => roles[other] && id(roles[other]) === id(role));
    if (twin) items.push(warn(`${name} usa o mesmo harness e modelo que ${twin} (${id(role)}): revisão pouco independente`, `troque o modelo de ${name} em agents.yaml ou dê a ele um focus próprio; meça com ag eval`));
    else items.push(ok(`${name}: ${id(role)}${role.focus ? ` · foco: ${role.focus}` : ''}`));
  }
  return items;
}

const ok = (label) => ({ status: 'ok', label });
const fail = (label, fix) => ({ status: 'fail', label, fix });
const warn = (label, fix) => ({ status: 'warn', label, fix });
const skip = (label) => ({ status: 'skip', label });

const MARK = { ok: '✓', fail: '✗', warn: '!', skip: '–' };

export function formatDoctor({ sections, failures }) {
  const lines = [];
  for (const section of sections) {
    lines.push(section.title);
    for (const item of section.items)
      lines.push(`  ${MARK[item.status]} ${item.label}${item.fix ? `  →  ${item.fix}` : ''}`);
  }
  lines.push(failures ? `${failures} problema(s) para resolver.` : 'Tudo certo.');
  return lines.join('\n');
}
