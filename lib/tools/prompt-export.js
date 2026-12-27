import { defineTool } from '@deepseek-ai/dsh-tools';
import { configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { exportPromptBatch } from '../story/prompt-transfer-service.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_prompt_export',
    description:
      '导出提示词（免费，只读故事台）：把一集或多集的分镜提示词（shot.prompt）批量导出为可编辑 TXT + 同名清单 JSON。支持按 runId/项目 + episodeNos 或 episodeStart/episodeEnd 一次导出多集（如第1-10集）。TXT 头部附当前视频模型硬限制（提示词上限/参考图上限/单段时长）、可用参考图标签目录 (变体名 | 资产名)、参考素材核对/绑定规范和“导出前参考图诊断”（无效标签、可补绑/需选型的变体、超长提示词），便于批量优化时完整准确绑定且不超模型限制；不调用剧本分析、不生成、不修改故事台。优化后用 myreels_prompt_import 导入。',
    parameters: {
      runId: { type: 'string', description: 'runId（可空，用于取项目与默认集）；未指定 episodeNos/范围时只导出该 run 所在集' },
      projectId: { type: 'string', description: '故事项目 id（可空；优先用 runId 对应项目；只给 projectId 且不指定集时导出项目下所有有分镜的集）' },
      episodeNos: { type: 'array', items: { type: 'number' }, description: '要导出的集号列表（如 [1,2,...,10]），优先于 episodeStart/episodeEnd' },
      episodeStart: { type: 'number', description: '起始集号（含，可空）' },
      episodeEnd: { type: 'number', description: '结束集号（含，可空；只给一个时默认起止相同）' },
      outPath: { type: 'string', description: '导出 TXT 的完整路径或目录（可空=默认写到产物根/<剧名>/提示词导出/）；清单 JSON 自动写在同目录同名 .manifest.json' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          filePath: { type: 'string' },
          manifestPath: { type: 'string' },
          batchId: { type: 'string' },
          projectId: { type: 'string' },
          projectTitle: { type: 'string' },
          episodes: { type: 'array', items: { type: 'number' } },
          shots: { type: 'number' },
          bytes: { type: 'number' },
          catalogCount: { type: 'number' },
          skippedEpisodes: { type: 'array', items: { type: 'string' } },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args, value) {
        const lines = [`导出提示词：${value.ok ? 'OK' : '失败'}（未修改故事台）`];
        if (value.filePath) lines.push(`- TXT：${value.filePath}`);
        if (value.manifestPath) lines.push(`- 清单：${value.manifestPath}`);
        if (value.projectTitle || value.projectId) lines.push(`- 项目：${value.projectTitle || value.projectId}（${value.projectId}）`);
        if (value.ok) {
          lines.push(`- 已导出：${value.episodes.length} 集（第 ${value.episodes.join('、')} 集）/ ${value.shots} 个分镜 / ${value.bytes} 字节 / 可用参考图变体 ${value.catalogCount} 个`);
          lines.push('- 下一步：只编辑 TXT 里“=== 分镜 No. N ===”下方的提示词正文（保留标记行），批量优化后调用 myreels_prompt_import 先 dryRun=true 预检，再 dryRun=false 写入故事台。');
        }
        for (const item of value.skippedEpisodes || []) lines.push(`  · 跳过：${item}`);
        for (const blocker of value.blockers || []) lines.push(`  · ${blocker}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const blockers = [];
      const runId = String(args?.runId || '');
      const state = runId ? readRunState(runId) : null;
      if (runId && !state) blockers.push(`找不到 run state：${runId}`);
      const explicitProjectId = String(args?.projectId || '').trim();
      if (explicitProjectId && state?.projectId && String(state.projectId) !== explicitProjectId) {
        blockers.push(`runId 与 projectId 不属于同一项目（run=${state.projectId}，参数=${explicitProjectId}）`);
      }
      const projectId = explicitProjectId || String(state?.projectId || '');
      if (!projectId) blockers.push('缺少项目：请传 runId 或 projectId');

      let episodeNos = [];
      const rawList = Array.isArray(args?.episodeNos) ? args.episodeNos : [];
      if (rawList.length) {
        const invalid = [];
        for (const value of rawList) {
          const n = Number(value);
          if (Number.isInteger(n) && n > 0) episodeNos.push(n);
          else invalid.push(String(value));
        }
        if (invalid.length) blockers.push(`episodeNos 里有无效集号：${invalid.join('、')}`);
        episodeNos = [...new Set(episodeNos)];
      } else if (args?.episodeStart !== undefined || args?.episodeEnd !== undefined) {
        const start = Number(args?.episodeStart ?? args?.episodeEnd);
        const end = Number(args?.episodeEnd ?? args?.episodeStart);
        if (!Number.isInteger(start) || !Number.isInteger(end) || start <= 0 || end <= 0 || start > end) {
          blockers.push(`集范围无效：episodeStart=${args?.episodeStart ?? '(空)'}，episodeEnd=${args?.episodeEnd ?? '(空)'}`);
        } else if (end - start > 99) {
          blockers.push(`集范围过大：第${start}-${end}集，超过 100 集上限`);
        } else {
          for (let no = start; no <= end; no += 1) episodeNos.push(no);
        }
      } else if (runId && state?.episodeNo) {
        episodeNos = [Number(state.episodeNo)];
      }
      if (blockers.length) {
        return compactNulls({ ok: false, projectId, projectTitle: state?.projectTitle || '', blockers });
      }
      const token = await loginToken(base, credentialsOf(cfg));
      const result = await exportPromptBatch({
        base,
        token,
        projectId,
        projectTitle: String(state?.projectTitle || ''),
        episodeNos,
        outPath: String(args?.outPath || ''),
      });
      return compactNulls(result);
    },
  });
}
