/**
 * 剧本长度、完整性与本机存稿。
 *
 * 上限以平台为准：整份上限从分析工具的参数定义里读；单集 3 万字是分析服务的分集预检规则，没有接口可查，写在这里。
 * 这里只在建项目/建集之前挡住一定会被拒绝的剧本；分集边界最终由平台裁决，拿不准的放行，由平台给出原因。
 */
import { createHash } from 'node:crypto';
import { httpJsonPaged } from '../core/http.js';
import { analysisSiblings, updateRunState } from '../core/state.js';
import { fetchAnalyzerTool } from './client.js';

const MAX_EPISODE_CHARS = 30000;
const MAX_SCRIPT_CHARS = 200000;

/** 统一换行和 BOM：Windows 的 \r\n 算 1 个字符，字数统计、存稿、提交和 WebUI 输入框口径一致。 */
export const normalizeScript = (text) => String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

const digestOf = (text) => createHash('sha256').update(text).digest('hex');

// 行首的分集标记，前面允许有标点装饰；EP001-SC001 是场次号，不算。宁可多认：误认只会放行，交给平台判断。
const DIGITS = '0-9０-９零〇一二两三四五六七八九十百千壹贰叁肆伍陆柒捌玖拾';
const EPISODE_MARKER = new RegExp(`^[^\\p{L}\\p{N}]{0,20}(第\\s{0,5}[${DIGITS}]{1,8}\\s{0,5}[集話话回章幕篇]|[0-9０-９]{1,5}\\s{0,5}[集話话回章幕篇]|S[0-9]{1,3}\\s?E[0-9]{1,4}|(?:Episode|Ep\\.?|Chapter|Ch\\.?|Act|Part)\\s{0,5}[-:：_–—]?\\s{0,5}[0-9０-９]{1,5}(?![0-9０-９]|\\s?-\\s?SC)|(?<=#\\s{0,5})[0-9０-９]{1,5})`, 'iu');

// 标题里任意位置出现的集号（《剧名》第1集、Season 1 Episode 1）：平台怎么切分拿不准。
const LOOSE_MARKER = new RegExp(`第\\s{0,5}[${DIGITS}]{1,8}\\s{0,5}[集話话回]|S[0-9]{1,3}\\s?E[0-9]{1,4}|(?:Episode|Ep\\.?)\\s{0,5}[0-9０-９]{1,5}(?![0-9０-９]|\\s?-\\s?SC)`, 'iu');
const looksLikeSeveralEpisodes = (lines) => lines.filter((line) => line.length <= 80 && LOOSE_MARKER.test(line)).length > 1;

/** 剧本超过上限时返回要给用户看的说明；没超返回空串。episodeCount 是这次提交的集数：认出的集比它少，说明标题写法没认全，单集长度交给平台判断。 */
export function scriptLengthIssue(text, maxScriptChars = MAX_SCRIPT_CHARS, episodeCount = 1) {
  const source = normalizeScript(text).trim();
  if (source.length > maxScriptChars) {
    return `剧本共 ${source.length} 字，超过一次提交的上限 ${maxScriptChars} 字，请分几次提交`;
  }
  const episodes = [{ name: '剧本', lines: [] }];
  for (const line of source.split('\n')) {
    const marker = EPISODE_MARKER.exec(line);
    if (marker) episodes.push({ name: marker[1].trim(), lines: [] });
    episodes[episodes.length - 1].lines.push(line);
  }
  if (episodeCount > 1 && episodes.length - 1 < episodeCount) return '';
  const tooLong = episodes
    .map(({ name, lines }) => ({ name, lines, chars: lines.join('\n').trim().length }))
    .filter(({ chars, lines }) => chars > MAX_EPISODE_CHARS && !looksLikeSeveralEpisodes(lines));
  if (!tooLong.length) return '';
  return `${tooLong.map(({ name, chars }) => `${name}约 ${chars} 字`).join('、')}，超过单集上限 ${MAX_EPISODE_CHARS} 字（3 万），请拆成多集或删减后再提交`;
}

/** 提交前检查：整份上限用平台当前的值，读不到时用内置值。短剧本不可能超限，不多发请求。 */
export async function checkScriptLength(base, token, text, episodeCount = 1) {
  if (String(text || '').length <= MAX_EPISODE_CHARS) return '';
  const tool = token ? await fetchAnalyzerTool(base, token).catch(() => null) : null;
  return scriptLengthIssue(text, Number(tool?.userInputSchema?.script_text?.maxLength) || undefined, episodeCount);
}

/** 写进 run state 的剧本：存全文和摘要，确认分析、重新提交和自动重试都从这里取。 */
export function scriptRecord(text) {
  const scriptText = normalizeScript(text);
  return { scriptText, scriptChars: scriptText.length, scriptSha256: digestOf(scriptText) };
}

export function isIntact(state) {
  const text = String(state.scriptText || '');
  // 0.1.70 及更早的版本没有摘要，而且只存前 2 万字：正好 2 万字的存稿视为不完整。
  return state.scriptSha256 ? digestOf(text) === state.scriptSha256 : text.length !== 20000;
}

/** 平台上保存的剧本原文，没有时返回空串；读取失败（断网、平台报错）时抛错，不能当成没有。多集一起提交时，剧本挂在第一集下面。 */
async function platformScript(base, token, state) {
  const list = async (path) => {
    const res = await httpJsonPaged(`${base}/api/v1/${path}`, { token });
    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
    return res.json.data.items;
  };
  const scriptsOf = (episodeId) => list(`story-episodes/${episodeId}/scripts`);
  const mine = (items) => items.find((item) => String(item.id) === String(state.scriptId));
  let found = state.episodeId ? mine(await scriptsOf(state.episodeId)) : null;
  if (!found && Array.isArray(state.episodeRange)) {
    const episodes = await list(`story-projects/${state.projectId}/episodes`);
    const first = episodes.find((episode) => Number(episode.episodeNo) === Number(state.episodeRange[0]));
    if (first) found = mine(await scriptsOf(first.id));
  }
  return normalizeScript(found?.rawText);
}

/**
 * 取要提交分析的剧本：核对字数和内容摘要；本机存稿不完整时从平台恢复原文并写回本机。
 * 返回 { text, issue }，issue 非空表示不能提交。
 */
export async function loadSubmittableScript(base, token, state) {
  let text = normalizeScript(state.scriptText);
  if (!isIntact(state)) {
    let original = '';
    try {
      original = await platformScript(base, token, state);
    } catch (error) {
      return { text: '', issue: `本机保存的剧本不完整，需要从平台取回原文，但暂时读取失败（${error.message}）；没有提交，请稍后重试` };
    }
    const verified = state.scriptSha256
      ? digestOf(original) === state.scriptSha256
      : Boolean(original) && original.startsWith(text);
    if (!verified) {
      return { text: '', issue: '本机保存的剧本不完整，平台上也没有找到对应的完整原文，已停止提交；请用完整剧本重新创建本集' };
    }
    for (const run of [state, ...analysisSiblings(state)]) {
      if (!isIntact(run)) updateRunState(run.runId, scriptRecord(original));
    }
    Object.assign(state, scriptRecord(original));
    text = original;
  }
  const [from, to] = Array.isArray(state.episodeRange) ? state.episodeRange.map(Number) : [1, 1];
  return { text, issue: await checkScriptLength(base, token, text, to - from + 1) };
}
