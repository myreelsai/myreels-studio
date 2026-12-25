/**
 * Pure tool-catalogue helpers shared by read (models/tools listing) and generate (run/tool).
 * No I/O: classification + resolution over the platform tool list.
 */
function normalizeKind(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'image' || v === 'video' || v === 'audio') return v;
  if (v === 'subtitle' || v === 'json' || v === 'element' || v === 'voice') return v;
  return '';
}

/**
 * Composite template tools expose a `model` select whose options carry outputType or requiresFiles
 * (e.g. utilities / Kling/Vidu). Ordinary generation models may also have an internal `model`
 * selector (文生图/图生图 variants) WITHOUT those fields — they are NOT templates.
 */
export function isTemplateTool(tool) {
  const options = tool?.userInputSchema?.model?.options;
  if (!Array.isArray(options) || options.length === 0) return false;
  return options.some((o) => o && (o.outputType || (Array.isArray(o.requiresFiles) && o.requiresFiles.length > 0)));
}

/** Kling/Vidu subject-creation templates return subject/element JSON with dedicated metadata; not generic media tools. */
export function isSubjectTemplateTool(tool) {
  const schema = tool?.userInputSchema && typeof tool.userInputSchema === 'object' ? tool.userInputSchema : {};
  const sub = String(tool?.displayConfig?.subCategory || '').toLowerCase();
  if (/kling_tool|vidu/.test(sub)) return true;
  return Boolean(schema.element_name && (schema.images || schema.image) && !schema.prompt);
}

export function selectedModelOption(tool, inputs = {}) {
  if (!isTemplateTool(tool)) return null;
  const schema = tool?.userInputSchema;
  const options = Array.isArray(schema?.model?.options) ? schema.model.options : [];
  if (!options.length) return null;
  const wanted = String(inputs?.model ?? schema?.model?.default ?? '').trim();
  return options.find((o) => String(o?.value ?? '') === wanted) || null;
}

/** Required media fields (requiresFiles) of the selected template model that are still empty. */
export function missingTemplateFiles(tool, inputs = {}) {
  const opt = selectedModelOption(tool, inputs);
  const requires = Array.isArray(opt?.requiresFiles) ? opt.requiresFiles : [];
  return requires.filter((f) => inputs?.[f] === undefined || inputs?.[f] === null || String(inputs[f]).trim() === '');
}

function inferSourceMediaType(inputs = {}) {
  const keys = Object.keys(inputs && typeof inputs === 'object' ? inputs : {});
  const has = (re) => keys.some((k) => re.test(k));
  if (has(/^(video_file|video|video_url|videos)$/i)) return 'video';
  if (has(/^(images?|image_file|image_url|source_image|reference_image)$/i)) return 'image';
  if (has(/^(audio_file|audio|audio_url|voice)$/i)) return 'audio';
  return '';
}

export function pickToolKind(tool) {
  const schema = tool?.userInputSchema && typeof tool.userInputSchema === 'object' && !Array.isArray(tool.userInputSchema) ? tool.userInputSchema : null;
  if (isSubjectTemplateTool(tool)) return 'other';
  const modelOptions = Array.isArray(schema?.model?.options) ? schema.model.options : [];
  const template = isTemplateTool(tool);
  if (template) {
    const outTypes = Array.from(new Set(modelOptions.map((o) => normalizeKind(o?.outputType)).filter(Boolean)));
    if (outTypes.length === 1 && ['image', 'video', 'audio'].includes(outTypes[0])) return outTypes[0];
    // Mixed output utilities / subject templates need inputs.model to decide; keep as template/other.
    return 'other';
  }
  const hasPrompt = !!(schema && Object.prototype.hasOwnProperty.call(schema, 'prompt'));
  const sub = String(tool?.displayConfig?.subCategory || '').toLowerCase();
  if (/video/.test(sub)) return 'video';
  if (/audio/.test(sub)) return 'audio';
  // R37: image_tool prompt resources (去水印/重绘/放大/扩展/滤镜/打光/高清化) also live under image_tool
  // and often lack a `prompt` field in their schema; classify them by subCategory / schema media fields.
  if (/image|图片|图像/.test(sub)) return 'image';
  const hay = [tool?.type, tool?.toolType, tool?.category, tool?.mediaType, tool?.taskType, tool?.serviceType, tool?.slug, tool?.name, Array.isArray(tool?.tags) ? tool.tags.join(' ') : '']
    .filter(Boolean).join(' ').toLowerCase();
  const schemaKeys = schema ? Object.keys(schema) : [];
  const hasSchemaField = (names) => schemaKeys.some((k) => names.includes(k));
  if (hasPrompt) {
    if (/video|视频|i2v|t2v/.test(hay)) return 'video';
    if (/audio|voice|music|tts|音频|音色|配音|音乐/.test(hay)) return 'audio';
    if (/image|img|图片|图像|绘画|生图|i2i|t2i/.test(hay)) return 'image';
    return 'image';
  }
  // Non-prompt prompt resources (e.g. image_tool utilities lacking displayConfig hints): infer from media fields.
  if (!template && hasSchemaField(['images', 'image', 'image_file', 'source_image', 'reference_image'])) return 'image';
  if (!template && hasSchemaField(['videos', 'video_file', 'video', 'video_url'])) return 'video';
  if (!template && hasSchemaField(['audios', 'audio_file', 'audio', 'audio_url'])) return 'audio';
  // Non-generation tools (analyzer, enhancer, segment, watermark, ...) lack a prompt field.
  return 'other';
}

/** Task type sent to generator (`image`/`video`/`audio`). Explicit taskType wins; templates use source media / option outputType. */
export function resolveToolTaskType(tool, inputs = {}, explicit) {
  const ex = String(explicit ?? '').trim().toLowerCase();
  if (ex) return ex;
  const kind = pickToolKind(tool);
  if (['image', 'video', 'audio'].includes(kind)) return kind;
  if (isTemplateTool(tool)) {
    const opt = selectedModelOption(tool, inputs);
    const source = inferSourceMediaType(inputs);
    if (source) return source;
    if (opt) {
      const out = normalizeKind(opt.outputType);
      if (['image', 'video', 'audio'].includes(out)) return out;
      if (out === 'subtitle' || out === 'json') return 'image';
    }
  }
  return kind || 'other';
}

/** Canvas element / result type written back by apply_result (`image`/`video`/`audio`/`subtitle`; subject json -> element). */
export function resolveToolOutputType(tool, inputs = {}, taskType) {
  if (isSubjectTemplateTool(tool)) return 'element';
  const kind = pickToolKind(tool);
  if (['image', 'video', 'audio'].includes(kind)) return kind;
  if (isTemplateTool(tool)) {
    const opt = selectedModelOption(tool, inputs);
    if (opt) {
      const out = normalizeKind(opt.outputType);
      if (['image', 'video', 'audio', 'subtitle'].includes(out)) return out;
      if (out === 'json') return 'element';
    }
  }
  const k = String(taskType ?? '').trim().toLowerCase();
  if (['image', 'video', 'audio', 'subtitle'].includes(k)) return k;
  return 'other';
}

export function resolveToolFromList(all, { toolId, slug, model } = {}) {
  const list = Array.isArray(all) ? all : [];
  const norm = (v) => String(v ?? '').trim();
  if (norm(toolId)) return list.find((t) => norm(t.id) === norm(toolId)) || list.find((t) => norm(t.slug) === norm(toolId)) || null;
  if (norm(slug)) return list.find((t) => norm(t.slug) === norm(slug)) || list.find((t) => norm(t.id) === norm(slug)) || null;
  if (norm(model)) {
    const m = norm(model);
    return list.find((t) => norm(t.id) === m || norm(t.slug) === m || norm(t.name) === m)
      || list.find((t) => norm(t.name).toLowerCase() === m.toLowerCase())
      || null;
  }
  return null;
}
