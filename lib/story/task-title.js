/** 插件创建的所有生成任务统一标题前缀，便于在生产后台与 WebUI 任务区分。 */
export const PLUGIN_TASK_TITLE_PREFIX = '【MyReels Studio】';

/** 给任务标题加插件前缀；已带前缀的标题保持幂等，避免重复叠加。 */
export function pluginTaskTitle(title) {
  const base = String(title ?? '').trim();
  if (!base) return PLUGIN_TASK_TITLE_PREFIX;
  if (base.startsWith(PLUGIN_TASK_TITLE_PREFIX)) return base;
  return `${PLUGIN_TASK_TITLE_PREFIX}${base}`;
}

function prefixTaskConfig(config, fallbackTitle) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return config;
  const current = String(config.title ?? '').trim();
  return { ...config, title: pluginTaskTitle(current || fallbackTitle) };
}

/**
 * 递归给提交请求里的 generationTaskConfig.title 加前缀（批量请求可能把配置放在
 * groups[].generate.generationTaskConfig 等嵌套位置）；只处理任务配置标题，不动其它业务字段。
 */
function walkGenerationTaskConfigs(value, fallbackTitle, depth = 0) {
  if (depth > 8 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const mapped = walkGenerationTaskConfigs(item, fallbackTitle, depth + 1);
      if (mapped !== item) changed = true;
      return mapped;
    });
    return changed ? next : value;
  }
  let changed = false;
  const next = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'generationTaskConfig' && child && typeof child === 'object' && !Array.isArray(child)) {
      const prefixed = prefixTaskConfig(child, fallbackTitle);
      next[key] = prefixed;
      if (prefixed !== child) changed = true;
    } else if (child && typeof child === 'object') {
      const mapped = walkGenerationTaskConfigs(child, fallbackTitle, depth + 1);
      next[key] = mapped;
      if (mapped !== child) changed = true;
    } else {
      next[key] = child;
    }
  }
  return changed ? next : value;
}

function containsGenerationTaskConfig(value, depth = 0) {
  if (depth > 8 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => containsGenerationTaskConfig(item, depth + 1));
  return Object.entries(value).some(([key, child]) => (
    key === 'generationTaskConfig'
      ? Boolean(child && typeof child === 'object' && !Array.isArray(child))
      : containsGenerationTaskConfig(child, depth + 1)
  ));
}

/**
 * 提交前兜底：把顶层 title 与所有 generationTaskConfig.title 统一成固定前缀。
 * 幂等、不修改入参；没有 title 的 generationTaskConfig 用 fallbackTitle 补一个带前缀的标题，
 * 防止平台回退到未加前缀的默认标题（如 "Story asset generation"）。
 */
export function withPluginTaskTitle(payload, { fallbackTitle = '' } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  let next = walkGenerationTaskConfigs(payload, fallbackTitle);
  const hasTopTitle = Object.prototype.hasOwnProperty.call(payload, 'title');
  if (hasTopTitle) {
    if (next === payload) next = { ...payload };
    next.title = pluginTaskTitle(payload.title || fallbackTitle);
  } else if (!containsGenerationTaskConfig(payload) && fallbackTitle) {
    // 没有任何 generationTaskConfig 也没有顶层标题时，平台会回退到无前缀默认标题；
    // 补一个带前缀的顶层标题，保证提交边界不会漏前缀。
    next = { ...next, title: pluginTaskTitle(fallbackTitle) };
  }
  return next;
}
