import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJob, writeJob } from '../store/job-store.js';

/**
 * Canvas generation jobs that still need completion tracking/application.
 * `submitting`/`unknown` are intentionally excluded: the task id may not be reliable yet and
 * needs the Agent/submit-reconciliation path. `failed`/`applied` need no further polling.
 */
export const ACTIVE_JOB_STATES = new Set(['submitted', 'running', 'succeeded']);

/** Scan <canvasRoot>/<canvasId>/jobs/*.json for active jobs owned by this operator. */
export function listActiveCanvasJobs(canvasRoot, { operatorKey = '' } = {}) {
  const root = String(canvasRoot || '').trim();
  if (!root || !existsSync(root)) return [];
  const out = [];
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const canvasId = Number(entry.name);
    if (!Number.isFinite(canvasId) || canvasId <= 0) continue;
    const dir = join(root, entry.name, 'jobs');
    if (!existsSync(dir)) continue;
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const job = JSON.parse(readFileSync(join(dir, name), 'utf8'));
        if (!job || !job.submitId || !job.taskId) continue;
        if (!ACTIVE_JOB_STATES.has(String(job.state || ''))) continue;
        if (operatorKey && job.operatorKey && String(job.operatorKey) !== String(operatorKey)) continue;
        out.push({ ...job, canvasId: Number(job.canvasId || canvasId) });
      } catch { /* skip corrupt job file */ }
    }
  }
  out.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return out;
}

/**
 * Independent background tracker for canvas tasks. The platform task and the Agent turn are
 * decoupled: switching the conversation to other work never stops polling/applying. Multiple
 * active jobs across canvases are checked in parallel; apply_result is serialized per task and
 * is idempotent, so the Agent may also call run_status/apply_result concurrently.
 */
export function createCanvasJobWatcher({
  deps,
  runStatusFn,
  applyResultFn,
  intervalMs,
  initialDelayMs,
  maxAttempts,
  logger,
} = {}) {
  if (!deps) throw new Error('createCanvasJobWatcher requires deps');
  if (typeof runStatusFn !== 'function' || typeof applyResultFn !== 'function') {
    throw new Error('createCanvasJobWatcher requires runStatusFn and applyResultFn');
  }
  let intervalTimer = null;
  let initialTimer = null;
  let ticking = false;
  let stopped = true;

  function cfgOf() {
    try { return deps.getConfig() || {}; } catch { return {}; }
  }

  async function processJob(job) {
    const root = deps.getCanvasRoot();
    const submitId = String(job?.submitId || '').trim();
    const canvasId = Number(job?.canvasId || 0) || 0;
    if (!submitId || !canvasId) return { submitId, action: 'skip' };
    const ctx = {
      deps,
      action: 'auto_apply_result',
      invocationId: `auto-${submitId}-${Date.now()}`,
      params: { submitId, canvasId, allowRestFallback: true },
      canvasId,
      runId: undefined,
      runContext: null,
    };
    let status;
    try {
      status = await runStatusFn(ctx);
    } catch (error) {
      return { submitId, action: 'status_error', code: error?.code, error: String(error?.message || error).slice(0, 300) };
    }
    if (!status?.isCompleted && !status?.failed) {
      // A transient status race must not consume the auto-apply retry budget while the task is
      // genuinely still running; clear old errors so a later completion can be applied.
      if (job.autoApplyAttempts || job.autoApplyError) {
        try {
          const latest = readJob(root, canvasId, submitId);
          if (latest && latest.state !== 'applied') {
            delete latest.autoApplyAttempts;
            delete latest.autoApplyError;
            delete latest.autoApplyUpdatedAt;
            writeJob(root, canvasId, latest);
          }
        } catch { /* best effort */ }
      }
      return { submitId, action: 'pending', taskStatus: status?.taskStatus };
    }
    try {
      const applied = await applyResultFn(ctx);
      return {
        submitId, action: 'applied', elementId: applied?.elementId || job.elementId,
        revision: applied?.revision, delivery: applied?.delivery,
        ...(applied?.alreadyApplied ? { alreadyApplied: true } : {}),
      };
    } catch (error) {
      let latest = null;
      try { latest = readJob(root, canvasId, submitId); } catch { /* best effort */ }
      if (!latest) {
        // The job file disappeared (e.g. user cleaned local jobs); never resurrect a deleted job.
        return { submitId, action: 'apply_error', code: error?.code, error: String(error?.message || error).slice(0, 300) };
      }
      if (latest.state === 'applied') {
        // Another apply completed after our status check; do not count it as a failure.
        return { submitId, action: 'applied', alreadyApplied: true, elementId: latest.elementId };
      }
      if (latest?.state === 'failed') {
        // Failed task: applyResult already cleared the element's stale processing flag and recorded
        // the job error; not an auto-apply failure and must not be retried as pending.
        return { submitId, action: 'task_failed', error: String(error?.message || error).slice(0, 300) };
      }
      const attempts = (Number(latest.autoApplyAttempts ?? job.autoApplyAttempts ?? 0) || 0) + 1;
      const nextJob = latest;
      nextJob.autoApplyAttempts = attempts;
      nextJob.autoApplyError = String(error?.message || error).slice(0, 300);
      nextJob.autoApplyUpdatedAt = deps.now();
      try { writeJob(root, canvasId, nextJob); } catch { /* best effort */ }
      try { logger?.('[canvas auto-apply] failed', submitId, nextJob.autoApplyError); } catch { /* ignore */ }
      return { submitId, action: 'apply_error', attempts, code: error?.code, error: nextJob.autoApplyError };
    }
  }

  async function tick() {
    if (ticking) return { skipped: 'busy', results: [] };
    const cfg = cfgOf();
    if (cfg.enabled === false || cfg.writeEnabled === false || cfg.autoApplyCompletedJobs === false) {
      return { skipped: 'disabled', results: [] };
    }
    const auth = deps.getAuthStatus() || {};
    const cap = Math.max(1, Number(maxAttempts ?? cfg.autoApplyMaxAttempts ?? 3) || 3);
    const active = listActiveCanvasJobs(deps.getCanvasRoot(), { operatorKey: auth.ownerKey || '' })
      .filter((job) => !(Number(job.autoApplyAttempts) >= cap && job.autoApplyError));
    if (!active.length) return { skipped: null, results: [] };
    ticking = true;
    try {
      let token = '';
      try { token = await deps.getAuthToken(); } catch { token = ''; }
      if (!token) return { skipped: 'not_logged_in', results: [] };
      const settled = await Promise.allSettled(active.map((job) => processJob(job)));
      const results = settled.map((r) => r.status === 'fulfilled'
        ? r.value
        : { action: 'exception', code: r.reason?.code, error: String(r.reason?.message || r.reason).slice(0, 300) });
      return { skipped: null, results };
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (!stopped) return false;
    stopped = false;
    const cfg = cfgOf();
    const interval = Math.max(3000, Number(intervalMs ?? cfg.autoApplyIntervalMs ?? 15000) || 15000);
    const delay = Math.max(0, Number(initialDelayMs ?? cfg.autoApplyInitialDelayMs ?? 1500) || 0);
    intervalTimer = setInterval(() => { void tick().catch(() => {}); }, interval);
    if (typeof intervalTimer.unref === 'function') intervalTimer.unref();
    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (!stopped) void tick().catch(() => {});
    }, delay);
    if (initialTimer && typeof initialTimer.unref === 'function') initialTimer.unref();
    return true;
  }

  function stop() {
    if (stopped) return false;
    stopped = true;
    if (intervalTimer) clearInterval(intervalTimer);
    if (initialTimer) clearTimeout(initialTimer);
    intervalTimer = null;
    initialTimer = null;
    return true;
  }

  return { start, stop, tick, isRunning: () => !stopped };
}
