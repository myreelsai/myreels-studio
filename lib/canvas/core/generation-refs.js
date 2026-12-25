/** Pure schema-driven reference binding for generation `run(refs=[...])` (no I/O). */

const FIELD_KIND = {
  image: 'image', images: 'image', image_file: 'image', reference_image: 'image', source_image: 'image',
  video: 'video', videos: 'video', video_file: 'video', video_url: 'video',
  audio: 'audio', audios: 'audio', audio_file: 'audio', audio_url: 'audio',
};
const PLURAL_TYPES = new Set(['images', 'videos', 'audios']);
const ELEMENT_KIND = { image: 'image', video: 'video', audio: 'audio', voice: 'audio' };
const ROLE_ALIASES = { first: 'first_frame', start: 'first_frame', head: 'first_frame', last: 'last_frame', end: 'last_frame', tail: 'last_frame' };

function isObject(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function nonEmpty(v) {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}
function acceptsKind(def, kind) {
  const type = String(def?.type || '').toLowerCase();
  if (FIELD_KIND[type]) return FIELD_KIND[type] === kind;
  if (type === 'file' || type === 'files') {
    const accept = String(def?.accept || '').toLowerCase();
    return accept.includes(`${kind}/`) || accept.includes(kind);
  }
  return false;
}
function fieldMaxFiles(name, def) {
  const type = String(def?.type || '').toLowerCase();
  const n = Number(def?.maxFiles ?? def?.maxCount);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return PLURAL_TYPES.has(type) ? 10 : 1;
}
function isMultiple(name, def) {
  return PLURAL_TYPES.has(String(def?.type || '').toLowerCase()) || fieldMaxFiles(name, def) > 1;
}
function normalizeValue(v) { return v === undefined || v === null ? '' : String(v).trim(); }
function evalCondition(cond, inputs) {
  if (!isObject(cond)) return true;
  if (Array.isArray(cond.all)) return cond.all.every((c) => evalCondition(c, inputs));
  if (Array.isArray(cond.any)) return cond.any.some((c) => evalCondition(c, inputs));
  if (cond.not !== undefined) return !evalCondition(cond.not, inputs);
  const field = String(cond.field || cond.name || '').trim();
  if (!field) return true;
  const actual = inputs[field];
  const expected = cond.value;
  const op = String(cond.operator || cond.op || 'equals').toLowerCase();
  const actualText = Array.isArray(actual) ? actual.map(normalizeValue) : normalizeValue(actual);
  const expectedText = Array.isArray(expected) ? expected.map(normalizeValue) : normalizeValue(expected);
  const asArray = (v) => (Array.isArray(v) ? v : v === '' ? [] : [v]);
  if (op === 'equals' || op === 'eq' || op === '==') return Array.isArray(actual) ? actualText.includes(expectedText) : actualText === expectedText;
  if (op === 'notequals' || op === 'not_equals' || op === 'neq' || op === '!=') return Array.isArray(actual) ? !actualText.includes(expectedText) : actualText !== expectedText;
  if (op === 'in') return asArray(expectedText).includes(actualText);
  if (op === 'notin' || op === 'not_in') return !asArray(expectedText).includes(actualText);
  if (op === 'contains') return asArray(actualText).includes(expectedText) || actualText.includes(expectedText);
  if (op === 'truthy') return Boolean(actual) && actualText !== '';
  if (op === 'falsy') return !actual || actualText === '';
  if (op === 'exists') return actual !== undefined && actual !== null && actualText !== '';
  return actualText === expectedText;
}
export function isSchemaFieldVisible(def, inputs = {}) {
  const cond = def?.showWhen ?? def?.show_when ?? def?.visibleWhen;
  return cond ? evalCondition(cond, inputs) : true;
}

export function normalizeRefRequests(refs) {
  const list = Array.isArray(refs) ? refs : (refs ? [refs] : []);
  return list.map((item) => {
    if (typeof item === 'string' || typeof item === 'number') return { elementId: String(item).trim(), role: '', field: '' };
    if (!isObject(item)) return { elementId: '', role: '', field: '' };
    const elementId = String(item.elementId ?? item.id ?? item.sourceElementId ?? '').trim();
    const rawRole = String(item.role ?? item.as ?? '').trim().toLowerCase();
    return {
      elementId, field: String(item.field ?? item.fieldName ?? '').trim(),
      role: ROLE_ALIASES[rawRole] || rawRole,
    };
  }).filter((r) => r.elementId);
}

function scoreField(name, def, kind, role) {
  const type = String(def?.type || '').toLowerCase();
  const label = String(def?.label || '').toLowerCase();
  const lower = name.toLowerCase();
  const text = `${lower} ${label}`;
  let score = 0;
  if (FIELD_KIND[type] === kind) score += 100;
  else if (type === 'file' || type === 'files') score += 80;
  if (role === 'first_frame') {
    if (lower === 'image1') score += 260;
    if (/(first|start|begin|head|首帧|起始)/.test(text)) score += 120;
    if (/(last|end|tail|final|尾帧|结束)/.test(text)) score -= 200;
    return score;
  }
  if (role === 'last_frame') {
    if (lower === 'image2') score += 260;
    if (/(last|end|tail|final|尾帧|结束)/.test(text)) score += 120;
    if (/(first|start|begin|head|首帧|起始)/.test(text)) score -= 200;
    return score;
  }
  if (kind === 'image') {
    if (type === 'images') score += 80;
    if (lower === 'images') score += 120;
    if (/(ref|reference|参考)/.test(text)) score += 60;
    if (/(first|start|begin|head|首帧|起始)/.test(text)) score += 20;
    if (/(last|end|tail|final|尾帧|结束)/.test(text)) score += 10;
  } else if (kind === 'video') {
    if (type === 'videos') score += 60;
    if (lower === 'video' || lower === 'videos') score += 120;
    if (/(ref|reference|video|视频|参考)/.test(text)) score += 50;
  } else if (kind === 'audio') {
    if (lower === 'audio' || lower === 'audios') score += 120;
    if (/(audio|sound|voice|音频|声音|语音)/.test(text)) score += 50;
  }
  return score;
}

function fieldOrder(name, def) {
  const n = Number(def?.footerOrder ?? def?.ui?.footerOrder ?? def?.order);
  return Number.isFinite(n) ? n : 999;
}

/**
 * Map resolved canvas references ({elementId, kind, url, role?, field?}) into the model's media fields.
 * Existing explicit inputs are preserved; multiple references fill fields (or plural fields) up to maxFiles.
 */
export function applyReferenceBindings({ tool, inputs = {}, resolvedRefs = [] } = {}) {
  const schema = isObject(tool?.userInputSchema) ? tool.userInputSchema : {};
  const nextInputs = { ...inputs };
  // Visibility conditions often depend on a select field (model/mode/...) whose default is not
  // explicitly present in inputs yet. Evaluate against schema defaults so default modes still match.
  const conditionBase = { ...nextInputs };
  for (const [name, def] of Object.entries(schema)) {
    if (conditionBase[name] === undefined && def?.default !== undefined) conditionBase[name] = def.default;
  }
  const bindings = [];
  const usedKeys = new Set();
  for (const ref of Array.isArray(resolvedRefs) ? resolvedRefs : []) {
    const kind = ELEMENT_KIND[String(ref.kind || ref.type || '').toLowerCase()] || '';
    const role = String(ref.role || '').toLowerCase();
    if (!kind) return { ok: false, error: `元素 ${ref.elementId} 不是可用于生成的图片/视频/音频素材`, bindings, inputs: nextInputs };
    if (role === 'first_frame' || role === 'last_frame') {
      if (kind !== 'image') return { ok: false, error: `元素 ${ref.elementId} 为 ${kind}，${role} 只能引用图片元素`, bindings, inputs: nextInputs };
    }
    let candidates = [];
    if (ref.field) {
      const def = schema[ref.field];
      if (!def) return { ok: false, error: `模型没有字段 ${ref.field}；可用字段请先用 tools 查看该模型的 schema`, bindings, inputs: nextInputs };
      if (!acceptsKind(def, kind)) return { ok: false, error: `元素 ${ref.elementId}（${kind}）不能绑定到字段 ${ref.field}（类型 ${def.type || 'unknown'}）`, bindings, inputs: nextInputs };
      candidates = [{ name: ref.field, def, maxFiles: fieldMaxFiles(ref.field, def), order: fieldOrder(ref.field, def), score: 999 }];
    } else {
      // Probe visibility using the inputs plus placeholder value for the candidate field itself.
      const base = { ...conditionBase, ...nextInputs };
      for (const [name, def] of Object.entries(schema)) {
        if (!acceptsKind(def, kind)) continue;
        const probe = { ...base, [name]: isMultiple(name, def) ? [`pending-${kind}`] : `pending-${kind}` };
        if (!isSchemaFieldVisible(def, probe)) continue;
        const score = scoreField(name, def, kind, role);
        if (score > 0) candidates.push({ name, def, maxFiles: fieldMaxFiles(name, def), order: fieldOrder(name, def), score });
      }
      candidates.sort((a, b) => (b.score - a.score) || (a.order - b.order) || a.name.localeCompare(b.name));
    }
    let chosen = null;
    for (const c of candidates) {
      const current = nextInputs[c.name];
      const currentCount = Array.isArray(current) ? current.filter(nonEmpty).length : (nonEmpty(current) ? 1 : 0);
      if (currentCount < c.maxFiles) { chosen = c; break; }
    }
    if (!chosen) {
      return { ok: false, error: `模型没有可用的${role === 'first_frame' ? '首帧' : role === 'last_frame' ? '尾帧' : ''}${kind === 'image' ? '图片' : kind === 'video' ? '视频' : '音频'}参考槽位（或已满）：元素 ${ref.elementId} 无法绑定；请显式传 inputs.<字段>` , bindings, inputs: nextInputs };
    }
    const key = `${ref.elementId}:${chosen.name}`;
    if (usedKeys.has(key)) continue;
    usedKeys.add(key);
    const current = nextInputs[chosen.name];
    if (isMultiple(chosen.name, chosen.def)) {
      const arr = Array.isArray(current) ? [...current] : (nonEmpty(current) ? [current] : []);
      if (!arr.map(normalizeValue).includes(String(ref.url))) arr.push(ref.url);
      nextInputs[chosen.name] = arr;
    } else {
      nextInputs[chosen.name] = ref.url;
    }
    bindings.push({ field: chosen.name, elementId: ref.elementId, kind, role: role || 'reference', source: 'element:currentVersion' });
  }
  return { ok: true, inputs: nextInputs, bindings };
}
