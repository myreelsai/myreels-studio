import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** Backup the whole canvas document before any write. Path: <canvasRoot>/<canvasId>/backups/<rev>.json */
export function writeBackup(canvasRoot, canvasId, revision, doc) {
  const dir = join(canvasRoot, String(canvasId), 'backups');
  mkdirSync(dir, { recursive: true });
  const rev = Number(revision) > 0 ? Math.trunc(Number(revision)) : 0;
  let file = join(dir, `${rev || 'unknown'}.json`);
  if (existsSync(file)) file = join(dir, `${rev || 'unknown'}-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8');
  return file;
}
