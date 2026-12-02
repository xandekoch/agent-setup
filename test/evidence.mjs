import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Evidence for `ag check`, which runs this suite with AG_EVIDENCE_DIR set (see lib/evidence.mjs):
 * the path for an artifact of one change type, or null outside a check.
 */
export function evidencePath(type, file) {
  const dir = process.env.AG_EVIDENCE_DIR;
  if (!dir) return null;
  mkdirSync(join(dir, type), { recursive: true });
  return join(dir, type, file);
}

/** Adds lines to a type's summary.md (several test files may write the same type). */
export function recordEvidence(type, text) {
  const path = evidencePath(type, 'summary.md');
  if (path) appendFileSync(path, `${text.trim()}\n\n`);
}
