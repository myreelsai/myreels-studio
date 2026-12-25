/** Pure helpers for the structured video-story (故事板) canvas element. */

export const VIDEO_STORY_ELEMENT_TYPE = 'video-story';
export const VIDEO_STORY_DEFAULT_NAME = 'Video Story';
export const VIDEO_STORY_ANALYSIS_DEFAULT_NAME = 'Video Analysis';
export const VIDEO_STORY_DEFAULT_SIZE = Object.freeze({ width: 1280, height: 960 });
export const VIDEO_STORY_FRAME_FIELD = 'frameUrl';

const FRAME_SOURCE_FIELDS = [
  'frameUrl', 'frame_url', 'keyframeUrl', 'keyframe_url', 'keyFrameUrl', 'key_frame_url',
  'keyframe', 'key_frame', 'thumbnailUrl', 'thumbnail_url', 'previewImageUrl',
  'preview_image_url', 'imageUrl', 'image_url', 'url',
];

export const VIDEO_STORY_TABLE_COLUMNS = [
  ['record_type', 140], ['shot_number', 140], ['start_time', 140], ['end_time', 140], ['duration', 140],
  ['subject', 260], ['scene_environment', 260], ['visual_description', 280], ['content', 280],
  ['shot_size', 180], ['composition', 260], ['lens', 180], ['camera_angle', 160], ['camera_height', 180],
  ['camera_movement', 170], ['motion_intensity', 180], ['pace', 180], ['focal_depth', 180],
  ['lighting', 240], ['audio_music', 240], ['audio_voice', 240], ['continuity_notes', 260],
  ['transition_hint', 180], ['negative_prompt', 260], ['visual_keywords', 260],
  ['image_generation_prompt', 320], ['video_motion_prompt', 320], [VIDEO_STORY_FRAME_FIELD, 280],
].map(([field, width], index) => ({ field, label: field, width, index }));

export const VIDEO_STORY_INPUT_MODES = new Set(['single', 'first_frame', 'first_last_frame', 'multi_reference']);

function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
function text(value) { return typeof value === 'string' ? value.trim() : ''; }
function finiteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}
function parseJson(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (!t || !/^[\[{]/.test(t) || t.length > 4_000_000) return value;
  try { return JSON.parse(t); } catch { return value; }
}

function normalizeInputMode(value) {
  if (typeof value !== 'string') return undefined;
  const mode = value.trim().replace(/-/g, '_');
  return VIDEO_STORY_INPUT_MODES.has(mode) ? mode : undefined;
}

export function normalizeDisplayName(value, defaultName = VIDEO_STORY_DEFAULT_NAME) {
  const raw = text(value);
  if (!raw) return defaultName;
  // Same rule as WebUI normalizeVideoStoryDisplayName: only rewrite the generic "Video Story"
  // placeholder when a more specific default (e.g. Video Analysis) is requested. Explicit
  // "Video Analysis" / "Video Story" values are otherwise preserved.
  return defaultName !== VIDEO_STORY_DEFAULT_NAME && raw === VIDEO_STORY_DEFAULT_NAME ? defaultName : raw;
}

function normalizeOptionalDisplayName(value, defaultName = VIDEO_STORY_DEFAULT_NAME) {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim();
  if (!raw) return undefined;
  return normalizeDisplayName(raw, defaultName);
}

function frameUrlOf(row) {
  for (const field of FRAME_SOURCE_FIELDS) {
    const value = text(row?.[field]);
    if (/^https?:\/\//i.test(value) || /^data:image\//i.test(value) || /^blob:/i.test(value)) return value;
  }
  return '';
}

export function normalizeVideoStoryRow(row) {
  if (!isRecord(row)) return null;
  const frameUrl = frameUrlOf(row);
  if (!frameUrl || row[VIDEO_STORY_FRAME_FIELD] === frameUrl) return { ...row };
  return { ...row, [VIDEO_STORY_FRAME_FIELD]: frameUrl };
}

function normalizeColumns(columns, rows) {
  const inputByField = new Map();
  if (Array.isArray(columns)) {
    for (const col of columns) {
      if (!isRecord(col)) continue;
      const field = text(col.field);
      if (!field) continue;
      inputByField.set(field, { description: text(col.description) || undefined, width: finiteNumber(col.width) });
    }
  }
  const hasFrame = rows.some((row) => Object.prototype.hasOwnProperty.call(row, VIDEO_STORY_FRAME_FIELD)
    && row[VIDEO_STORY_FRAME_FIELD] !== null && row[VIDEO_STORY_FRAME_FIELD] !== undefined
    && (typeof row[VIDEO_STORY_FRAME_FIELD] !== 'string' || row[VIDEO_STORY_FRAME_FIELD].trim() !== ''));
  return VIDEO_STORY_TABLE_COLUMNS
    .filter((col) => col.field !== VIDEO_STORY_FRAME_FIELD || hasFrame)
    .map((col) => {
      const input = inputByField.get(col.field);
      return {
        field: col.field, label: col.field, index: col.index,
        ...(input?.description ? { description: input.description } : {}),
        width: input?.width || col.width,
      };
    });
}

function normalizeInputSlots(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((slot, index) => {
    const id = text(slot.id) || `story-input-${index + 1}`;
    const label = text(slot.label) || text(slot.fileName) || text(slot.canvasElementId) || `Input ${index + 1}`;
    return {
      ...slot, id, label,
      kind: text(slot.kind) || 'canvas_element',
      source: text(slot.source) || 'canvas_element',
      enabled: slot.enabled !== false,
    };
  });
}

function unwrapStoryData(payload) {
  const root = parseJson(payload);
  if (Array.isArray(root)) return { data: { rows: root }, root: null };
  if (!isRecord(root)) return null;
  let data = root;
  if (isRecord(root.videoStory)) data = root.videoStory;
  else if (isRecord(root.data)) data = root.data;
  else if (isRecord(root.storyboard)) data = root.storyboard;
  if (isRecord(data.videoStory)) data = data.videoStory;
  if (isRecord(data.data) && !Array.isArray(data.rows)) data = data.data;
  const rowsSource = Array.isArray(data.rows) ? data.rows
    : Array.isArray(data.shots) ? data.shots
      : Array.isArray(data.storyboard?.rows) ? data.storyboard.rows
        : Array.isArray(data.story?.rows) ? data.story.rows
          : null;
  if (!rowsSource) return null;
  const base = isRecord(data.storyboard) ? { ...data.storyboard, ...data, rows: rowsSource }
    : isRecord(data.story) ? { ...data.story, ...data, rows: rowsSource }
      : { ...data, rows: rowsSource };
  return { data: base, root };
}

function normalizeFromData(data, root, { defaultName = VIDEO_STORY_DEFAULT_NAME } = {}) {
  const rows = data.rows.filter(isRecord).map(normalizeVideoStoryRow);
  if (!rows.length) return null;
  const inputMode = normalizeInputMode(data.inputMode ?? data.videoStoryMode ?? root?.inputMode ?? root?.videoStoryMode);
  const storyTitle = normalizeOptionalDisplayName(data.storyTitle ?? data.title, defaultName);
  const name = normalizeDisplayName(data.name ?? storyTitle, defaultName);
  return {
    type: 'video-story',
    name,
    rows,
    shotColumns: normalizeColumns(data.shotColumns ?? root?.shotColumns, rows),
    ...(text(data.sourceVideoNodeId) ? { sourceVideoNodeId: text(data.sourceVideoNodeId) } : {}),
    ...(text(data.action) ? { action: text(data.action) } : {}),
    ...(finiteNumber(data.nodeWidth) !== undefined ? { nodeWidth: finiteNumber(data.nodeWidth) } : {}),
    ...(finiteNumber(data.nodeHeight) !== undefined ? { nodeHeight: finiteNumber(data.nodeHeight) } : {}),
    ...(storyTitle ? { storyTitle } : {}),
    ...(typeof data.storySummary === 'string' ? { storySummary: data.storySummary } : {}),
    ...(typeof data.style === 'string' ? { style: data.style } : {}),
    ...(finiteNumber(data.targetDurationSeconds) !== undefined ? { targetDurationSeconds: finiteNumber(data.targetDurationSeconds) } : {}),
    storyInputSlots: normalizeInputSlots(data.storyInputSlots ?? root?.storyInputSlots),
    collapsed: data.collapsed === true || root?.collapsed === true,
    ...(finiteNumber(data.expandedNodeHeight ?? root?.expandedNodeHeight) !== undefined ? { expandedNodeHeight: finiteNumber(data.expandedNodeHeight ?? root?.expandedNodeHeight) } : {}),
    ...(inputMode ? { inputMode, videoStoryMode: inputMode } : {}),
    raw: root || data,
  };
}

/** Normalize a direct story payload or a task payload (structuredResult/resultData/task_result nested). */
export function normalizeVideoStoryPayload(payload, options = {}) {
  const direct = unwrapStoryData(payload);
  if (direct) return normalizeFromData(direct.data, direct.root, options);
  const parsed = parseJson(payload);
  if (!isRecord(parsed)) return null;
  for (const key of ['structuredResult', 'resultData', 'result_data', 'task_result']) {
    if (parsed[key] === undefined || parsed[key] === null) continue;
    const nested = normalizeVideoStoryPayload(parsed[key], options);
    if (nested) return nested;
  }
  const result = normalizeFromData(parsed, parsed, options);
  return result;
}

/** Search raw external/detail task payloads for the structured storyboard result. */
export function extractVideoStoryResult(rawPayloads = [], options = {}) {
  const roots = (Array.isArray(rawPayloads) ? rawPayloads : [rawPayloads]).map(parseJson).filter(Boolean);
  const seen = new Set();
  const directCandidates = [];
  const visit = (value, depth = 0, allowArray = false) => {
    if (depth > 10 || value === null || value === undefined) return;
    const parsedValue = parseJson(value);
    if (typeof parsedValue !== 'object' || parsedValue === null) return;
    if (seen.has(parsedValue)) return;
    seen.add(parsedValue);
    if (Array.isArray(parsedValue)) {
      if (allowArray && parsedValue.length && parsedValue.every(isRecord)) directCandidates.push(parsedValue);
      parsedValue.forEach((item) => visit(item, depth + 1, false));
      return;
    }
    if (!isRecord(parsedValue)) return;
    for (const key of ['structuredResult', 'resultData', 'result_data', 'task_result']) {
      if (parsedValue[key] === undefined || parsedValue[key] === null) continue;
      const candidate = parseJson(parsedValue[key]);
      directCandidates.unshift(candidate);
      visit(candidate, depth + 1, true);
    }
    if (Array.isArray(parsedValue.rows) || parsedValue.videoStory) directCandidates.push(parsedValue);
    for (const key of ['data', 'messageData', 'payload', 'webhookResponse', 'responseBody', 'result', 'output']) {
      if (parsedValue[key] !== undefined) visit(parsedValue[key], depth + 1, false);
    }
  };
  for (const root of roots) visit(root, 0, Array.isArray(root));
  for (const candidate of directCandidates) {
    const story = normalizeVideoStoryPayload(candidate, options);
    if (story) return story;
  }
  return null;
}

export function createPendingVideoStoryData({
  mode = 'analyze', outputLanguage = 'en', sourceVideoNodeId = '', storyTitle = '', storySummary = '', style = '',
  targetDurationSeconds, inputType, traceId, rawInputs,
} = {}) {
  const defaultName = mode === 'analyze' ? VIDEO_STORY_ANALYSIS_DEFAULT_NAME : VIDEO_STORY_DEFAULT_NAME;
  const title = text(storyTitle) || defaultName;
  return {
    type: 'video-story',
    name: normalizeDisplayName(title, defaultName),
    rows: [],
    shotColumns: VIDEO_STORY_TABLE_COLUMNS,
    ...(sourceVideoNodeId ? { sourceVideoNodeId: String(sourceVideoNodeId) } : {}),
    action: 'video_story_resource',
    storyTitle: title,
    ...(storySummary ? { storySummary } : {}),
    ...(style ? { style } : {}),
    ...(finiteNumber(targetDurationSeconds) !== undefined ? { targetDurationSeconds: finiteNumber(targetDurationSeconds) } : {}),
    storyInputSlots: [],
    collapsed: false,
    raw: {
      output_language: outputLanguage || 'en',
      ...(inputType ? { input_type: inputType } : {}),
      ...(traceId ? { job_id: traceId } : {}),
      ...(sourceVideoNodeId ? { source_video_node_id: String(sourceVideoNodeId) } : {}),
      ...(rawInputs && typeof rawInputs === 'object' ? { inputs: rawInputs } : {}),
    },
  };
}

export function buildVideoStorySourceConnector({ sourceElementId, storyElementId, zIndex = 0 } = {}) {
  if (!sourceElementId || !storyElementId) return null;
  return {
    id: `connector_${sourceElementId}_to_${storyElementId}`,
    type: 'connector',
    connectorType: 'curved-arrow',
    startElementId: String(sourceElementId),
    endElementId: String(storyElementId),
    label: '',
    lineColor: '#06b6d4',
    lineWidth: 3,
    position: { x: 0, y: 0 },
    size: { width: 0, height: 0 },
    rotation: 0,
    zIndex: Math.max(0, Number(zIndex) || 0),
  };
}

export function formatVideoStoryCellValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}

function csvCell(value) {
  const valueText = formatVideoStoryCellValue(value);
  return /[",\n\r]/.test(valueText) ? `"${valueText.replace(/"/g, '""')}"` : valueText;
}

export function buildVideoStoryCsv(story) {
  if (!story || !Array.isArray(story.rows)) return '';
  const rows = story.rows.filter(isRecord).map(normalizeVideoStoryRow);
  const columns = normalizeColumns(story.shotColumns, rows);
  const lines = [
    columns.map((col) => csvCell(col.label || col.field)).join(','),
    ...rows.map((row) => columns.map((col) => csvCell(row?.[col.field])).join(',')),
  ];
  return `\uFEFF${lines.join('\n')}`;
}

export function videoStoryCsvFileName(story, fallback = 'video-story') {
  const rawName = text(story?.storyTitle) || text(story?.name) || fallback || 'video-story';
  const baseName = rawName.trim().replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, '_') || 'video-story';
  return `${baseName}.csv`;
}

export function getVideoStoryRowGenerationPrompt(row, kind = 'image') {
  if (!isRecord(row)) return '';
  return text(row[kind === 'video' ? 'video_motion_prompt' : 'image_generation_prompt']);
}

function appendPromptLine(lines, label, value) {
  const valueText = formatVideoStoryCellValue(value).trim();
  if (valueText) lines.push(`${label}: ${valueText}`);
}

const ROW_IMAGE_PROMPT_FIELDS = [
  ['Shot', 'shot_number'], ['Subject', 'subject'], ['Scene', 'scene_environment'],
  ['Visual', 'visual_description'], ['Action', 'content'], ['Shot Size', 'shot_size'],
  ['Composition', 'composition'], ['Lens', 'lens'], ['Camera Angle', 'camera_angle'],
  ['Camera Height', 'camera_height'], ['Focal Depth', 'focal_depth'], ['Lighting', 'lighting'],
  ['Style Keywords', 'visual_keywords'],
];
const ROW_VIDEO_PROMPT_FIELDS = [
  ['Shot', 'shot_number'], ['Start Time', 'start_time'], ['End Time', 'end_time'], ['Duration', 'duration'],
  ['Subject', 'subject'], ['Scene', 'scene_environment'], ['Visual', 'visual_description'], ['Action', 'content'],
  ['Shot Size', 'shot_size'], ['Composition', 'composition'], ['Lens', 'lens'], ['Camera Angle', 'camera_angle'],
  ['Camera Height', 'camera_height'], ['Camera Movement', 'camera_movement'], ['Motion Intensity', 'motion_intensity'],
  ['Pace', 'pace'], ['Focal Depth', 'focal_depth'], ['Lighting', 'lighting'], ['Continuity', 'continuity_notes'],
  ['Transition', 'transition_hint'], ['Visual Keywords', 'visual_keywords'], ['Audio / Music', 'audio_music'],
  ['Audio / Voice', 'audio_voice'],
];
const MERGED_VIDEO_PROMPT_FIELDS = [
  ['Subject', 'subject'], ['Scene', 'scene_environment'], ['Visual', 'visual_description'], ['Action', 'content'],
  ['Shot Size', 'shot_size'], ['Composition', 'composition'], ['Lens', 'lens'], ['Camera Angle', 'camera_angle'],
  ['Camera Height', 'camera_height'], ['Camera Movement', 'camera_movement'], ['Motion Intensity', 'motion_intensity'],
  ['Pace', 'pace'], ['Focal Depth', 'focal_depth'], ['Lighting', 'lighting'], ['Audio / Music', 'audio_music'],
  ['Audio / Voice', 'audio_voice'], ['Continuity', 'continuity_notes'], ['Transition', 'transition_hint'],
  ['Visual Keywords', 'visual_keywords'], ['Motion Prompt', 'video_motion_prompt'],
];

/** WebUI-equivalent full per-row generation prompt: raw prompt + style + row detail lines. */
export function buildVideoStoryRowGenerationPrompt(story, row, kind = 'image') {
  if (!isRecord(row)) return '';
  const rawPrompt = getVideoStoryRowGenerationPrompt(row, kind);
  if (!rawPrompt) return '';
  const detailLines = [];
  appendPromptLine(detailLines, 'Style', story?.style);
  for (const [label, field] of (kind === 'video' ? ROW_VIDEO_PROMPT_FIELDS : ROW_IMAGE_PROMPT_FIELDS)) {
    appendPromptLine(detailLines, label, row[field]);
  }
  if (!detailLines.length) return rawPrompt;
  return [
    rawPrompt,
    '',
    kind === 'video' ? 'Video generation details:' : 'Image generation details:',
    ...detailLines,
  ].join('\n');
}

function parseStoryNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const valueText = formatVideoStoryCellValue(value).trim();
  if (!valueText) return null;
  const match = valueText.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const numberValue = Number(match[0]);
  return Number.isFinite(numberValue) ? numberValue : null;
}

export function getVideoStoryRowDurationSeconds(row) {
  if (!isRecord(row)) return null;
  const direct = parseStoryNumber(row.duration);
  if (direct !== null && direct > 0) return direct;
  const start = parseStoryNumber(row.start_time);
  const end = parseStoryNumber(row.end_time);
  if (start === null || end === null || start < 0 || end <= start) return null;
  return end - start;
}

function normalizeAspectRatio(value) {
  const valueText = formatVideoStoryCellValue(value).trim();
  if (!valueText) return '';
  const match = valueText.match(/(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)/i);
  return match ? `${match[1]}:${match[2]}` : '';
}

function getRowAspectRatio(row, kind) {
  return normalizeAspectRatio(row.aspect_ratio ?? row.aspectRatio ?? row.ratio)
    || normalizeAspectRatio(getVideoStoryRowGenerationPrompt(row, kind));
}

/** WebUI-equivalent model inputs for generating an image/video from one storyboard row. */
export function buildVideoStoryRowGenerationInputs(story, row, kind = 'image') {
  if (!isRecord(row)) return {};
  const inputs = { prompt: buildVideoStoryRowGenerationPrompt(story, row, kind) };
  const setInput = (field, value) => {
    const valueText = formatVideoStoryCellValue(value).trim();
    if (valueText) inputs[field] = valueText;
  };
  setInput('negative_prompt', row.negative_prompt);
  setInput('style', story?.style);
  const aspectRatio = getRowAspectRatio(row, kind);
  if (aspectRatio) inputs.aspect_ratio = aspectRatio;
  if (kind === 'image') {
    setInput('visual_keywords', row.visual_keywords);
    return inputs;
  }
  const duration = getVideoStoryRowDurationSeconds(row);
  if (duration !== null) inputs.duration = duration;
  setInput('camera_movement', row.camera_movement);
  setInput('motion_intensity', row.motion_intensity);
  setInput('pace', row.pace);
  setInput('audio_voice', row.audio_voice);
  setInput('element_voice_id', row.element_voice_id);
  return inputs;
}

export function getVideoStoryRowFrameUrl(row) {
  if (!isRecord(row)) return undefined;
  const value = text(row[VIDEO_STORY_FRAME_FIELD]);
  return /^https?:\/\//i.test(value) || /^data:image\//i.test(value) || /^blob:/i.test(value) ? value : undefined;
}

export function getVideoStoryRowGenerationSource(story, rowIndex, kind = 'image') {
  const rawRow = Array.isArray(story?.rows) ? story.rows[rowIndex] : undefined;
  const row = isRecord(rawRow) ? normalizeVideoStoryRow(rawRow) : undefined;
  if (!isRecord(row)) return null;
  const rawPrompt = getVideoStoryRowGenerationPrompt(row, kind);
  if (!rawPrompt) return null;
  return {
    kind,
    rowIndex,
    row,
    prompt: buildVideoStoryRowGenerationPrompt(story, row, kind),
    inputs: buildVideoStoryRowGenerationInputs(story, row, kind),
    ...(getVideoStoryRowFrameUrl(row) ? { frameUrl: getVideoStoryRowFrameUrl(row) } : {}),
  };
}

export function getVideoStoryRowGenerationSources(story, kind = 'image') {
  const rows = Array.isArray(story?.rows) ? story.rows : [];
  return rows.map((_, rowIndex) => getVideoStoryRowGenerationSource(story, rowIndex, kind)).filter(Boolean);
}

/** WebUI-equivalent merged prompt for generating one continuous video from the shot list. */
export function buildVideoStoryMergedVideoPrompt(story) {
  const rows = Array.isArray(story?.rows) ? story.rows.filter(isRecord) : [];
  if (!rows.length) return '';
  const lines = [];
  appendPromptLine(lines, 'Title', story?.storyTitle || story?.name);
  appendPromptLine(lines, 'Summary', story?.storySummary);
  appendPromptLine(lines, 'Style', story?.style);
  appendPromptLine(lines, 'Target Duration', story?.targetDurationSeconds);
  if (lines.length) lines.push('');
  lines.push('Global Direction:');
  lines.push('Create one continuous cinematic video based on the shot list below. Keep character identity, environment continuity, lighting style, pacing, and transitions consistent across all shots.');
  rows.forEach((row, index) => {
    const shotNumber = formatVideoStoryCellValue(row.shot_number).trim() || String(index + 1);
    const startTime = formatVideoStoryCellValue(row.start_time).trim();
    const endTime = formatVideoStoryCellValue(row.end_time).trim();
    const duration = formatVideoStoryCellValue(row.duration).trim();
    const heading = [`Shot ${shotNumber}`];
    if (startTime || endTime) heading.push(`${startTime || '?'}s-${endTime || '?'}s`);
    if (duration) heading.push(`Duration: ${duration}s`);
    lines.push('', heading.join(' | '));
    for (const [label, field] of MERGED_VIDEO_PROMPT_FIELDS) appendPromptLine(lines, label, row[field]);
  });
  const negatives = [...new Set(rows.map((row) => formatVideoStoryCellValue(row.negative_prompt).trim()).filter(Boolean))];
  if (negatives.length) lines.push('', `Negative Prompt: ${negatives.join('; ')}`);
  return lines.join('\n').trim();
}
