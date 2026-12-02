import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { parseDocument, stringify } from 'yaml';
import { initSpace } from './space.mjs';
import { loadAgents } from './config.mjs';
import { hasBin } from './shell.mjs';

/** A deliberately small onboarding: never changes a project repository or replaces personal files. */
export async function onboard({ root, home, cwd, log = console.log, ask } = {}) {
  const terminal = ask ? null : createInterface({ input: stdin, output: stdout });
  if (!ask && !stdin.isTTY) { terminal.close(); throw new Error('ag onboard precisa de um terminal interativo'); }
  const question = ask ?? ((prompt) => terminal.question(prompt));
  try {
    const input = (await question(`Caminho do repositório [${cwd}]: `)).trim() || cwd;
    const path = resolve(input.replace(/^~(?=\/|$)/, home));
    let repo, base;
    try {
      repo = execFileSync('git', ['-C', path, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      base = execFileSync('git', ['-C', repo, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
    } catch { throw new Error('caminho não é um repositório Git acessível'); }
    if (!base) throw new Error('o repositório está em detached HEAD; escolha uma branch antes de continuar');
    const suggested = basename(repo).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^[^a-z]+|-+$/g, '') || 'projeto';
    const key = (await question(`Identificador do projeto [${suggested}]: `)).trim() || suggested;
    if (!/^[a-z][a-z0-9-]*$/.test(key)) throw new Error('identificador deve usar letras minúsculas, números e hífens');
    const ownAdapter = existsSync(join(repo, '.ag', 'project.yaml'));
    const testCommand = ownAdapter ? '' : (await question('Comando de testes do projeto (vazio para configurar depois): ')).trim();
    const mode = ownAdapter ? 'local' : (await question('Entrega: local ou pr [local]: ')).trim() || 'local';
    if (!['local', 'pr'].includes(mode)) throw new Error('entrega deve ser local ou pr');
    const space = join(home, '.agent-setup');
    const projectsFile = join(space, 'projects.yaml');
    const agentsFile = join(space, 'agents.yaml');
    const agents = loadAgents(root, home);
    const available = Object.entries(agents.harnesses).filter(([, harness]) => Array.isArray(harness.review) && hasBin(harness.bin)).map(([name]) => name);
    let selected = '';
    if (!existsSync(agentsFile)) {
      selected = (await question(`Harness para os agentes${available.length ? ` (${available.join(', ')})` : ''}; vazio mantém os padrões: `)).trim();
      if (selected && !available.includes(selected)) throw new Error('harness indisponível ou sem suporte a revisão; instale-o primeiro ou mantenha os padrões');
    }
    const adapterFile = join(space, 'adapters', `${key}.yaml`);
    if (!ownAdapter && existsSync(adapterFile)) throw new Error(`adaptador já existe: ${adapterFile}; nenhum arquivo alterado`);
    const source = existsSync(projectsFile) ? readFileSync(projectsFile, 'utf8') : (existsSync(join(root, 'projects.yaml')) ? readFileSync(join(root, 'projects.yaml'), 'utf8') : readFileSync(join(root, 'examples', 'projects.yaml'), 'utf8'));
    const doc = parseDocument(source);
    if (doc.errors.length) throw new Error(`projects.yaml inválido: ${doc.errors[0].message}`);
    if (doc.getIn(['projects', key])) throw new Error(`projeto ${key} já cadastrado; nenhum arquivo alterado`);
    const adapter = { tasks_store: 'external', base, mode, change_types: {}, gates: testCommand ? [{ name: 'testes', run: testCommand }] : [] };
    log(`Projeto ${key}: ${repo} · branch atual ${base}\n${ownAdapter ? 'Usa o adaptador existente do repositório; confira nele a base, as tasks e os testes.' : `Tasks e adaptador: ${space}\nEntrega: ${mode}\nTestes: ${testCommand || 'não configurados'}`}\nHarness: ${selected || (existsSync(agentsFile) ? 'configuração pessoal existente' : 'padrões')}\nNenhuma alteração no repositório do projeto.`);
    if (!/^s(im)?$/i.test((await question('Aplicar configuração? [s/N] ')).trim())) { log('nenhuma alteração feita'); return 0; }
    initSpace({ root, home, log });
    if (selected) writeFileSync(agentsFile, stringify({ roles: Object.fromEntries(['captain', 'planner', 'researcher', 'implementer', 'reviewer', 'reviewer_2'].map((role) => [role, { harness: selected, model: 'default', effort: 'default' }])) }), { flag: 'wx' });
    if (!ownAdapter) {
      mkdirSync(join(space, 'adapters'), { recursive: true });
      writeFileSync(adapterFile, stringify(adapter), { flag: 'wx' });
    }
    if (!doc.has('projects')) doc.set('projects', {});
    doc.setIn(['projects', key], { home: repo, repos: { app: repo }, ...(!ownAdapter ? { adapter: adapterFile } : {}) });
    writeFileSync(projectsFile, doc.toString());
    log(`Projeto configurado. Rode ag setup e ag doctor.${!ownAdapter && !testCommand ? ' Configure os testes no adaptador antes de confiar nos checks.' : ''}${selected ? ' Os revisores usam o mesmo harness; configure outra família para maior independência.' : ''}`);
    return 0;
  } finally { terminal?.close(); }
}
