import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolveEpisodeId } from '../story/client.js';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { auditDialogueFit } from '../story/dialogue-fit.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_dialogue_fit',
    description: '分镜台词时长检查（免费）：只返回事实（每镜台词字数、估算秒数、分镜时长、是否超出、建议时长），不改台词也不改提示词。是否向用户提问、如何调整（压缩/延长/拆镜/保持）由 Agent 按上下文决定；改台词前需先获得用户同意（规则见 systemPrompt）。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      shotNo: { type: 'number', description: '只检查某个分镜（可空=全部）' },
      lang: { type: 'string', description: 'zh / ja / en（可空=按台词文本自动判断）' },
      charsPerSecond: { type: 'number', description: '语速覆盖（字/秒；可空=用项目 config.speechRates 的中/日/英默认）' },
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
              },
            },
          },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const rateLabel = value.charsPerSecond ? `${value.charsPerSecond}/s` : '按语言默认语速';
        const lines = [`dialogue_fit ${value.runId}: ${value.results.length} 镜，${value.overflows.length} 镜台词超出时长（${rateLabel}）`];
        for (const item of value.overflows) {
          lines.push(`- 分镜 ${item.shotNo}: 台词约 ${item.units} 字，按 ${item.rate}/s ≈ ${item.seconds}s，当前 ${item.duration}s，超出 ${item.overflowSec}s（建议至少 ${item.suggestedDurationSec}s）`);
        }
        if (value.results.length && !value.overflows.length) lines.push('  → 台词都在分镜时长内。');
        if (value.overflows.length) lines.push('  → 以上仅为估算事实；是否调整、如何向用户确认由你决定（改台词前需先获得用户同意）。');
        for (const b of value.blockers || []) lines.push(`  · ${b}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const runId = String(args?.runId || '');
      const blockers = [];
      const state = readRunState(runId);
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
      const token = await loginToken(base, credentialsOf(cfg));
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');

      let lang = String(args?.lang || '').trim().toLowerCase();
      if (!['zh', 'ja', 'en'].includes(lang)) lang = '';

      const results = [];
      const overflows = [];
      if (state && token && !blockers.length) {
        const shotsRes = await httpJsonPaged(`${base}/api/v1/story-episodes/${await resolveEpisodeId(base, token, state)}/shots`, { token });
        const shots = shotsRes.json?.data?.items || [];
        if (!shots.length) blockers.push('该集没有分镜');
        const shotNo = Number(args?.shotNo || 0);
        for (const shot of shots) {
          if (shotNo && Number(shot.shotNo) !== shotNo) continue;
          const fit = auditDialogueFit(shot, {
            lang,
            charsPerSecond: Number(args?.charsPerSecond || 0),
            rates: cfg.speechRates,
          });
          const fact = {
            shotNo: fit.shotNo,
            duration: fit.duration,
            units: fit.units,
            rate: fit.rate,
            seconds: fit.seconds,
            suggestedDurationSec: fit.suggestedDurationSec,
            overflowSec: fit.overflowSec,
          };
          results.push({ ...fact, fits: fit.fits, lines: fit.lines });
          if (!fit.fits) overflows.push(fact);
        }
      }

      return compactNulls({
        ok: blockers.length === 0,
        runId,
        lang: lang || 'auto',
        charsPerSecond: Number(args?.charsPerSecond || 0) || undefined,
        results,
        overflows,
        blockers,
      });
    },
  });
}
