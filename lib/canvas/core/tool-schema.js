/**
 * Generic schema-driven helpers for AI processing tools (高清化/滤镜/扩展/放大/九宫格/换装...).
 *
 * Unlike the generation models (which have a `prompt` field), processing tools are plain
 * prompt-resources whose `userInputSchema` is the single source of truth for their optional
 * parameters (select options / sliders / switches / ranges / defaults). Everything here is
 * derived from the live tool schema; no per-tool hardcoding.
 *
 * Pure functions only (no I/O).
 */
import { isTemplateTool, isSubjectTemplateTool } from './tools.js';

const MEDIA_TYPES = new Set(['image', 'images', 'image_file', 'source_image', 'reference_image', 'video', 'videos', 'video_file', 'video_url', 'audio', 'audios', 'audio_file', 'audio_url']);
const IMAGE_MEDIA = new Set(['image', 'images', 'image_file', 'source_image', 'reference_image']);
const VIDEO_MEDIA = new Set(['video', 'videos', 'video_file', 'video_url']);
const AUDIO_MEDIA = new Set(['audio', 'audios', 'audio_file', 'audio_url']);

function schemaOf(tool) {
  const s = tool?.userInputSchema;
  return s && typeof s === 'object' && !Array.isArray(s) ? s : null;
}

function isMediaType(type) {
  return MEDIA_TYPES.has(String(type || '').toLowerCase());
}

/**
 * AI processing tools: prompt-resource tools without a `prompt` generation field but with at
 * least one media input field. Templates/subject templates are handled by their own paths.
 */
export function isProcessingTool(tool) {
  if (!tool || isTemplateTool(tool) || isSubjectTemplateTool(tool)) return false;
  const schema = schemaOf(tool);
  if (!schema) return false;
  if (Object.prototype.hasOwnProperty.call(schema, 'prompt')) return false;
  // Type-based only: a selectImg field named `video` (e.g. AI 舞蹈 motion options) is an enum, not media.
  return Object.values(schema).some((def) => MEDIA_TYPES.has(String(def?.type || '').toLowerCase()));
}

function optionItems(def) {
  return Array.isArray(def?.options) ? def.options.map((o) => {
    if (o && typeof o === 'object') return { value: String(o.value ?? ''), label: String(o.label ?? o.value ?? '') };
    return { value: String(o ?? ''), label: String(o ?? '') };
  }) : undefined;
}

/** Compact field descriptor (the schema fields an agent may pass in `inputs`). */
export function summarizeSchemaField(name, def) {
  if (!def || typeof def !== 'object') return undefined;
  const type = String(def.type || '').toLowerCase();
  const out = { name, label: String(def.label || name), type: def.type || 'string' };
  if (def.required === true) out.required = true;
  if (def.default !== undefined) out.default = def.default;
  const options = optionItems(def);
  if (options && options.length) out.options = options;
  if (type === 'slider' || type === 'number') {
    if (def.min !== undefined) out.min = def.min;
    if (def.max !== undefined) out.max = def.max;
    if (def.step !== undefined) out.step = def.step;
  }
  if (type === 'switch') out.boolean = true;
  if (isMediaType(type)) {
    if (def.maxFiles !== undefined) out.maxFiles = def.maxFiles;
    if (def.minFiles !== undefined) out.minFiles = def.minFiles;
    if (def.maxSize !== undefined) out.maxSize = def.maxSize;
    if (def.accept !== undefined) out.accept = def.accept;
    if (def.outputFormat !== undefined) out.outputFormat = def.outputFormat;
  }
  if (def.maxLength !== undefined) out.maxLength = def.maxLength;
  if (typeof def.description === 'string' && def.description.trim()) {
    const d = def.description.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    out.description = d.length > 220 ? `${d.slice(0, 220)}…` : d;
  }
  return out;
}

/** All schema fields summarized in declaration order. */
export function schemaFieldList(tool) {
  const schema = schemaOf(tool);
  if (!schema) return [];
  return Object.entries(schema).map(([name, def]) => summarizeSchemaField(name, def)).filter(Boolean);
}

/**
 * Schema-driven parameters descriptor for ANY tool with a userInputSchema (processing tools,
 * templates, generation models). `full=false` returns a compact field-name summary (for large
 * unfiltered listings); `full=true` returns fields with options/defaults/ranges and an example.
 */
export function genericStructuredParamsOf(tool, { full = true, mediaBinding = false, labelAutoNormalize = false, note = undefined } = {}) {
  const fields = schemaFieldList(tool);
  if (!fields.length) return undefined;
  if (!full) {
    return {
      key: 'inputs',
      specSource: 'platform-schema',
      fieldNames: fields.map((f) => f.name),
      optionFields: fields.filter((f) => f.options || ['slider', 'number', 'switch', 'boolean'].includes(String(f.type || '').toLowerCase())).map((f) => f.name),
      hint: `完整选项/默认值/范围：tools(toolId="${tool.id || tool.slug}", detail=true)`,
      ...(note ? { note } : {}),
    };
  }
  const example = {};
  for (const f of fields) {
    if (f.default === undefined || f.default === '') continue;
    if (f.options || f.type === 'slider' || f.type === 'number' || f.type === 'switch' || f.type === 'select' || f.type === 'selectImg') example[f.name] = f.default;
  }
  return {
    key: 'inputs',
    specSource: 'platform-schema',
    description: '该工具的输入参数直接放在 inputs.<字段名>；字段、可选值、默认值、范围、必填约束均由线上工具 schema 动态读取。'
      + (labelAutoNormalize ? '可直接传 option 的 value 或 label（label 会自动转成 value）。' : ''),
    fields,
    ...(Object.keys(example).length ? { example } : {}),
    ...(mediaBinding ? { mediaBinding: '必填图片/视频/音频字段可省略，传目标元素 elementId 由插件自动绑定该元素当前版本（≤ schema.maxSize）；也可显式传 inputs.<字段名> 的 URL。' } : {}),
    ...(note ? { note } : {}),
  };
}

/**
 * Structured-parameters descriptor for AI processing tools (auto-bound media + label→value
 * normalization + full input validation apply to these).
 */
export function structuredParamsOf(tool, { full = true } = {}) {
  if (!isProcessingTool(tool)) return undefined;
  return genericStructuredParamsOf(tool, { full, mediaBinding: true, labelAutoNormalize: true });
}

/** Find schema fields compatible with an element type, preferring the primary (non-reference) field. */
export function pickPrimaryMediaField(tool, elementType) {
  if (!['image', 'video', 'audio'].includes(String(elementType || ''))) return null;
  const schema = schemaOf(tool);
  if (!schema) return null;
  const allowed = elementType === 'image' ? IMAGE_MEDIA : elementType === 'video' ? VIDEO_MEDIA : AUDIO_MEDIA;
  const compatible = Object.entries(schema)
    .map(([name, def]) => ({ name, def, type: String(def?.type || '').toLowerCase() }))
    .filter((f) => allowed.has(f.type));
  if (!compatible.length) return null;
  const nonRef = compatible.filter((f) => !/^reference/i.test(f.name));
  const pool = nonRef.length ? nonRef : compatible;
  const requiredOnes = pool.filter((f) => f.def?.required === true);
  const chosen = requiredOnes[0] || pool[0];
  return { name: chosen.name, type: chosen.type, label: String(chosen.def?.label || chosen.name), required: chosen.def?.required === true, maxFiles: chosen.def?.maxFiles, minFiles: chosen.def?.minFiles, maxSize: chosen.def?.maxSize };
}

function optionText(o) {
  const value = String(o.value ?? '');
  const label = String(o.label ?? '');
  const shortLabel = label && label !== value && label.length <= 30 ? label : '';
  if (shortLabel) return `${value.length > 40 ? value.slice(0, 37) + '…' : value}(${shortLabel})`;
  const text = value || label;
  return text.length > 40 ? `${text.slice(0, 37)}…` : text;
}

function isEmpty(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
}

/**
 * Validate + normalize processing-tool inputs against the live schema.
 * - select/selectImg: accept option value or option label; normalize to value.
 * - slider/number: numeric, enforce min/max.
 * - switch: boolean.
 * - media fields: normalize string→array for plural types, enforce minFiles/maxFiles.
 * - string maxLength; required fields without defaults must be present.
 *
 * Returns `{ ok: true, inputs, normalized: [{field, from, to}] }` or `{ ok: false, error, field }`.
 */
export function validateToolInputs(tool, rawInputs) {
  const schema = schemaOf(tool);
  const inputs = rawInputs && typeof rawInputs === 'object' && !Array.isArray(rawInputs) ? { ...rawInputs } : {};
  if (!schema) return { ok: true, inputs, normalized: [] };
  const normalized = [];
  const missing = [];
  const mediaNames = [];
  let hasMedia = false;
  for (const [name, def] of Object.entries(schema)) {
    if (!def || typeof def !== 'object') continue;
    const type = String(def.type || '').toLowerCase();
    const label = String(def.label || name);
    const raw = inputs[name];
    const isMediaField = isMediaType(type);
    if (isMediaField) {
      mediaNames.push(`${name}（${label}）`);
      if (!isEmpty(raw)) hasMedia = true;
    }
    if (isEmpty(raw)) {
      if (def.required === true && def.default === undefined) missing.push(`${name}（${label}）`);
      continue;
    }
    const options = optionItems(def);
    if (options && options.length) {
      const want = String(raw).trim();
      const byValue = options.find((o) => o.value === want);
      const byLabel = byValue ? null : options.find((o) => o.label === want);
      const match = byValue || byLabel;
      if (!match) {
        return { ok: false, field: name, error: `参数 ${name}（${label}）取值无效：${String(raw).slice(0, 60)}（可选：${options.map(optionText).join(' / ')}）` };
      }
      if (match.value !== raw) {
        normalized.push({ field: name, from: raw, to: match.value });
        inputs[name] = match.value;
      }
      continue;
    }
    if (type === 'slider' || type === 'number') {
      const n = Number(raw);
      if (raw === '' || raw === null || !Number.isFinite(n)) {
        return { ok: false, field: name, error: `参数 ${name}（${label}）需为数字（收到 ${String(raw).slice(0, 40)}）` };
      }
      if (def.min !== undefined && n < Number(def.min)) return { ok: false, field: name, error: `参数 ${name}（${label}）不能小于 ${def.min}（收到 ${n}）` };
      if (def.max !== undefined && n > Number(def.max)) return { ok: false, field: name, error: `参数 ${name}（${label}）不能大于 ${def.max}（收到 ${n}）` };
      if (n !== raw) { normalized.push({ field: name, from: raw, to: n }); inputs[name] = n; }
      continue;
    }
    if (type === 'switch') {
      if (typeof raw !== 'boolean') return { ok: false, field: name, error: `参数 ${name}（${label}）需为布尔值 true / false` };
      continue;
    }
    if (type === 'images' || type === 'videos' || type === 'audios') {
      const arr = Array.isArray(raw) ? raw : [raw];
      const clean = arr.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
      if (!clean.length) { if (def.required === true) missing.push(`${name}（${label}）`); continue; }
      const minFiles = Number(def.minFiles || 0);
      const maxFiles = Number(def.maxFiles || 0);
      if (minFiles > 0 && clean.length < minFiles) return { ok: false, field: name, error: `参数 ${name}（${label}）至少需要 ${minFiles} 项（收到 ${clean.length} 项）` };
      if (maxFiles > 0 && clean.length > maxFiles) return { ok: false, field: name, error: `参数 ${name}（${label}）最多 ${maxFiles} 项（收到 ${clean.length} 项）` };
      if (!Array.isArray(raw)) normalized.push({ field: name, from: raw, to: clean });
      inputs[name] = clean;
      continue;
    }
    if (type === 'image' || type === 'video' || type === 'audio' || type === 'video_file' || type === 'image_file' || type === 'audio_file' || type === 'video_url' || type === 'audio_url') {
      const single = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw;
      const val = typeof single === 'string' ? single.trim() : '';
      if (!val) { if (def.required === true) missing.push(`${name}（${label}）`); continue; }
      if (val !== raw) { normalized.push({ field: name, from: raw, to: val }); inputs[name] = val; }
      continue;
    }
    if (typeof raw === 'string' && def.maxLength !== undefined && raw.length > Number(def.maxLength)) {
      return { ok: false, field: name, error: `参数 ${name}（${label}）超长（${raw.length} > ${def.maxLength} 字）` };
    }
  }
  if (missing.length) {
    return { ok: false, error: `缺少必填参数：${missing.join(' / ')}（直接传 inputs.<字段名>；单图/首图等主素材可省略并传 params.elementId，由插件自动绑定当前画布元素当前版本）`, missing: missing.map((m) => m.split('（')[0]) };
  }
  // Some schemas omit required:true on their media field (e.g. 图片放大工具/滤镜工具) even though a
  // media input is mandatory in practice. Never let a no-media preview pass and fail at submit time.
  if (mediaNames.length > 0 && !hasMedia) {
    return { ok: false, error: `缺少素材：该工具需要至少一个媒体输入（${mediaNames.join(' / ')}）；直接传 inputs.<字段名> 的 URL，或传 params.elementId 由插件自动绑定当前画布元素当前版本` };
  }
  return { ok: true, inputs, normalized };
}
