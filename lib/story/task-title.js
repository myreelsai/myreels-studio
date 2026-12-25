/** 插件创建的所有生成任务统一标题前缀，便于在生产后台与 WebUI 任务区分。 */
export const PLUGIN_TASK_TITLE_PREFIX = '【MyReels Studio】';

/** 给任务标题加插件前缀；已带前缀的标题保持幂等，避免重复叠加。 */
export function pluginTaskTitle(title) {
  const base = String(title ?? '').trim();
  if (!base) return PLUGIN_TASK_TITLE_PREFIX;
  if (base.startsWith(PLUGIN_TASK_TITLE_PREFIX)) return base;
  return `${PLUGIN_TASK_TITLE_PREFIX}${base}`;
}
