/**
 * Dynamic spec for the lighting tool's structured parameters.
 *
 * The platform tool schema (pr-477ed52c) only exposes `images` + `prompt1`. The structured
 * lighting options (directions / brightness / colour / rim light / view mode / presets / labels)
 * live in the MyReels WebUI source. The I/O loader lives in client/lighting-spec-loader.js
 * (configured through `config.canvas.webuiRoot` or env `MYREELS_WEBUI_ROOT`); this module only
 * contains the pure literal parser + normalization so core stays dependency-free.
 */

export const BUILTIN_LIGHTING_SPEC = {
  source: 'builtin',
  defaults: {
    viewMode: 'perspective',
    scope: 'global',
    smartMode: true,
    brightness: 50,
    color: '#874848',
    mainLight: 'front',
    mainLightPosition: { x: 0.24, y: 0.65 },
    rimLight: false,
  },
  viewModes: [
    { value: 'perspective', label: '透视' },
    { value: 'front', label: '正面' },
  ],
  sources: [
    { value: 'left', label: '左侧' },
    { value: 'top', label: '顶部' },
    { value: 'right', label: '右侧' },
    { value: 'front', label: '前方' },
    { value: 'bottom', label: '底部' },
    { value: 'back', label: '后方' },
  ],
  presets: {
    perspective: {
      left: { x: 0.26, y: 0.41 },
      top: { x: 0.48, y: 0.25 },
      right: { x: 0.75, y: 0.67 },
      front: { x: 0.24, y: 0.65 },
      bottom: { x: 0.55, y: 0.82 },
      back: { x: 0.75, y: 0.42 },
    },
    front: {
      left: { x: 0.22, y: 0.54 },
      top: { x: 0.48, y: 0.25 },
      right: { x: 0.78, y: 0.54 },
      front: { x: 0.5, y: 0.52 },
      bottom: { x: 0.55, y: 0.82 },
      back: { x: 0.5, y: 0.52 },
    },
  },
  brightness: { min: 0, max: 100 },
  colorSwatches: ['#ffffff', '#ffe8a3', '#ffd8a8', '#d0ebff', '#e5dbff', '#ffc9c9', '#ff4d4f', '#40c057'],
  labels: {
    mainLight: '主光源',
    mainLightPosition: '光源位置',
    viewMode: '视图模式',
    brightness: '亮度',
    color: '颜色',
    rimLight: '轮廓光',
    smartMode: '智能模式',
    scope: '作用范围',
    global: '全局',
  },
};

// ---------------------------------------------------------------------------
// Tiny JS-literal reader (objects/arrays/strings/numbers/booleans + `...spread` of a known const).
// Enough for the plain constant tables in the WebUI lighting files; avoids executing WebUI code.
// ---------------------------------------------------------------------------
function skipWs(src, pos) {
  let i = pos;
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i += 1; continue; }
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) return src.length; continue; }
    if (c === '/' && src[i + 1] === '*') { const end = src.indexOf('*/', i + 2); if (end < 0) throw new Error('unterminated comment'); i = end + 2; continue; }
    break;
  }
  return i;
}

function parseString(src, pos) {
  const quote = src[pos];
  let i = pos + 1;
  let out = '';
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      const n = src[i + 1];
      out += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n;
      i += 2;
      continue;
    }
    if (c === quote) return { value: out, end: i + 1 };
    out += c;
    i += 1;
  }
  throw new Error('unterminated string');
}

function parseLiteral(src, pos, env = {}) {
  let i = skipWs(src, pos);
  const c = src[i];
  if (c === '{') {
    i += 1;
    const out = {};
    while (true) {
      i = skipWs(src, i);
      if (src[i] === '}') return { value: out, end: i + 1 };
      if (src.startsWith('...', i)) {
        i += 3;
        const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
        if (!m) throw new Error('bad spread');
        const spread = env[m[0]];
        if (spread && typeof spread === 'object') Object.assign(out, spread);
        i += m[0].length;
      } else {
        let key;
        if (src[i] === '"' || src[i] === "'") {
          const s = parseString(src, i);
          key = s.value;
          i = s.end;
        } else {
          const m = /^[A-Za-z_$][\w$-]*/.exec(src.slice(i));
          if (!m) throw new Error('bad object key');
          key = m[0];
          i += key.length;
        }
        i = skipWs(src, i);
        if (src[i] !== ':') throw new Error('expected ":"');
        i += 1;
        const v = parseLiteral(src, i, env);
        out[key] = v.value;
        i = v.end;
      }
      i = skipWs(src, i);
      if (src[i] === ',') { i += 1; continue; }
      if (src[i] === '}') return { value: out, end: i + 1 };
      throw new Error('expected "," or "}"');
    }
  }
  if (c === '[') {
    i += 1;
    const out = [];
    while (true) {
      i = skipWs(src, i);
      if (src[i] === ']') return { value: out, end: i + 1 };
      const v = parseLiteral(src, i, env);
      out.push(v.value);
      i = skipWs(src, v.end);
      if (src[i] === ',') { i += 1; continue; }
      if (src[i] === ']') return { value: out, end: i + 1 };
      throw new Error('expected "," or "]"');
    }
  }
  if (c === '"' || c === "'") return parseString(src, i);
  if (c === '-' || (c >= '0' && c <= '9')) {
    const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (!m) throw new Error('bad number');
    return { value: Number(m[0]), end: i + m[0].length };
  }
  const id = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
  if (id) {
    if (id[0] === 'true') return { value: true, end: i + 4 };
    if (id[0] === 'false') return { value: false, end: i + 5 };
    if (id[0] === 'null') return { value: null, end: i + 4 };
    if (Object.prototype.hasOwnProperty.call(env, id[0])) return { value: env[id[0]], end: i + id[0].length };
  }
  throw new Error('bad literal token');
}

function extractConstLiteral(src, name, env = {}) {
  const re = new RegExp(`(?:export\\s+)?const\\s+${name}\\b[^=]*=`);
  const m = re.exec(src);
  if (!m) return undefined;
  try {
    return parseLiteral(src, m.index + m[0].length, env).value;
  } catch {
    return undefined;
  }
}

function pickPoint(v) {
  const x = Number(v?.x);
  const y = Number(v?.y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function normalizeSpec(raw) {
  const base = BUILTIN_LIGHTING_SPEC;
  if (!raw || typeof raw !== 'object') return base;
  const defaults = { ...base.defaults, ...(raw.defaults || {}) };
  if (!pickPoint(defaults.mainLightPosition)) defaults.mainLightPosition = { ...base.defaults.mainLightPosition };
  const sources = Array.isArray(raw.sources) && raw.sources.length ? raw.sources.map((s) => ({ value: String(s.value), label: String(s.label || base.sources.find((b) => b.value === s.value)?.label || s.value) })) : base.sources;
  const sourceValues = new Set(sources.map((s) => s.value));
  if (!sourceValues.has(defaults.mainLight)) defaults.mainLight = base.defaults.mainLight;
  const viewModes = Array.isArray(raw.viewModes) && raw.viewModes.length ? raw.viewModes.map((v) => ({ value: String(v.value), label: String(v.label || base.viewModes.find((b) => b.value === v.value)?.label || v.value) })) : base.viewModes;
  const presets = {};
  for (const vm of viewModes) {
    presets[vm.value] = {};
    for (const s of sources) {
      const p = pickPoint(raw.presets?.[vm.value]?.[s.value]) || pickPoint(base.presets[vm.value]?.[s.value]) || pickPoint(base.presets[vm.value]?.front) || { x: 0.5, y: 0.5 };
      presets[vm.value][s.value] = p;
    }
  }
  const bmin = Number(raw.brightness?.min);
  const bmax = Number(raw.brightness?.max);
  const brightness = Number.isFinite(bmin) && Number.isFinite(bmax) && bmax > bmin ? { min: bmin, max: bmax } : base.brightness;
  defaults.brightness = Math.min(brightness.max, Math.max(brightness.min, Math.round(Number(defaults.brightness) || base.defaults.brightness)));
  const colorSwatches = Array.isArray(raw.colorSwatches) && raw.colorSwatches.length ? raw.colorSwatches.map(String) : base.colorSwatches;
  const labels = Object.fromEntries(Object.keys(base.labels).map((k) => [k, String(raw.labels?.[k] || base.labels[k])]));
  return {
    source: raw.source === 'webui' ? 'webui' : 'builtin',
    defaults,
    viewModes,
    sources,
    presets,
    brightness,
    colorSwatches,
    labels,
    ...(raw.webuiRoot ? { webuiRoot: raw.webuiRoot } : {}),
  };
}

/** Relative paths (segments) of the WebUI source files used for dynamic spec extraction. */
export const WEBUI_LIGHTING_FILES = {
  prompt: ['src', 'components', 'canvas', 'utils', 'imageLightingPrompt.ts'],
  panel: ['src', 'components', 'canvas', 'KonvaCanvas', 'components', 'KonvaImageLightingPanel.tsx'],
  locale: ['src', 'locales', 'zh', 'translation.json'],
};

/** Parse already-read WebUI sources into a normalized spec (pure; throws when required constants are missing). */
export function parseLightingSpecFromSources({ promptSrc, panelSrc, locale, webuiRoot } = {}) {
  if (typeof promptSrc !== 'string' || typeof panelSrc !== 'string') throw new Error('promptSrc and panelSrc are required');

  const parsedDefaults = extractConstLiteral(promptSrc, 'DEFAULT_IMAGE_LIGHTING_SETTINGS');
  if (!parsedDefaults || typeof parsedDefaults !== 'object') throw new Error('DEFAULT_IMAGE_LIGHTING_SETTINGS not found');
  const sourceOptions = extractConstLiteral(panelSrc, 'LIGHT_SOURCE_OPTIONS');
  if (!Array.isArray(sourceOptions) || !sourceOptions.length) throw new Error('LIGHT_SOURCE_OPTIONS not found');
  const perspective = extractConstLiteral(panelSrc, 'PERSPECTIVE_LIGHT_SOURCE_POSITIONS');
  if (!perspective || typeof perspective !== 'object') throw new Error('PERSPECTIVE_LIGHT_SOURCE_POSITIONS not found');
  const frontRaw = extractConstLiteral(panelSrc, 'FRONT_LIGHT_SOURCE_POSITIONS', { PERSPECTIVE_LIGHT_SOURCE_POSITIONS: perspective });
  const front = frontRaw && typeof frontRaw === 'object' ? frontRaw : perspective;
  const swatches = extractConstLiteral(panelSrc, 'LIGHT_COLOR_SWATCHES');
  const actions = locale?.canvas?.actions && typeof locale.canvas.actions === 'object' ? locale.canvas.actions : {};
  const labelOf = (key, fallback) => {
    const short = String(key || '').replace(/^actions\./, '');
    return String(actions[short] || fallback || '');
  };

  // brightness clamp range from clampBrightness(): Math.min(MAX, Math.max(MIN, ...))
  let brightness = { min: 0, max: 100 };
  const clampM = /Math\.min\((\d+),\s*Math\.max\((\d+)/.exec(promptSrc);
  if (clampM) {
    const lo = Number(clampM[2]);
    const hi = Number(clampM[1]);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) brightness = { min: lo, max: hi };
  }

  const sources = sourceOptions.map((o) => ({ value: String(o.value), label: labelOf(o.labelKey, '') }));
  const stripPoint = (v) => pickPoint(v) || { x: 0.5, y: 0.5 };
  const toPresets = (table) => Object.fromEntries(Object.keys(table || {}).map((k) => [k, stripPoint(table[k])]));

  return normalizeSpec({
    source: 'webui',
    ...(webuiRoot ? { webuiRoot } : {}),
    defaults: parsedDefaults,
    viewModes: [
      { value: 'perspective', label: labelOf('lightingPerspective', 'perspective') },
      { value: 'front', label: labelOf('lightingFront', 'front') },
    ],
    sources,
    presets: { perspective: toPresets(perspective), front: toPresets(front) },
    brightness,
    colorSwatches: Array.isArray(swatches) ? swatches : undefined,
    labels: {
      mainLight: labelOf('lightingMainLight', ''),
      mainLightPosition: '光源位置',
      viewMode: '视图模式',
      brightness: labelOf('brightness', ''),
      color: labelOf('color', ''),
      rimLight: labelOf('lightingRimLight', ''),
      smartMode: labelOf('lightingSmartMode', ''),
      scope: '作用范围',
      global: labelOf('lightingGlobal', '全局'),
    },
  });
}
