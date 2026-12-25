import { mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

function dayString(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Append one audit line. Only IDs/status/timing — never tokens, signed URLs, prompts or dialogue.
 * Path: <canvasRoot>/<canvasId>/logs/<YYYY-MM-DD>.jsonl
 */
export function appendAudit(canvasRoot, canvasId, entry) {
  try {
    if (!canvasRoot || !canvasId) return '';
    const dir = join(canvasRoot, String(canvasId), 'logs');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${dayString()}.jsonl`);
    const safe = {};
    for (const key of ['ts', 'invocationId', 'action', 'canvasId', 'elementId', 'phase', 'durationMs', 'ok', 'code', 'httpStatus', 'requestId', 'submitId', 'taskId', 'delivery', 'revision']) {
      if (entry && entry[key] !== undefined && entry[key] !== null && entry[key] !== '') safe[key] = entry[key];
    }
    appendFileSync(file, `${JSON.stringify(safe)}\n`, 'utf8');
    return file;
  } catch {
    return '';
  }
}
