import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolveEpisodeId } from '../story/client.js';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { auditShotContract } from '../story/contract.js';
import { auditDialogueFit } from '../story/dialogue-fit.js';
import { promptFidelityIssues, promptReadinessIssues } from '../story/shot-reroll.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_shot_audit',
    description: '生成前镜头合同审计（免费）：检查节拍密度/参考图数量/道具持有/动作分解/字幕/连续性/负面约束，返回问题；台词超长只提示（详见 myreels_dialogue_fit，需用户确认），补丁由 Harness 决定，不自动生成、不改台词。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      shotNo: { type: 'number', description: '只审计某个分镜（可空=全部）' },
      maxRefs: { type: 'number', description: '每镜建议参考图上限（默认 4）' },
      maxBeatsPer15s: { type: 'number', description: '每 15s 建议节拍上限（默认 6）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          results: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                shotNo: { type: 'number' },
                duration: { type: 'number' },
                refs: { type: 'number' },
                beats: { type: 'number' },
                ready: { type: 'boolean' },
                dialogue: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    fits: { type: 'boolean' },
                    units: { type: 'number' },
                    rate: { type: 'number' },
                    seconds: { type: 'number' },
                    overflowSec: { type: 'number' },
                  },
                },
                issues: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      code: { type: 'string' },
                      level: { type: 'string' },
                      message: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const bad = value.results.filter((r) => r.issues.length || (r.dialogue && r.dialogue.fits === false));
        const lines = [`shot_audit ${value.runId}: ${bad.length}/${value.results.length} 镜需关注`];
        for (const item of bad) {
          lines.push(`- 分镜 ${item.shotNo}（${item.duration}s / ${item.beats} 拍 / ${item.refs} 图）`);
          if (item.dialogue && !item.dialogue.fits) {
            lines.push(`    · 台词约 ${item.dialogue.units} 字 ≈ ${item.dialogue.seconds}s，超出 ${item.dialogue.overflowSec}s（事实，是否调整由你决定）`);
          }
          for (const issue of item.issues) lines.push(`    · ${issue.message}`);
        }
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
      const results = [];
      if (state && token) {
        const shots = (await httpJsonPaged(`${base}/api/v1/story-episodes/${await resolveEpisodeId(base, token, state)}/shots`, { token })).json?.data?.items || [];
        const shotNo = Number(args?.shotNo || 0);
        for (const shot of shots) {
          if (shotNo && Number(shot.shotNo) !== shotNo) continue;
          const audit = auditShotContract(shot, {
            maxRefs: Number(args?.maxRefs || 4),
            maxBeatsPer15s: Number(args?.maxBeatsPer15s || 6),
          });
          const fit = auditDialogueFit(shot, { rates: cfg.speechRates });
          const extraIssues = [
            ...promptReadinessIssues({ prompt: String(shot.prompt || ''), imageCount: Array.isArray(shot.usedAssets) ? shot.usedAssets.length : -1 }),
            ...promptFidelityIssues({ prompt: String(shot.prompt || ''), scriptExcerpt: String(shot.scriptExcerpt || '') }),
          ];
          for (const issue of extraIssues) {
            audit.issues.push(typeof issue === 'string' ? { code: 'prompt-fact', level: 'warn', message: issue } : issue);
          }
          results.push({
            ...audit,
            dialogue: {
              fits: fit.fits,
              units: fit.units,
              rate: fit.rate,
              seconds: fit.seconds,
              overflowSec: fit.overflowSec,
            },
          });
        }
      }
      return compactNulls({ ok: blockers.length === 0, runId, results, blockers });
    },
  });
}
