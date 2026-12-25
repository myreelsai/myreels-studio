/**
 * One-time confirmation tokens (in-process, single-use, TTL-bound) used whenever a canvas action
 * needs the user's explicit approval of a target before writing:
 *   - ensure (create a new canvas bound to project/group)
 *   - default_canvas (switch the project's default canvas)
 * A token is bound to the exact target payload; verifying with different params invalidates it.
 * Tokens expire (default 10 min) and are single-use. Process restart → user re-confirms.
 */
/**
 * One-time confirmation tokens for creating a canvas. A token is bound to the exact target
 * (projectId, groupId, name, forceNew, setAsDefault, runId); verifying with different params
 * invalidates it. Tokens expire (default 10 min) and are single-use.
 */
const DEFAULT_COMPARE_KEYS = ['projectId', 'groupId', 'name', 'forceNew', 'setAsDefault', 'runId', 'canvasId', 'action'];

export function createConfirmStore({ ttlMs = 10 * 60 * 1000, now = () => Date.now(), compareKeys = DEFAULT_COMPARE_KEYS, genId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}` } = {}) {
  const map = new Map();
  const prune = () => {
    const t = now();
    for (const [k, v] of map) if (v.expiresAt <= t) map.delete(k);
  };
  function issue(payload) {
    prune();
    const token = `cv_${genId()}`;
    const expiresAt = now() + ttlMs;
    map.set(token, { payload: { ...payload }, expiresAt });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }
  function verifyAndConsume(token, payload) {
    // check the presented token BEFORE pruning so an expired token reports 'expired' (not 'not_found')
    const rec = map.get(token);
    if (!rec) {
      prune();
      return { ok: false, reason: 'not_found' };
    }
    if (rec.expiresAt <= now()) {
      map.delete(token);
      prune();
      return { ok: false, reason: 'expired' };
    }
    prune();
    for (const k of compareKeys) {
      const a = typeof rec.payload[k] === 'object' ? JSON.stringify(rec.payload[k] ?? null) : String(rec.payload[k] ?? '');
      const b = typeof payload[k] === 'object' ? JSON.stringify(payload[k] ?? null) : String(payload[k] ?? '');
      if (a !== b) {
        map.delete(token);
        return { ok: false, reason: 'target_mismatch' };
      }
    }
    map.delete(token);
    return { ok: true };
  }
  return { issue, verifyAndConsume, size: () => map.size };
}

/** Shared store used by ensure / default_canvas (payload.action distinguishes targets). */
export const canvasConfirmStore = createConfirmStore();

/** Separate single-use stores for whole-canvas deletion and share creation/revocation. */
export const canvasAdminConfirmStore = createConfirmStore({
  compareKeys: ['action', 'canvasId', 'name', 'sourceCanvasId', 'targetGroupId'],
});
export const canvasShareConfirmStore = createConfirmStore({
  // idempotencyKey is intentionally not compared: each preview issues a fresh key for one share
  // attempt, while the confirm call may omit it or pass it back explicitly (single-use token still
  // binds the target, recipients and title/description).
  compareKeys: ['action', 'canvasId', 'shareId', 'status', 'recipientUserIds', 'title', 'description'],
});
