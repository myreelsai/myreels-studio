/**
 * 插件代码版本。必须与 package.json 的 version 保持一致（npm test 会校验）。
 * 每次发版两处一起改：version.js 内容变化会让 DSH HMR 驱逐并重新加载 update-check/upgrade，
 * 这样热重载后「当前已加载版本」不会停留在旧值。
 */
export const PLUGIN_VERSION = '0.1.49';
