/**
 * 剧本分析模式（WebUI「剧本分析模式」下拉）。
 *
 * 权威定义来自分析工具的 userInputSchema：
 *   GET /api/v1/tools/story-analyzer-analysis → userInputSchema.script_mode
 *   { type:'select', label:'剧本分析模式', default:0,
 *     options:[ {label:'普通本', value:0},
 *               {label:'导演本（直通）', value:1},
 *               {label:'导演本（编译）', value:2} ],
 *     description:'普通本：完整自动分析；导演本：直通>导演正文基本原样作为分镜；
 *                  编译：锁定导演本镜头结构，由 LLM 补全成标准视频提示词' }
 *
 * 落库字段是项目 metadata 里的 `scriptAnalyzerScriptMode`（数字，对应脚本字段 script_mode）。
 * 旧字段 `scriptAnalyzerIsDirectorScript`（布尔）保留兼容：读的时候作为兜底，
 * 写的时候同步一份，保证旧 WebUI / 旧 run 仍能理解。
 */
export const SCRIPT_ANALYSIS_MODES = [
  { value: 0, key: 'normal', label: '普通本', description: '完整自动分析' },
  { value: 1, key: 'director_direct', label: '导演本（直通）', description: '导演正文基本原样作为分镜' },
  { value: 2, key: 'director_compiled', label: '导演本（编译）', description: '锁定导演本镜头结构，由 LLM 补全成标准视频提示词' },
];

/**
 * 从分析工具 schema 读下拉选项；拿不到时回退到内置表。
 * 这样 MyReels 再改选项文案/取值时插件自动跟随，不需要改代码。
 */
export function scriptModeOptions(analyzerTool) {
  const schema = analyzerTool?.userInputSchema?.script_mode;
  const rawOptions = Array.isArray(schema?.options) ? schema.options : [];
  const options = rawOptions
    .map((option) => {
      const value = normalizeScriptAnalysisMode(option?.value);
      if (value === null) return null;
      const builtin = SCRIPT_ANALYSIS_MODES.find((mode) => mode.value === value);
      return {
        value,
        key: builtin?.key || `mode_${value}`,
        label: String(option?.label ?? builtin?.label ?? value),
        description: String(option?.description ?? builtin?.description ?? ''),
      };
    })
    .filter(Boolean);
  return options.length ? options : SCRIPT_ANALYSIS_MODES;
}

export function defaultScriptAnalysisMode(analyzerTool) {
  const schema = analyzerTool?.userInputSchema?.script_mode;
  const fromSchema = normalizeScriptAnalysisMode(schema?.default);
  return fromSchema === null ? 0 : fromSchema;
}

const MODE_BY_KEY = new Map(SCRIPT_ANALYSIS_MODES.map((mode) => [mode.key, mode]));
const MODE_BY_VALUE = new Map(SCRIPT_ANALYSIS_MODES.map((mode) => [mode.value, mode]));

const normalizeText = (value) => String(value ?? '').trim();
const normalizeLower = (value) => normalizeText(value).toLowerCase();

/** 把各种写法归一成 0/1/2；认不出来返回 null。 */
export function normalizeScriptAnalysisMode(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') {
    return MODE_BY_VALUE.has(value) ? value : null;
  }
  const text = normalizeLower(value);
  if (!text) return null;
  if (/^[012]$/.test(text)) return Number(text);
  if (MODE_BY_KEY.has(text)) return MODE_BY_KEY.get(text).value;
  // 常见别名 / 旧口径
  if (['normal', 'ordinary', 'script_standard', 'standard', 'normal_script', '普通本'].includes(text)) return 0;
  if (['director', 'director_direct', 'direct', 'passthrough', '直通', '导演本'].includes(text)) return 1;
  if (['director_compiled', 'compiled', 'compile', 'director_storyboard', 'convert-to-director', '编译'].includes(text)) return 2;
  return null;
}

export function scriptAnalysisModeInfo(value) {
  const normalized = normalizeScriptAnalysisMode(value);
  return normalized === null ? MODE_BY_VALUE.get(0) : MODE_BY_VALUE.get(normalized);
}

/**
 * 从项目 metadata 解析当前模式。
 * 优先新字段 scriptAnalyzerScriptMode，其次旧布尔 scriptAnalyzerIsDirectorScript，
 * 都没有时按 WebUI 默认值「普通本」处理。
 */
export function resolveScriptAnalysisMode(metadata) {
  const meta = metadata && typeof metadata === 'object' ? metadata : {};
  const hasModeKey = meta.scriptAnalyzerScriptMode !== undefined && meta.scriptAnalyzerScriptMode !== null
    && normalizeText(meta.scriptAnalyzerScriptMode) !== '';
  const fromModeKey = normalizeScriptAnalysisMode(meta.scriptAnalyzerScriptMode);
  if (hasModeKey && fromModeKey !== null) {
    return { ...MODE_BY_VALUE.get(fromModeKey), source: 'scriptAnalyzerScriptMode' };
  }
  const legacy = meta.scriptAnalyzerIsDirectorScript;
  if (legacy !== undefined && legacy !== null) {
    const fromLegacy = normalizeScriptAnalysisMode(legacy);
    if (fromLegacy !== null) {
      return { ...MODE_BY_VALUE.get(fromLegacy), source: 'scriptAnalyzerIsDirectorScript' };
    }
  }
  return { ...MODE_BY_VALUE.get(0), source: 'default' };
}

export function isDirectorScriptMode(value) {
  const normalized = normalizeScriptAnalysisMode(value);
  return normalized !== null && normalized >= 1;
}

/** 写回 metadata 时的补丁：新字段 + 旧布尔字段一起写。 */
export function scriptAnalysisModeMetadataPatch(value) {
  const normalized = normalizeScriptAnalysisMode(value);
  if (normalized === null) return {};
  return {
    scriptAnalyzerScriptMode: normalized,
    scriptAnalyzerIsDirectorScript: normalized >= 1,
  };
}

/** 映射到后端分析请求里的 script_processing_mode。 */
export function scriptProcessingModeFor(value) {
  return isDirectorScriptMode(value) ? 'director_storyboard' : 'script_standard';
}

/**
 * 项目当前该用哪个 script_processing_mode：
 * 新三选一字段优先；没有新字段时退回旧的 scriptProcessingMode 字符串。
 */
export function resolveScriptProcessingMode(metadata) {
  const meta = metadata && typeof metadata === 'object' ? metadata : {};
  const resolved = resolveScriptAnalysisMode(meta);
  if (resolved.source !== 'default') return scriptProcessingModeFor(resolved.value);
  const legacy = normalizeLower(meta.scriptProcessingMode || meta.script_processing_mode);
  if (legacy === 'director_storyboard' || legacy === 'novel_faithful' || legacy === 'script_standard') return legacy;
  return 'script_standard';
}

/**
 * 由鉴定结果推荐模式：
 * - 规范导演本（有分镜块 + 时间码/字段）→ 直通
 * - 导演本草稿（有分镜编号但不规范）→ 编译
 * - 其余 → 普通本
 */
export function recommendedScriptAnalysisMode(format) {
  if (format === 'director') return 1;
  if (format === 'director-draft') return 2;
  return 0;
}

export function scriptAnalysisModeLabel(value) {
  return scriptAnalysisModeInfo(value).label;
}

export function scriptAnalysisModeText(metadata) {
  const resolved = resolveScriptAnalysisMode(metadata);
  return resolved.label;
}