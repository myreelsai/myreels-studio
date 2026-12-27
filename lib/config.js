/** 归一化站点值：'tv' | 'ai' | ''（认不出来）。 */
export function normalizeSite(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return '';
  if (text === 'tv' || text === 'cn' || text.includes('myreels.tv')) return 'tv';
  if (text === 'ai' || text === 'intl' || text.includes('myreels.ai')) return 'ai';
  return '';
}

export const PLUGIN_ID = 'myreels-studio';
export const DEFAULT_API = 'https://api.myreels.tv';

// 批量任务的最大并行数：代码只做平台保护性上限，默认值即当前推荐并发。
export const PARALLELISM_DEFAULTS = Object.freeze({ image: 50, video: 20, analysis: 5 });
export const PARALLELISM_MAX = Object.freeze({ image: 100, video: 100, analysis: 50 });
// 一次剧本分析任务默认覆盖的集数（1 表示保持单集单任务；平台 Analyzer 支持 episode_range）。
export const ANALYSIS_EPISODES_PER_BATCH_DEFAULT = 5;
export function clampAnalysisEpisodesPerBatch(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(100, n) : ANALYSIS_EPISODES_PER_BATCH_DEFAULT;
}

/** 解析项目设置里的并行数；缺省用当前默认值，并夹在 1..上限 之间。 */
export function clampParallelism(kind, value) {
  const fallback = PARALLELISM_DEFAULTS[kind] ?? 1;
  const max = PARALLELISM_MAX[kind] ?? fallback;
  return Math.max(1, Math.min(max, Math.floor(Number(value) || fallback)));
}

export const DEFAULTS = {
  // 跨会话全局生成并发上限（多个 DSH 会话共享同一插件进程时生效；<=0 表示不额外限制）。
  // 单项目自己的 imageParallelism/videoParallelism 仍然生效，实际并发取两者较小值并按活跃会话公平分配。
  globalImageParallelism: 100,
  globalVideoParallelism: 40,
  // 站点切换：tv（中国站）| ai（国际站）
  site: 'tv',
  // 统一环境地址：需要指向自定义/测试环境时才填，填了优先于 site
  baseUrl: '',
  apiBaseUrl: '',
  webBaseUrl: '',
  authBaseUrl: '',
  publicApiKey: '',
  genBaseUrl: '',
  mediaHost: '',
  imageModel: 'GPT Image 2 LCC',
  imageModelSlug: 'pr-d2a95e26',
  videoModel: 'MyReels Pro (sd 2.0 4-8折)',
  videoModelSlug: 'myreels-vega',
  videoLongModel: 'MyReels Pro (sd 2.5 7.5折)',
  videoLongModelSlug: 'wand-vega-video-1.5-pro',
  videoLongThresholdSec: 15,
  defaultAspect: '9:16',
  ratios: {
    character: '16:9',
    scene: '16:9',
    image: '16:9',
    video: '16:9',
    item: '1:1',
    creature: '1:1',
  },
  unitCost: { image: 14, video: 116, videoLong: 564 },
  // 画布模块（lib/canvas/）：默认只读；写入需运行时探针通过后手动打开
  canvas: {
    enabled: true, writeEnabled: true, realtimeEnabled: true, realtimeBaseUrl: '', listLimit: 100, requestTimeoutMs: 20000, lockRetries: 3,
    // viewport size is not stored in canvas_data by WebUI; this fallback is only used when neither
    // the agent's placement.viewport nor canvas_data.viewport is known (read reports source='assumed').
    viewportFallback: { width: 1440, height: 900 }, placementSpacing: 20,
    // how long (ms) to listen for WebUI cursor/selection hints before default placement (0/false = skip)
    placementHintWaitMs: 800,
    // composite template tools not returned by GET /tools listing (utilities: 抠图/去标识/去字幕/视频工具等)
    templateToolIds: ['pr-7f28d374'],
    // Optional local MyReels WebUI source root (e.g. D:/GitLab-RGS/beautyai/beautyai-webui). When set, the
    // canvas lighting tool reads its structured option list/defaults/labels from the WebUI source dynamically;
    // otherwise it falls back to a builtin mirror of the current WebUI lighting panel.
    webuiRoot: '',
  },
  // 台词时长估算的经验语速（字/秒；仅用于预警，不是平台硬约束，可被 config 或工具参数覆盖）
  speechRates: { zh: 4.5, ja: 7, en: 2.6 },
  render: {
    width: 1080,
    height: 1920,
    fps: 30,
    // 竖屏字幕：11 号 + 每行 13 字在 1080x1920 上实测不裁字
    subtitleFontSize: 10,
    subtitleWrap: 13,
    subtitleMaxLines: 2,
    subtitleMaxChars: 26,
    subtitleMarginV: 90,
    subtitleBold: true,
    subtitleOutline: 0,
    subtitleShadow: 0,
    subtitleMarginH: 60,
    // 字体按语言匹配；subtitleLang=auto 时按字幕文本自动判断
    subtitleLang: 'auto',
    asrModel: 'auto',
    subtitleFonts: { zh: 'Microsoft YaHei', ja: 'Yu Gothic', en: 'Arial' },
  },
};

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** 从任意 myreels 地址推断站点后缀：'ai' | 'tv' | ''。 */
export function siteSuffixOf(url) {
  const text = String(url || '');
  if (/myreels\.ai/i.test(text)) return 'ai';
  if (/myreels\.tv/i.test(text)) return 'tv';
  return '';
}

/** 图片/媒体域名跟随 API 所在的站点，避免 .ai 环境去拉 .tv 的图。 */
export function mediaBaseFor(url) {
  return siteSuffixOf(url) === 'ai' ? 'https://image.myreels.ai' : 'https://image.myreels.tv';
}

/** 页面文案用的站点名（myreels.tv / myreels.ai），跟随当前配置而不是写死。 */
export function siteLabelFor(webBaseUrl) {
  try {
    return new URL(String(webBaseUrl || '')).host || 'myreels.tv';
  } catch {
    return 'myreels.tv';
  }
}

export function resolveConfig(config) {
  const raw = isObject(config) ? config : {};
  const trim = (v) => String(v || '').trim().replace(/\/+$/, '');
  const pick = (key) => raw[key];
  const base = trim(pick('baseUrl'));
  const siteHint = normalizeSite(pick('site')) || 'tv';
  const apiBaseUrl = base || trim(pick('apiBaseUrl')) || `https://api.myreels.${siteHint}`;
  // 站点以最终 API 地址为准：`baseUrl` 指向 .ai 时，即使没配 site 也要报 ai，
  // 否则面板会显示“中国站”，而请求其实打在国际站上。
  const site = siteSuffixOf(apiBaseUrl) || normalizeSite(pick('site')) || 'tv';
  const authBaseUrl = base || trim(pick('authBaseUrl')) || apiBaseUrl;
  const genBaseUrl = base || trim(pick('genBaseUrl')) || apiBaseUrl;
  const suffix = siteSuffixOf(apiBaseUrl) || site;
  return {
    ...DEFAULTS,
    ...raw,
    globalImageParallelism: raw.globalImageParallelism == null || raw.globalImageParallelism === '' ? DEFAULTS.globalImageParallelism : raw.globalImageParallelism,
    globalVideoParallelism: raw.globalVideoParallelism == null || raw.globalVideoParallelism === '' ? DEFAULTS.globalVideoParallelism : raw.globalVideoParallelism,
    site,
    baseUrl: base,
    apiBaseUrl,
    authBaseUrl,
    genBaseUrl,
    webBaseUrl: trim(pick('webBaseUrl')) || `https://myreels.${suffix}`,
    mediaHost: trim(pick('mediaHost')) || `https://image.myreels.${suffix}`,
    ratios: { ...DEFAULTS.ratios, ...(isObject(raw.ratios) ? raw.ratios : {}) },
    unitCost: { ...DEFAULTS.unitCost, ...(isObject(raw.unitCost) ? raw.unitCost : {}) },
    speechRates: { ...DEFAULTS.speechRates, ...(isObject(raw.speechRates) ? raw.speechRates : {}) },
    render: { ...DEFAULTS.render, ...(isObject(raw.render) ? raw.render : {}) },
    canvas: { ...DEFAULTS.canvas, ...(isObject(raw.canvas) ? raw.canvas : {}) },
  };
}

export function configOf(config) {
  return resolveConfig(config);
}
