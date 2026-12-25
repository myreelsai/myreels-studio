import { RUNTIME_FIELDS, deepClone, stripRuntimeFields } from '../core/document.js';

/**
 * Translate element-level Mutations into realtime op payloads (canvas:op.op).
 * Mirrors server-side sanitizeClientRealtimeOp: runtime-only fields are dropped;
 * an update whose patch and delete_keys both become empty is silently ignored by the server,
 * so we drop it locally too and report it in skippedRuntimeOnly.
 *
 * @returns {{ ops: object|null, skippedRuntimeOnly: number, noChange: boolean }}
 */
export function mutationsToRealtimeOps(mutations) {
  const flat = [];
  const skipped = { count: 0 };
  const walk = (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.kind === 'batch') {
      for (const sub of Array.isArray(m.ops) ? m.ops : []) walk(sub);
      return;
    }
    if (m.kind === 'add') {
      const element = stripRuntimeFields(deepClone(m.element || {}));
      // backend applyOpToElementIndex requires op.element_id for add (ignores add without it)
      flat.push({ kind: 'add', element_id: String(element.id), element });
      return;
    }
    if (m.kind === 'remove') {
      flat.push({ kind: 'remove', element_id: String(m.elementId) });
      return;
    }
    if (m.kind === 'update') {
      const patch = stripRuntimeFields(deepClone(m.patch || {}));
      delete patch.id;
      delete patch.type; // type is immutable (same as core/document applyOne)
      delete patch.opacityBeforeState;
      // id/type are immutable (same as core/document applyOne) and never sent as delete_keys
      const deleteKeys = (Array.isArray(m.deleteKeys) ? m.deleteKeys : []).filter((k) => k !== 'id' && k !== 'type' && !RUNTIME_FIELDS.has(k));
      if (Object.keys(patch).length === 0 && deleteKeys.length === 0) {
        skipped.count += 1;
        return;
      }
      const op = { kind: 'update', element_id: String(m.elementId), patch };
      if (deleteKeys.length) op.delete_keys = deleteKeys;
      flat.push(op);
      return;
    }
    skipped.count += 1;
  };
  for (const m of Array.isArray(mutations) ? mutations : []) walk(m);
  if (flat.length === 0) return { ops: null, skippedRuntimeOnly: skipped.count, noChange: true };
  const ops = flat.length === 1 ? flat[0] : { kind: 'batch', ops: flat };
  return { ops, skippedRuntimeOnly: skipped.count, noChange: false };
}
