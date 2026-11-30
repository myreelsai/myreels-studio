import { defineTool } from '@deepseek-ai/dsh-tools';
import { DEFAULT_API, configOf } from '../config.js';
import { httpJson } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { auditDialogueFit, buildDialogueFitQuestion } from '../story/dialogue-fit.js';

export default function createTool(config) {
  return defineTool({
  name: 'myreels_dialogue_fit',
  description: '分镜台词时长检查（免费）：按语言语速估算每镜台词秒数并与 durationSeconds 比较；超长时返回 ask_user_question 选项与建议，不修改台词/提示词。是否压缩台词必须由用户确认，库不自动改。',
  parameters: {
    runId: { type: 'string', description: 'run_start 返回的 runId' },
    shotNo: { type: 'number', description: '只检查某个分镜（可空=全部）' },
    lang: { type: 'string', description: 'zh / ja / en（可空=按台词文本自动判断）' },
    charsPerSecond: { type: 'number', description: '语速覆盖（字/秒；可空=按语言默认 中4.5 / 日7 / 英2.6词）' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean' },
        runId: { type: 'string' },
        lang: { type: 'string' },
        charsPerSecond: { type: 'number' },
        results: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              shotNo: { type: 'number' },
              duration: { type: 'number' },
              units: { type: 'number' },
              rate: { type: 'number' },
              seconds: { type: 'number' },
              suggestedDurationSec: { type: 'number' },
              overflowSec: { type: 'number' },
              fits: { type: 'boolean' },
              lines: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        overflows: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              shotNo: { type: 'number' },
              duration: { type: 'number' },
              units: { type: 'number' },
              rate: { type: 'number' },
              seconds: { type: 'number' },
              suggestedDurationSec: { type: 'number' },
              overflowSec: { type: 'number' },
              question: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  header: { type: 'string' },
                  question: { type: 'string' },
                  options: {
                    type: 'array',
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        label: { type: 'string' },
                        description: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        questions: { type: 'array', items: { type: 'object', additionalProperties: true } },
        blockers: { type: 'array', items: { type: 'string' } },
      },
    },
    render(args, value) {
      const rateLabel = value.charsPerSecond ? `${value.charsPerSecond}/s` : '按语言自动（中 4.5/日 7/英 2.6 词）';
      const lines = [`dialogue_fit ${value.runId}: ${value.results.length} 镜，${value.overflows.length} 镜台词超出时长（语速 ${rateLabel}）`];
      for (const item of value.overflows) {
        lines.push(`- 分镜 ${item.shotNo}: 台词约 ${item.units} 字，按 ${item.rate}/s ≈ ${item.seconds}s，当前 ${item.duration}s，超出 ${item.overflowSec}s（建议至少 ${item.suggestedDurationSec}s）`);
      }
      if (value.overflows.length) {
        lines.push('  → 用返回的 questions 调 ask_user_question，先问用户是否同意修改台词；同意才可改（且按用户确认文案），不同意只能延长/拆镜/保持。');
      } else if (value.results.length) {
        lines.push('  → 台词都在分镜时长内，无需调整。');
      }
      for (const b of value.blockers || []) lines.push(`  · ${b}`);
      return [{ type: 'text', text: lines.join('\n') }];
    },
  },
  async execute(args) {
    const cfg = configOf(config);
    const base = (cfg.apiBaseUrl || DEFAULT_API).replace(/\/+$/, '');
    const runId = String(args?.runId || '');
    const blockers = [];
    const state = readRunState(runId);
    if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
    const token = await loginToken(base, credentialsOf(cfg));
    if (!token) blockers.push('登录态无效，请先完成 MyReels SSO 登录');

    let lang = String(args?.lang || '').trim().toLowerCase();
    if (!['zh', 'ja', 'en'].includes(lang)) lang = '';
    const langLabel = lang || 'auto';

    const results = [];
    const overflows = [];
    if (state && token && !blockers.length) {
      const shotsRes = await httpJson(`${base}/api/v1/story-episodes/${state.episodeId}/shots`, { token });
      const shots = shotsRes.json?.data?.items || [];
      if (!shots.length) blockers.push('该集没有分镜');
      const shotNo = Number(args?.shotNo || 0);
      for (const shot of shots) {
        if (shotNo && Number(shot.shotNo) !== shotNo) continue;
        const fit = auditDialogueFit(shot, {
          lang,
          charsPerSecond: Number(args?.charsPerSecond || 0),
        });
        results.push({
          shotNo: fit.shotNo,
          duration: fit.duration,
          units: fit.units,
          rate: fit.rate,
          seconds: fit.seconds,
          suggestedDurationSec: fit.suggestedDurationSec,
          overflowSec: fit.overflowSec,
          fits: fit.fits,
          lines: fit.lines,
        });
        if (!fit.fits) {
          overflows.push({
            shotNo: fit.shotNo,
            duration: fit.duration,
            units: fit.units,
            rate: fit.rate,
            seconds: fit.seconds,
            suggestedDurationSec: fit.suggestedDurationSec,
            overflowSec: fit.overflowSec,
            question: buildDialogueFitQuestion(fit),
          });
        }
      }
    }

    return compactNulls({
      ok: blockers.length === 0,
      runId,
      lang: langLabel,
      charsPerSecond: Number(args?.charsPerSecond || 0) || undefined,
      results,
      overflows,
      questions: overflows.map((item) => item.question),
      blockers,
    });
  },
  });
}
