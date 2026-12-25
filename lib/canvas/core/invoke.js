/**
 * Pure invocation normalization for the DSH tool adapter (no host dependencies → unit-testable).
 *
 * Args shape: { action?, params?, runId?, canvasId?, projectId?, elementId? }
 *  - `params` is copied (never mutated); a missing/non-object params becomes {}.
 *  - top-level `elementId`, `canvasId`, `projectId`, `runId` are merged into params when the
 *    same key is not already present in params (params wins).
 *  - `action` defaults to 'schema'.
 *  - `runId` is trimmed; `canvasId` is coerced to a positive-safe integer or 0.
 */
export function normalizeActionArgs(args) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const action = String(a.action || 'schema').trim() || 'schema';
  const params = { ...(a.params && typeof a.params === 'object' && !Array.isArray(a.params) ? a.params : {}) };
  for (const k of ['elementId', 'canvasId', 'projectId']) {
    if (a[k] !== undefined && params[k] === undefined) params[k] = a[k];
  }
  if (a.runId !== undefined && params.runId === undefined) params.runId = String(a.runId).trim();
  const runId = String(params.runId || '').trim();
  const canvasId = Number(params.canvasId ?? a.canvasId ?? 0) || 0;
  return { action, params, runId, canvasId: canvasId > 0 ? Math.trunc(canvasId) : 0 };
}
