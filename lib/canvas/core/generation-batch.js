/** Pure helpers for native multi-candidate image generation (count/n) and batch writeback (no I/O). */

export const BATCH_COUNT_FIELD_KEYS = [
  'n', 'count', 'image_count', 'imageCount', 'image_num', 'imageNum', 'num_images', 'numImages',
  'number_of_images', 'numberOfImages', 'generate_count', 'generateCount', 'output_count', 'outputCount', 'outputs', 'quantity', 'qty',
];

function isObject(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function positiveInt(v) {
  if (v === '' || v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
}
function optionsOf(def) {
  if (!Array.isArray(def?.options)) return [];
  return def.options.map((o) => (isObject(o) ? { value: o.value, label: o.label ?? o.value } : { value: o, label: o }));
}

/**
 * Resolve the effective native image count from explicit params.count, existing inputs, or schema default.
 * Returns a precise schema error when the requested count is not supported by the selected model.
 */
export function resolveBatchCount(tool, rawInputs = {}, requestedCount) {
  const inputs = { ...(isObject(rawInputs) ? rawInputs : {}) };
  const schema = isObject(tool?.userInputSchema) ? tool.userInputSchema : {};
  const field = BATCH_COUNT_FIELD_KEYS.find((k) => Object.prototype.hasOwnProperty.call(schema, k))
    || BATCH_COUNT_FIELD_KEYS.find((k) => Object.prototype.hasOwnProperty.call(inputs, k)) || '';
  const def = field ? schema[field] : null;
  const defaultCount = positiveInt(def?.default);
  const explicitInputCount = (() => {
    for (const k of BATCH_COUNT_FIELD_KEYS) { const n = positiveInt(inputs[k]); if (n) return n; }
    return 0;
  })();
  const requested = positiveInt(requestedCount);
  if (requestedCount !== undefined && requestedCount !== null && requestedCount !== '' && !requested) {
    return { ok: false, error: `count 必须是正整数（收到 ${String(requestedCount)}）` };
  }
  if (requested && field) {
    const earlyOptions = optionsOf(def);
    if (earlyOptions.length && !earlyOptions.some((o) => positiveInt(o.value) === requested || positiveInt(o.label) === requested)) {
      return { ok: false, error: `模型「${tool?.name || ''}」不支持生成数量 ${requested}；可选：${earlyOptions.map((o) => o.label).join(' / ')}` };
    }
  }
  const desired = requested || explicitInputCount || (field ? defaultCount : 0) || 1;
  if (desired <= 1) {
    if (requested === 1 && field) {
      // Explicitly request 1 even if the model's default is >1 (e.g. default 4 with options 1..8).
      const pickOne = def?.options ? optionsOf(def).find((o) => positiveInt(o.value) === 1 || positiveInt(o.label) === 1) : null;
      inputs[field] = pickOne ? pickOne.value : 1;
      return { ok: true, count: 1, field, value: inputs[field], changed: true, inputs, supportedCounts: supportedCounts(def) };
    }
    return { ok: true, count: 1, field: '', changed: false, inputs, supportedCounts: [] };
  }
  if (!field) {
    return { ok: false, error: `当前模型不支持一次生成多张候选（没有数量字段）；可改用支持数量的图片模型，或连续多次单张生成（费用分别计算）` };
  }
  const type = String(def?.type || '').toLowerCase();
  const options = optionsOf(def);
  const numericOptions = options.map((o) => positiveInt(o.value)).filter(Boolean);
  if (options.length) {
    const pick = options.find((o) => positiveInt(o.value) === desired || positiveInt(o.label) === desired);
    if (!pick) {
      return { ok: false, error: `模型「${tool?.name || ''}」不支持生成数量 ${desired}；可选：${options.map((o) => o.label).join(' / ')}` };
    }
    inputs[field] = pick.value;
    return { ok: true, count: desired, field, value: pick.value, changed: true, inputs, supportedCounts: numericOptions };
  }
  if (type === 'number' || type === 'slider') {
    const min = Number(def?.min); const max = Number(def?.max);
    if (Number.isFinite(min) && desired < min) return { ok: false, error: `模型「${tool?.name || ''}」生成数量不能小于 ${min}（收到 ${desired}）` };
    if (Number.isFinite(max) && desired > max) return { ok: false, error: `模型「${tool?.name || ''}」生成数量不能大于 ${max}（收到 ${desired}）` };
  }
  inputs[field] = desired;
  return { ok: true, count: desired, field, value: desired, changed: true, inputs, supportedCounts: [] };
}

export function supportedCounts(def) {
  const opts = optionsOf(def);
  if (opts.length) return opts.map((o) => positiveInt(o.value) || positiveInt(o.label)).filter(Boolean);
  const min = Number(def?.min); const max = Number(def?.max);
  if (Number.isFinite(min) && Number.isFinite(max) && max >= min && max - min <= 50) {
    const out = []; for (let i = Math.max(1, min); i <= max; i += 1) out.push(i); return out;
  }
  return [];
}

/** Attach batch metadata to an element patch (or clear it for single results). */
export function withBatchMetadata(patch, { batchId, batchIndex, batchCount, taskId, clear = false } = {}) {
  const next = { ...patch };
  if (clear) {
    delete next.batchId; delete next.batchIndex; delete next.batchCount; delete next.sourceTaskId;
    return { patch: next, deleteKeys: ['batchId', 'batchIndex', 'batchCount', 'sourceTaskId'] };
  }
  return {
    patch: { ...next, batchId, batchIndex, batchCount, sourceTaskId: taskId },
    deleteKeys: [],
  };
}
