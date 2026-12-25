/**
 * Structured settings for the canvas "图片打光工具" (pr-477ed52c).
 *
 * Mirrors the WebUI lighting panel (beautyai-webui:
 * src/components/canvas/utils/imageLightingPrompt.ts) so the agent tool accepts the same
 * high-level parameters as the WebUI (mainLight / brightness / color / rimLight / ...)
 * and compiles them into the platform tool's only prompt field `prompt1`.
 *
 * The option lists / defaults / labels / presets come from the runtime lighting spec
 * (see lighting-spec.js: WebUI source when available, else a builtin snapshot).
 * Pure functions only (no I/O), safe to unit-test.
 */
import { BUILTIN_LIGHTING_SPEC } from './lighting-spec.js';

export const LIGHTING_TOOL_ID = '477ed52c-26d2-418b-be63-3e04c55eb24f';
export const LIGHTING_TOOL_SLUG = 'pr-477ed52c';
export const IMAGE_LIGHTING_PROMPT_MAX_LENGTH = 2000;

const FRONT_VIEW_DEPTH_POINT = { x: 0.5, y: 0.52 };

const VIEW_MODE_PROMPTS = {
  perspective:
    'Apply a 2.5D perspective-aware pass with depth-consistent highlights, shadow direction, distance falloff, and ambient bounce.',
  front:
    'Apply a front-facing 2.5D pass while keeping the original camera angle stable and flat.',
};

/** Structured keys accepted inside `inputs.lighting` (and directly at the top level of `inputs`). */
export const LIGHTING_FIELD_NAMES = ['viewMode', 'scope', 'smartMode', 'brightness', 'color', 'mainLight', 'mainLightPosition', 'rimLight'];

const resolveSpec = (spec) => (spec && typeof spec === 'object' && spec.defaults && Array.isArray(spec.sources) && spec.presets ? spec : BUILTIN_LIGHTING_SPEC);

const normalizeHexColor = (value, fallback) => {
  const trimmed = String(value ?? '').trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    const [, r, g, b] = trimmed.toLowerCase();
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return fallback;
};

const clampBrightness = (value, spec) => {
  const { min, max } = spec.brightness;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return spec.defaults.brightness;
  return Math.min(max, Math.max(min, Math.round(numeric)));
};

const pickPoint = (v) => {
  const x = Number(v?.x);
  const y = Number(v?.y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
};

const normalizeLightPoint = (value) => {
  if (!value || typeof value !== 'object') return null;
  const x = Number(value.x);
  const y = Number(value.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
};

const defaultLightPoint = (spec, mainLight, viewMode) => (
  pickPoint(spec.presets?.[viewMode]?.[mainLight]) || pickPoint(spec.defaults.mainLightPosition) || { x: 0.5, y: 0.5 }
);

/** Lenient normalization (same fallbacks as the WebUI util). */
export function normalizeLightingSettings(settings, spec) {
  const sp = resolveSpec(spec);
  const source = settings && typeof settings === 'object' ? settings : {};
  const viewValues = sp.viewModes.map((v) => v.value);
  const sourceValues = sp.sources.map((s) => s.value);
  const viewMode = viewValues.includes(source.viewMode) ? source.viewMode : sp.defaults.viewMode;
  const mainLight = sourceValues.includes(source.mainLight) ? source.mainLight : sp.defaults.mainLight;
  const mainLightPosition = normalizeLightPoint(source.mainLightPosition) || defaultLightPoint(sp, mainLight, viewMode);
  return {
    viewMode,
    scope: 'global',
    smartMode: typeof source.smartMode === 'boolean' ? source.smartMode : sp.defaults.smartMode,
    brightness: clampBrightness(source.brightness, sp),
    color: normalizeHexColor(source.color, sp.defaults.color),
    mainLight,
    mainLightPosition,
    rimLight: typeof source.rimLight === 'boolean' ? source.rimLight : sp.defaults.rimLight,
  };
}

function describeColor(hexColor) {
  const hex = normalizeHexColor(hexColor, '#874848');
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const warmth = r - b;
  const saturation = max === 0 ? 0 : (max - min) / max;
  if (saturation < 0.08) return `neutral white light (${hex}, RGB ${r}, ${g}, ${b})`;
  if (warmth > 35) return `warm light (${hex}, RGB ${r}, ${g}, ${b})`;
  if (warmth < -35) return `cool light (${hex}, RGB ${r}, ${g}, ${b})`;
  if (g > r && g > b) return `green light (${hex}, RGB ${r}, ${g}, ${b})`;
  if (r > g && b > g) return `magenta light (${hex}, RGB ${r}, ${g}, ${b})`;
  return `colored light (${hex}, RGB ${r}, ${g}, ${b})`;
}

function getColorMood(hexColor) {
  const hex = normalizeHexColor(hexColor, '#874848');
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const saturation = max === 0 ? 0 : (max - min) / max;
  if (saturation < 0.08) return 'neutral';
  if (r - b > 35) return 'warm';
  if (b - r > 35) return 'cool';
  return 'contrast';
}

function describeLightColorCategory(hexColor) {
  const mood = getColorMood(hexColor);
  const detail = describeColor(hexColor);
  if (mood === 'warm') return { label: 'warm light', detail, mood };
  if (mood === 'cool') return { label: 'cool light', detail, mood };
  if (mood === 'contrast') return { label: 'contrast-color light', detail, mood };
  return { label: 'neutral white light', detail, mood };
}

function getMarkerHorizontalSide(point, fallback) {
  if (point.x < 0.38) return 'left';
  if (point.x > 0.62) return 'right';
  return fallback === 'left' || fallback === 'right' ? fallback : 'center';
}

function getMarkerVerticalSide(point) {
  if (point.y < 0.36) return 'upper';
  if (point.y > 0.64) return 'lower';
  return 'middle';
}

function getMarkerSideDescription(point, source) {
  const horizontalSide = getMarkerHorizontalSide(point, source);
  const verticalSide = getMarkerVerticalSide(point);
  const horizontal = horizontalSide === 'left' ? 'left side of the image plane' : horizontalSide === 'right' ? 'right side of the image plane' : 'near the image-plane center line';
  const vertical = verticalSide === 'upper' ? 'upper area' : verticalSide === 'lower' ? 'lower area' : 'mid-height area';
  const mirrorWarning = horizontalSide === 'left'
    ? 'Do not mirror this into a right-side light.'
    : horizontalSide === 'right'
      ? 'Do not mirror this into a left-side light.'
      : 'Keep this centered projection; do not shift it to either side.';
  const lightEntry = horizontalSide === 'center'
    ? 'Treat the marker offset as the light-origin vector, not as the shadow direction.'
    : `Treat the ${horizontalSide} side marker as the light origin vector: highlights and beam entry start from the same side and height; shadows fall opposite.`;
  return { horizontal, vertical, mirrorWarning, lightEntry };
}

function getLightPositionCategory(source, point) {
  const x = Number(point.x.toFixed(2));
  const y = Number(point.y.toFixed(2));
  const xOffset = Number((point.x - 0.5).toFixed(2));
  const yOffset = Number((point.y - 0.5).toFixed(2));
  const markerSide = getMarkerSideDescription(point, source);
  const manualDetail = ` Marker: x=${x}, y=${y}, offset x=${xOffset}, y=${yOffset}; ${markerSide.vertical}, ${markerSide.horizontal}. Match this marker direction. ${markerSide.lightEntry} ${markerSide.mirrorWarning}`;

  if (source === 'front') {
    return {
      label: 'frontal lighting',
      detail: `Light source direction: from the image-plane normal in front of the picture surface, aimed into the subject, with visible projection matching the marker side.${manualDetail}`,
    };
  }
  if (source === 'back') {
    return {
      label: 'backlighting',
      detail: `Light source direction: from the image-plane normal behind the picture surface, aimed forward through the subject, with visible projection matching the marker side.${manualDetail}`,
    };
  }
  if (source === 'top') {
    return {
      label: 'top lighting',
      detail: `Light source direction: from above the image plane, producing top-down highlights and shadows.${manualDetail}`,
    };
  }
  if (source === 'bottom') {
    return {
      label: 'bottom lighting',
      detail: `Light source direction: from below the image plane, producing low-angle highlights and upward shadows.${manualDetail}`,
    };
  }
  if (source === 'left') {
    const edge = getMarkerHorizontalSide(point, source);
    const edgeText = edge === 'right' ? 'right' : 'left';
    return {
      label: 'angled side lighting',
      detail: `Light source direction: from the tilted picture-plane ${edgeText} edge, aligned with the current image angle.${manualDetail}`,
    };
  }
  const edge = getMarkerHorizontalSide(point, source);
  const edgeText = edge === 'left' ? 'left' : 'right';
  return {
    label: 'angled side lighting',
    detail: `Light source direction: from the tilted picture-plane ${edgeText} edge, aligned with the current image angle.${manualDetail}`,
  };
}

function getLightQualityCategory(brightness) {
  return brightness >= 82
    ? {
        label: 'soft light with crisp specular accents',
        detail: 'Use mostly soft light with broad gradients plus controlled crisp specular accents where materials require them.',
      }
    : {
        label: 'soft light',
        detail: 'Use broad soft light, smooth highlight rolloff, feathered shadows, and no harsh flash.',
      };
}

function getLightRatioCategory(brightness) {
  return brightness < 45
    ? {
        label: 'low contrast',
        detail: 'Use a low light ratio with gentle separation, open shadows, and visible midtone detail.',
      }
    : {
        label: 'high contrast',
        detail: 'Use a high light ratio with strong light-shadow separation while retaining highlight and shadow detail.',
      };
}

function getLightingStyleCategory(colorMood, rimLight) {
  const rimLabel = rimLight ? ', rim light' : '';
  const rimDetail = rimLight ? ' Include a subtle rim light tracing the subject contour without creating a cutout edge.' : '';
  if (colorMood === 'warm') {
    return {
      label: `warm atmosphere with volumetric light beams${rimLabel}`,
      detail: `Create a warm, cinematic atmosphere with subtle volumetric light beams, gentle bloom, glow, and light haze.${rimDetail}`,
    };
  }
  if (colorMood === 'cool') {
    return {
      label: `calm cool cinematic atmosphere with volumetric light beams${rimLabel}`,
      detail: `Create a calm, cool cinematic atmosphere with restrained volumetric light beams, soft bloom, and slight haze.${rimDetail}`,
    };
  }
  if (colorMood === 'contrast') {
    return {
      label: `dreamlike contrast-color atmosphere with glow${rimLabel}`,
      detail: `Create a dreamlike contrast-color effect with subtle volumetric beams, controlled glow, and atmospheric haze.${rimDetail}`,
    };
  }
  return {
    label: `natural cinematic atmosphere with subtle volumetric light beams${rimLabel}`,
    detail: `Create a natural cinematic atmosphere with subtle volumetric light beams, soft bloom, and minimal haze.${rimDetail}`,
  };
}

function describeBrightness(brightness) {
  if (brightness <= 20) return 'very low intensity';
  if (brightness <= 40) return 'low intensity';
  if (brightness <= 60) return 'medium intensity';
  if (brightness <= 80) return 'high intensity';
  return 'very high intensity';
}

function describeLightPosition(point, source, viewMode) {
  if (source === 'front' && viewMode === 'front') {
    return 'Place the virtual light source on the picture-plane normal at the center of the image, in front of the image surface.';
  }
  if (source === 'back' && viewMode === 'front') {
    return 'Place the virtual light source on the picture-plane normal at the center of the image, behind the image surface.';
  }
  if (source === 'front') return 'Keep this as a front depth-axis light; the marker is its picture-plane projection.';
  if (source === 'back') return 'Keep this as a rear depth-axis light; the marker is its picture-plane projection.';
  if (source === 'left' && viewMode === 'perspective') {
    const edge = getMarkerHorizontalSide(point, source);
    const edgeText = edge === 'right' ? 'right' : 'left';
    const opposite = edgeText === 'right' ? 'left' : 'right';
    return `Place the virtual light source at the ${edgeText}-edge projection of the tilted picture plane; do not render it as coming from the ${opposite} edge.`;
  }
  if (source === 'right' && viewMode === 'perspective') {
    const edge = getMarkerHorizontalSide(point, source);
    const edgeText = edge === 'left' ? 'left' : 'right';
    const opposite = edgeText === 'right' ? 'left' : 'right';
    return `Place the virtual light source at the ${edgeText}-edge projection of the tilted picture plane; do not render it as coming from the ${opposite} edge.`;
  }
  const x = Number(point.x.toFixed(2));
  const y = Number(point.y.toFixed(2));
  const horizontal = point.x < 0.33 ? 'camera-left' : point.x > 0.67 ? 'camera-right' : 'centered';
  const vertical = point.y < 0.28 ? 'high above the subject' : point.y > 0.72 ? 'low and near the frontal axis' : 'near subject height';
  return `Place the virtual light source at normalized 2.5D image-plane coordinates x=${x}, y=${y}, reading as ${horizontal} and ${vertical}.`;
}

/**
 * Build the lighting prompt like the WebUI panel does
 * (`buildImageLightingPrompt` in imageLightingPrompt.ts).
 */
export function buildImageLightingPrompt(rawSettings, spec) {
  const sp = resolveSpec(spec);
  const settings = normalizeLightingSettings(rawSettings, sp);
  const promptLightPoint = settings.viewMode === 'front' && (settings.mainLight === 'front' || settings.mainLight === 'back')
    ? FRONT_VIEW_DEPTH_POINT
    : settings.mainLightPosition;
  const lightPosition = getLightPositionCategory(settings.mainLight, promptLightPoint);
  const lightQuality = getLightQualityCategory(settings.brightness);
  const lightRatio = getLightRatioCategory(settings.brightness);
  const lightColor = describeLightColorCategory(settings.color);
  const lightingStyle = getLightingStyleCategory(lightColor.mood, settings.rimLight);
  const smartModeInstruction = settings.smartMode
    ? 'Infer depth, material response, face/body orientation, and background distance before lighting.'
    : 'Follow only the selected lighting settings; do not reinterpret the scene beyond the lighting change.';

  return [
    `Relight the image using ${lightPosition.label} with ${lightQuality.label}, ${lightRatio.label}, mainly ${lightColor.label}, creating a ${lightingStyle.label}.`,
    VIEW_MODE_PROMPTS[settings.viewMode] || VIEW_MODE_PROMPTS.perspective,
    lightPosition.detail,
    describeLightPosition(promptLightPoint, settings.mainLight, settings.viewMode),
    lightQuality.detail,
    lightRatio.detail,
    `Light color: ${lightColor.detail}. Intensity: ${describeBrightness(settings.brightness)} at ${settings.brightness}% brightness.`,
    lightingStyle.detail,
    smartModeInstruction,
    'Apply globally; preserve composition, identity, pose, geometry, texture, clothing, background, framing, text, and logos.',
    'Match highlights, shadows, ambient bounce, volumetric beams, bloom, haze, and depth falloff to the selected direction and image-plane angle.',
    'Avoid overexposure, crushed blacks, plastic skin, halos, new objects, changed features, text/logos, or altered content.',
    'Return a polished relit image that stays faithful to the original image.',
  ]
    .filter(Boolean)
    .join(' ');
}

export function isLightingTool(tool) {
  const id = String(tool?.id ?? '').trim();
  const slug = String(tool?.slug ?? '').trim();
  return slug === LIGHTING_TOOL_SLUG || id === LIGHTING_TOOL_ID;
}

/** Discovery descriptor exposed by `tools` / `models` so the agent (and user) can see every option. */
export function lightingParamSpec(spec) {
  const sp = resolveSpec(spec);
  return {
    key: 'inputs.lighting',
    specSource: sp.source === 'webui' ? 'webui' : 'builtin',
    alsoAcceptedAtTopLevel: LIGHTING_FIELD_NAMES,
    description: '图片打光工具可选的结构化参数；插件按 WebUI 打光面板同款规则编译成 prompt1，不需要自己拼提示词。不传结构化参数时可照常直接传 inputs.prompt1。',
    promptRule: 'lighting 与 prompt1 二选一：传 lighting 时由插件编译 prompt1；两者同时传会报参数冲突。',
    imageRule: '必填图片可用 inputs.images:[URL] 传，也可只传 elementId（同画布图片元素），由插件自动绑定其当前版本图片；数量/大小/格式上限以当前工具 schema 为准。',
    defaults: sp.defaults,
    example: { ...sp.defaults },
    options: [
      { name: 'mainLight', label: sp.labels.mainLight, type: 'enum', options: sp.sources.map((s) => ({ value: s.value, label: s.label })), default: sp.defaults.mainLight },
      { name: 'mainLightPosition', label: sp.labels.mainLightPosition, type: 'object', properties: { x: { min: 0, max: 1 }, y: { min: 0, max: 1 } }, presetsByViewMode: sp.presets, optional: true, description: '归一化坐标；省略时按 mainLight + viewMode 使用预设坐标' },
      { name: 'viewMode', label: sp.labels.viewMode, type: 'enum', options: sp.viewModes.map((v) => ({ value: v.value, label: v.label })), default: sp.defaults.viewMode },
      { name: 'brightness', label: sp.labels.brightness, type: 'number', min: sp.brightness.min, max: sp.brightness.max, default: sp.defaults.brightness, description: '<45 低对比，≥45 高对比，≥82 追加清晰镜面高光' },
      { name: 'color', label: sp.labels.color, type: 'color-hex', examples: sp.colorSwatches, default: sp.defaults.color },
      { name: 'rimLight', label: sp.labels.rimLight, type: 'boolean', default: sp.defaults.rimLight },
      { name: 'smartMode', label: sp.labels.smartMode, type: 'boolean', default: sp.defaults.smartMode },
      { name: 'scope', label: sp.labels.scope, type: 'enum', options: [{ value: 'global', label: sp.labels.global || '全局' }], default: 'global' },
    ],
  };
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function fail(error) {
  return { ok: false, error };
}

/** Strict validation of the user-supplied structured lighting settings (messages list allowed values). */
export function validateLightingSettings(raw, spec) {
  const sp = resolveSpec(spec);
  if (!isPlainObject(raw)) return fail('inputs.lighting 需要对象，例如 {mainLight:"bottom", brightness:70}');
  const allowed = new Set(LIGHTING_FIELD_NAMES);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      return fail(`未知的打光参数：${key}（可用：${LIGHTING_FIELD_NAMES.join(' / ')}）`);
    }
  }
  const sourceValues = sp.sources.map((s) => s.value);
  const sourceLabels = sp.sources.map((s) => `${s.value}(${s.label})`).join(' / ');
  if (raw.mainLight !== undefined && !sourceValues.includes(raw.mainLight)) {
    return fail(`mainLight 取值无效：${String(raw.mainLight)}（可选：${sourceLabels}）`);
  }
  const viewValues = sp.viewModes.map((v) => v.value);
  if (raw.viewMode !== undefined && !viewValues.includes(raw.viewMode)) {
    return fail(`viewMode 取值无效：${String(raw.viewMode)}（可选：${sp.viewModes.map((v) => `${v.value}(${v.label})`).join(' / ')}）`);
  }
  if (raw.scope !== undefined && raw.scope !== 'global') {
    return fail('scope 目前仅支持 global（全局）');
  }
  for (const key of ['rimLight', 'smartMode']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
      return fail(`${key} 需为布尔值 true / false`);
    }
  }
  if (raw.brightness !== undefined) {
    const n = Number(raw.brightness);
    if (raw.brightness === '' || raw.brightness === null || !Number.isFinite(n)) {
      return fail(`brightness 需为 ${sp.brightness.min}-${sp.brightness.max} 的数字（例如 ${sp.defaults.brightness}）`);
    }
  }
  if (raw.color !== undefined && !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(raw.color).trim())) {
    return fail('color 需为十六进制颜色，如 #874848 或 #fff');
  }
  if (raw.mainLightPosition !== undefined) {
    const p = raw.mainLightPosition;
    const x = Number(p?.x);
    const y = Number(p?.y);
    if (!isPlainObject(p) || !Number.isFinite(x) || !Number.isFinite(y)) {
      return fail('mainLightPosition 需为 {x, y} 数字对象（0-1 归一化坐标，例如 {x:0.5,y:0.82}）');
    }
  }
  return { ok: true, settings: normalizeLightingSettings(raw, sp) };
}

/**
 * Apply structured lighting settings to tool inputs.
 *
 * - `inputs.lighting` (preferred) or top-level lighting fields are read and removed from the payload.
 * - prompt1 is generated with the same algorithm as the WebUI lighting panel.
 * - An explicit prompt1 may be used instead, but supplying both lighting and prompt1 is an error
 *   (ambiguous prompt source).
 *
 * Returns `{ ok: true, inputs: nextInputs, structured: info|null }` or `{ ok: false, error }`.
 */
export function applyLightingStructuredInputs(tool, rawInputs, spec) {
  const sp = resolveSpec(spec);
  const inputs = isPlainObject(rawInputs) ? { ...rawInputs } : {};
  if (!isLightingTool(tool)) return { ok: true, inputs, structured: null };

  const hasNested = inputs.lighting !== undefined;
  const hasTopLevel = LIGHTING_FIELD_NAMES.some((k) => inputs[k] !== undefined);
  if (!hasNested && !hasTopLevel) return { ok: true, inputs, structured: null };

  if (hasNested && !isPlainObject(inputs.lighting)) {
    return fail('inputs.lighting 需要对象，例如 {mainLight:"bottom", brightness:70}');
  }
  const merged = {};
  for (const key of LIGHTING_FIELD_NAMES) {
    if (inputs[key] !== undefined) merged[key] = inputs[key];
  }
  if (hasNested) Object.assign(merged, inputs.lighting);

  const checked = validateLightingSettings(merged, sp);
  if (!checked.ok) return checked;
  const settings = checked.settings;

  const explicitPrompt = typeof inputs.prompt1 === 'string' ? inputs.prompt1.trim() : '';
  if (explicitPrompt) {
    return fail('同时传了 inputs.lighting 与 inputs.prompt1：请二选一——传 lighting 由插件按 WebUI 参数生成 prompt1，或只传 prompt1 自定义文本');
  }

  for (const key of ['lighting', ...LIGHTING_FIELD_NAMES]) delete inputs[key];
  const prompt1 = buildImageLightingPrompt(settings, sp);
  inputs.prompt1 = prompt1;

  const structured = {
    kind: 'lighting',
    specSource: sp.source === 'webui' ? 'webui' : 'builtin',
    settings,
    promptSource: 'lighting',
    promptChars: prompt1.length,
    promptPreview: prompt1.slice(0, 220),
  };
  return { ok: true, inputs, structured };
}
