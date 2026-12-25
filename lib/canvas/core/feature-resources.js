/**
 * WebUI model/feature prompt resources that are not part of the general GET /tools listing but
 * are callable through /tools/:id, /tools/:id/estimate-cost and /tasks. The friendly aliases
 * mirror the WebUI composite-tool ids so callers can use stable names instead of platform UUIDs.
 */

export const VIDEO_ENHANCE_STANDARD_ID = 'pr-90ecd058';
export const VIDEO_ENHANCE_FAST_ID = 'pr-4d3d30a4';
export const VIDEO_SUBTITLE_REMOVE_ID = 'volcengine-video-subtitle-removal';
export const VIDEO_STORY_ANALYSIS_ID = 'pr-7133bb81';
export const VIDEO_STORY_SCRIPT_ID = 'pr-d74dd271';

export const FEATURE_PROMPT_RESOURCE_IDS = Object.freeze([
  VIDEO_ENHANCE_STANDARD_ID,
  VIDEO_ENHANCE_FAST_ID,
  VIDEO_SUBTITLE_REMOVE_ID,
  VIDEO_STORY_ANALYSIS_ID,
  VIDEO_STORY_SCRIPT_ID,
]);

export const VIDEO_SUBTITLE_REMOVE_STANDARD_MODEL = 'volcengine-aimediakit-erase-video-subtitle';
export const VIDEO_SUBTITLE_REMOVE_PRO_MODEL = 'volcengine-aimediakit-erase-video-subtitle-pro';

const FEATURE_TOOL_ALIASES = Object.freeze({
  'video-enhance': { id: VIDEO_ENHANCE_STANDARD_ID },
  'video-enhance-standard': { id: VIDEO_ENHANCE_STANDARD_ID },
  'video-enhance-fast': { id: VIDEO_ENHANCE_FAST_ID },
  'video-subtitle-remove': { id: VIDEO_SUBTITLE_REMOVE_ID, defaults: { model: VIDEO_SUBTITLE_REMOVE_STANDARD_MODEL } },
  'video-subtitle-remove-standard': { id: VIDEO_SUBTITLE_REMOVE_ID, defaults: { model: VIDEO_SUBTITLE_REMOVE_STANDARD_MODEL } },
  'video-subtitle-remove-pro': {
    id: VIDEO_SUBTITLE_REMOVE_ID,
    defaults: {
      model: VIDEO_SUBTITLE_REMOVE_PRO_MODEL,
      mode: 'Text',
      model_version: 'v5',
      output_encode_mode: 'Quality',
    },
  },
  'video-story-analysis': { id: VIDEO_STORY_ANALYSIS_ID },
  'video-story-script': { id: VIDEO_STORY_SCRIPT_ID },
  'video-story-generate': { id: VIDEO_STORY_SCRIPT_ID },
});

export function resolveFeatureResourceAlias(value) {
  const key = String(value ?? '').trim().toLowerCase();
  if (!key) return null;
  const hit = FEATURE_TOOL_ALIASES[key];
  return hit ? { ...hit, defaults: hit.defaults ? { ...hit.defaults } : undefined } : null;
}

/** True for the two video-story prompt resources (analysis + script generation). */
export function isVideoStoryFeatureId(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return key === VIDEO_STORY_ANALYSIS_ID
    || key === VIDEO_STORY_SCRIPT_ID
    || key === '7133bb81-9015-4be3-8a44-5f06ea8d6c55'
    || key === 'd74dd271-3282-4ed5-9fa8-531346209798';
}

/** Extra Chinese/English search keywords for tools(keyword=...) discoverability. */
export function featureResourceSearchKeywords(value) {
  const key = String(value ?? '').trim().toLowerCase();
  if (key === VIDEO_ENHANCE_STANDARD_ID || key === VIDEO_ENHANCE_FAST_ID) {
    return '视频高清 高清增强 画质增强 超分 视频增强 video-enhance video-enhance-fast upscale enhance';
  }
  if (key === VIDEO_SUBTITLE_REMOVE_ID || key.includes('video-subtitle-removal')) {
    return '视频去字幕 去字幕 字幕擦除 视频字幕清除 video-subtitle-remove erase subtitle';
  }
  if (key === VIDEO_STORY_ANALYSIS_ID) return '视频故事分析 视频解析 故事板 视频拆解 video-story-analysis video-analysis storyboard';
  if (key === VIDEO_STORY_SCRIPT_ID) return '视频故事生成 视频剧本 生成剧本 故事板 video-story-script video-story-generate video-storyboard storyboard';
  return '';
}

function isShowWhenVisible(def, values) {
  const cond = def?.showWhen;
  if (cond === undefined || cond === null) return true;
  if (Array.isArray(cond)) return cond.every((item) => isShowWhenVisible({ showWhen: item }, values));
  if (typeof cond !== 'object') return true;
  const actual = values?.[cond.field];
  const expected = cond.value;
  const op = String(cond.operator || 'equals');
  if (op === 'equals') return String(actual ?? '') === String(expected ?? '');
  if (op === 'not_equals' || op === 'neq') return String(actual ?? '') !== String(expected ?? '');
  if (op === 'in') return Array.isArray(expected) && expected.some((v) => String(v) === String(actual ?? ''));
  if (op === 'not_in') return Array.isArray(expected) && !expected.some((v) => String(v) === String(actual ?? ''));
  return true;
}

/**
 * WebUI video-enhance execution fills schema defaults for visible fields and removes fields hidden
 * by showWhen/clearWhenHidden (e.g. scene for professional, resolution_limit for preset mode).
 * The public schema row already carries these flags; mirror them so execution/estimate payloads
 * match WebUI instead of relying on backend defaults.
 */
export function normalizeVideoEnhanceVisibleInputs(tool, rawInputs) {
  const inputs = rawInputs && typeof rawInputs === 'object' && !Array.isArray(rawInputs) ? { ...rawInputs } : {};
  const schema = tool?.userInputSchema && typeof tool.userInputSchema === 'object' && !Array.isArray(tool.userInputSchema)
    ? tool.userInputSchema : {};
  const autoBound = new Set(['video_url', 'video_url_duration']);
  const entries = Object.entries(schema).filter(([, def]) => def && typeof def === 'object');
  // First pass: fill schema defaults (even for conditionally hidden fields; visibility is resolved after).
  for (const [name, def] of entries) {
    if (autoBound.has(name) || def.hidden === true) continue;
    const value = inputs[name];
    const empty = value === undefined || value === null || (typeof value === 'string' && !value.trim());
    if (empty && def.default !== undefined) inputs[name] = def.default;
  }
  // Second pass: remove non-visible fields (clearWhenHidden / hidden are never submitted by WebUI).
  for (const [name, def] of entries) {
    if (autoBound.has(name)) continue;
    const visible = def.hidden === true ? false : isShowWhenVisible(def, inputs);
    if (!visible) delete inputs[name];
  }
  return inputs;
}

/**
 * Identify the two structured story prompt resources. Analysis (视频解析) reads a video; script
 * (视频剧本) generates a storyboard from title/summary. Both return video-story rows, not a media file.
 */
export function detectVideoStoryMode(tool) {
  if (!tool || typeof tool !== 'object') return '';
  const ids = [tool.id, tool.slug, tool.modelName, tool.name].map((v) => String(v ?? '').trim());
  const lowered = ids.map((v) => v.toLowerCase());
  if (lowered.includes('video-analysis') || lowered.includes('视频解析') || ids.includes(VIDEO_STORY_ANALYSIS_ID)
    || ids.some((v) => v.toLowerCase() === '7133bb81-9015-4be3-8a44-5f06ea8d6c55')) return 'analyze';
  if (lowered.includes('video-storyboard') || lowered.includes('视频剧本') || ids.includes(VIDEO_STORY_SCRIPT_ID)
    || ids.some((v) => v.toLowerCase() === 'd74dd271-3282-4ed5-9fa8-531346209798')) return 'generate';
  return '';
}
