import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/** Job store: <canvasRoot>/<canvasId>/jobs/<submitId>.json (atomic write via tmp + rename). */
function jobsDir(canvasRoot, canvasId) {
  return join(canvasRoot, String(canvasId), 'jobs');
}

export function writeJob(canvasRoot, canvasId, job) {
  if (!job || !job.submitId) throw new Error('job.submitId required');
  const dir = jobsDir(canvasRoot, canvasId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${String(job.submitId).replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(job, null, 2), 'utf8');
  renameSync(tmp, file);
  return file;
}

export function readJob(canvasRoot, canvasId, submitId) {
  const file = join(jobsDir(canvasRoot, canvasId), `${String(submitId).replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function listJobs(canvasRoot, canvasId, { operatorKey = '' } = {}) {
  const dir = jobsDir(canvasRoot, canvasId);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const job = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (operatorKey && job.operatorKey && job.operatorKey !== operatorKey) continue;
      out.push(job);
    } catch { /* skip corrupt */ }
  }
  out.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return out;
}

export function deleteJobFile(canvasRoot, canvasId, submitId) {
  const file = join(jobsDir(canvasRoot, canvasId), `${String(submitId).replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
  try { if (existsSync(file)) unlinkSync(file); } catch { /* ignore */ }
}
