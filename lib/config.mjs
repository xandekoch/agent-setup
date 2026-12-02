import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

/** Root of the agent-setup repository. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function expandHome(path, home = homedir()) {
  return path.replace(/^~(?=$|\/)/, home);
}

function fail(file, message) {
  throw new Error(`${file}: ${message}`);
}

function readYaml(file) {
  try {
    return parse(readFileSync(file, 'utf8')) ?? {};
  } catch (error) {
    fail(file, error.message);
  }
}

/** Harnesses, roles and pinned tools, validated so every later command can trust them. */
function overlay(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return extra;
  return Object.fromEntries([...new Set([...Object.keys(base ?? {}), ...Object.keys(extra)])].map((key) => [key,
    key in extra ? (extra[key] && typeof extra[key] === 'object' && !Array.isArray(extra[key]) ? overlay(base?.[key], extra[key]) : extra[key]) : base[key]]));
}

export function loadAgents(root = ROOT, home) {
  const file = join(root, 'agents.yaml');
  const personal = home && join(home, '.agent-setup', 'agents.yaml');
  const data = personal && existsSync(personal) ? overlay(readYaml(file), readYaml(personal)) : readYaml(file);
  const harnesses = data.harnesses ?? fail(file, 'missing "harnesses"');
  for (const [name, harness] of Object.entries(harnesses)) {
    if (!harness.bin) fail(file, `harness ${name} needs "bin"`);
    const { mode, path } = harness.instructions ?? {};
    if (!['link', 'import'].includes(mode) || !path)
      fail(file, `harness ${name} needs instructions { mode: link|import, path }`);
    if (!harness.skills) fail(file, `harness ${name} needs "skills"`);
  }
  for (const [role, spec] of Object.entries(data.roles ?? {})) {
    const harness = harnesses[spec.harness];
    if (!harness) fail(file, `role ${role} uses unknown harness "${spec.harness}"`);
    if (role === 'reviewer' || role === 'reviewer_2') {
      const review = harness.review;
      if (!Array.isArray(review) || !review.length || review.some((arg) => typeof arg !== 'string') || !review[0].trim())
        fail(file, `role ${role} needs a "review" argv in harness ${spec.harness}`);
    }
  }
  return {
    harnesses,
    roles: data.roles ?? {},
    retiredSkills: data.retired_skills ?? [],
    review: {
      secondOpinion: data.review?.second_opinion ?? {},
      maxRounds: data.review?.max_rounds ?? 2,
    },
    // Without the section nothing merges without the human.
    autoMerge: {
      risco: data.auto_merge?.risco ?? [],
      tamanho: data.auto_merge?.tamanho ?? [],
      neverTypes: data.auto_merge?.never_types ?? [],
    },
    tools: data.tools ?? {},
  };
}

/** Portfolio: projects, their repos and the access each one needs. */
export function loadProjects(root = ROOT, home) {
  const file = home ? join(home, '.agent-setup', 'projects.yaml') : join(root, 'projects.yaml');
  if (!existsSync(file) && home) throw new Error(`${file} não existe: rode ag init`);
  const data = readYaml(file);
  const services = data.services ?? {};
  const projects = data.projects ?? {};
  for (const [key, project] of Object.entries(projects)) {
    if (!/^[a-z][a-z0-9-]*$/.test(key)) fail(file, `project key "${key}" must be lowercase kebab`);
    if (!project.home) fail(file, `project ${key} needs "home"`);
    if (!project.repos || !Object.keys(project.repos).length)
      fail(file, `project ${key} needs at least one repo`);
    // A repo is a path, or { path, adapter } when it cannot hold its own .ag/project.yaml
    // (a work service with its own stack): normalized to repos (paths) and adapters.
    project.adapters = {};
    for (const [name, entry] of Object.entries(project.repos)) {
      if (typeof entry === 'string') continue;
      if (!entry?.path) fail(file, `repo ${name} of project ${key} needs "path"`);
      if (entry.adapter) project.adapters[name] = entry.adapter;
      project.repos[name] = entry.path;
    }
    for (const service of [...(project.access ?? []), ...(project.optional_access ?? [])])
      if (!services[service]) fail(file, `project ${key} uses unknown service "${service}"`);
  }
  return { limits: { global: data.limits?.global ?? 5 }, retention: { evidenceDays: data.retention?.evidence_days ?? 90 }, services, projects };
}
