import { CODES, canvasError } from './errors.js';

/**
 * Persistent vs. client-runtime element fields.
 * The realtime server strips these from add/update ops (canvasRealtimeOpSanitize.ts);
 * the REST detail endpoint strips them on read as well. Never rely on them being persisted.
 */
export const RUNTIME_FIELDS = new Set([
  'isLoadingImage', 'isLoadingVideo', 'isLoadingAudio', 'isLoadingSubtitle',
  'isRetrying', 'needsRetry', 'mediaUnavailableReason', 'videoLoadProgress',
  'tempPreviewUrl', 'uploadingFile',
]);

export const REQUIRED_ELEMENT_FIELDS = ['id', 'type', 'position', 'size', 'rotation', 'zIndex'];

export function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function deepClone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

export function parseCanvasData(raw) {
  let doc = raw;
  if (typeof raw === 'string') {
    try {
      doc = JSON.parse(raw);
    } catch {
      throw canvasError(CODES.INVALID_INPUT, 'canvas_data 不是合法 JSON', { stage: 'fetch' });
    }
  }
  if (!isPlainObject(doc)) throw canvasError(CODES.INVALID_INPUT, 'canvas_data 不是对象', { stage: 'fetch' });
  if (!Array.isArray(doc.elements)) doc = { ...doc, elements: [] };
  return doc;
}

export function stripRuntimeFields(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (!RUNTIME_FIELDS.has(k)) out[k] = v;
  }
  return out;
}

export function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function assertValidNewElement(element) {
  if (!isPlainObject(element)) throw canvasError(CODES.INVALID_INPUT, 'element 必须是对象', { stage: 'validate' });
  for (const field of REQUIRED_ELEMENT_FIELDS) {
    if (element[field] === undefined || element[field] === null) {
      throw canvasError(CODES.INVALID_INPUT, `element 缺少必填字段 ${field}`, { stage: 'validate' });
    }
  }
  if (!String(element.id).trim()) throw canvasError(CODES.INVALID_INPUT, 'element.id 不能为空', { stage: 'validate' });
  if (!String(element.type).trim()) throw canvasError(CODES.INVALID_INPUT, 'element.type 不能为空', { stage: 'validate' });
  if (!isPlainObject(element.position) || !isFiniteNumber(element.position.x) || !isFiniteNumber(element.position.y)) {
    throw canvasError(CODES.INVALID_INPUT, 'element.position 需为 {x,y} 数字', { stage: 'validate' });
  }
  if (!isPlainObject(element.size) || !isFiniteNumber(element.size.width) || !isFiniteNumber(element.size.height)) {
    throw canvasError(CODES.INVALID_INPUT, 'element.size 需为 {width,height} 数字', { stage: 'validate' });
  }
  if (!isFiniteNumber(element.rotation)) throw canvasError(CODES.INVALID_INPUT, 'element.rotation 需为数字', { stage: 'validate' });
  if (!isFiniteNumber(element.zIndex)) throw canvasError(CODES.INVALID_INPUT, 'element.zIndex 需为数字', { stage: 'validate' });
}

export function pruneDanglingConnectors(elements) {
  const ids = new Set(elements.map((e) => e && e.id));
  return elements.filter((e) => {
    if (!e || e.type !== 'connector') return true;
    const s = e.startElementId;
    const t = e.endElementId;
    if (s && !ids.has(s)) return false;
    if (t && !ids.has(t)) return false;
    return true;
  });
}

function applyOne(elements, m) {
  if (!isPlainObject(m)) throw canvasError(CODES.INVALID_INPUT, 'mutation 必须是对象', { stage: 'validate' });
  const kind = String(m.kind || '');
  if (kind === 'batch') {
    for (const sub of Array.isArray(m.ops) ? m.ops : []) applyOne(elements, sub);
    return;
  }
  if (kind === 'add') {
    assertValidNewElement(m.element);
    if (elements.some((e) => e.id === m.element.id)) {
      throw canvasError(CODES.CONFLICT, `元素 ${m.element.id} 已存在（add 不覆盖）`, { stage: 'conflict', reason: 'element_exists' });
    }
    elements.push(stripRuntimeFields(deepClone(m.element)));
    return;
  }
  if (kind === 'update') {
    const id = String(m.elementId || '');
    const idx = elements.findIndex((e) => e.id === id);
    if (idx < 0) throw canvasError(CODES.NOT_FOUND, `元素不存在：${id}`, { stage: 'validate' });
    const patch = stripRuntimeFields(isPlainObject(m.patch) ? deepClone(m.patch) : {});
    delete patch.id;
    if (patch.type !== undefined && patch.type !== elements[idx].type) delete patch.type;
    delete patch.opacityBeforeState;
    const merged = { ...elements[idx], ...patch };
    for (const key of Array.isArray(m.deleteKeys) ? m.deleteKeys : []) {
      if (key === 'id' || key === 'type' || RUNTIME_FIELDS.has(key)) continue;
      delete merged[key];
    }
    elements[idx] = merged;
    return;
  }
  if (kind === 'remove') {
    const id = String(m.elementId || '');
    const idx = elements.findIndex((e) => e.id === id);
    if (idx < 0) throw canvasError(CODES.NOT_FOUND, `元素不存在：${id}`, { stage: 'validate' });
    const target = elements[idx];
    if (target.type === 'group') {
      // Ungroup: keep children at their canvas-absolute positions (WebUI stores group children
      // in absolute coordinates; only parentGroupId links them to the group).
      for (const e of elements) {
        if (e.parentGroupId === target.id) {
          e.parentGroupId = null;
        }
      }
    }
    // keep parent groups consistent: a removed child must not stay in childrenIds
    for (const e of elements) {
      if (e && e.type === 'group' && Array.isArray(e.childrenIds) && e.childrenIds.includes(id)) {
        e.childrenIds = e.childrenIds.filter((x) => x !== id);
      }
    }
    elements.splice(idx, 1);
    return;
  }
  throw canvasError(CODES.INVALID_INPUT, `未知 mutation kind：${kind}`, { stage: 'validate' });
}

/**
 * Pure document patch. Returns a new doc; never mutates the input.
 * Unknown top-level fields and untouched elements are preserved.
 */
export function applyMutations(doc, mutations) {
  const next = deepClone(doc);
  if (!Array.isArray(next.elements)) next.elements = [];
  for (const m of Array.isArray(mutations) ? mutations : []) applyOne(next.elements, m);
  next.elements = pruneDanglingConnectors(next.elements);
  return next;
}

/**
 * Build mutations for deleting an element, aligned with WebUI semantics:
 * - group: children are ungrouped (parentGroupId=null) and kept at their absolute positions
 * - dangling connectors pointing to the removed element are removed too
 */
export function buildRemoveMutations(elements, id) {
  const target = elements.find((e) => e.id === id);
  if (!target) return null;
  const ops = [];
  if (target.type === 'group') {
    for (const e of elements) {
      if (e.parentGroupId === id) {
        ops.push({ kind: 'update', elementId: e.id, patch: { parentGroupId: null } });
      }
    }
  }
  for (const e of elements) {
    if (e.type === 'connector' && (e.startElementId === id || e.endElementId === id)) {
      ops.push({ kind: 'remove', elementId: e.id });
    }
  }
  // parent groups must forget the removed child (explicit op so realtime and REST end up identical)
  for (const e of elements) {
    if (e && e.type === 'group' && e.id !== id && Array.isArray(e.childrenIds) && e.childrenIds.includes(id)) {
      ops.push({ kind: 'update', elementId: e.id, patch: { childrenIds: e.childrenIds.filter((x) => x !== id) } });
    }
  }
  ops.push({ kind: 'remove', elementId: id });
  return ops;
}

export function summarizeElements(elements) {
  const byType = {};
  for (const e of Array.isArray(elements) ? elements : []) {
    byType[e.type] = (byType[e.type] || 0) + 1;
  }
  return { count: Array.isArray(elements) ? elements.length : 0, byType };
}
