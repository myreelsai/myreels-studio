import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolveEpisodeId } from '../story/client.js';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { dialogueDiff } from '../story/shot-prompt-guard.js';
import { fetchProjectPromptCatalog } from '../story/prompt-transfer-service.js';
import { auditPromptReferenceMatch } from '../story/prompt-transfer.js';

const hash = (value) => String(value || '').length;

export default function createTool(config) {
  return defineTool({
    name: 'myreels_shotfix',
    description: '编辑分镜提示词（默认不改写分析产出的分镜提示词；仅在个别硬冲突/补漏时用，改前说明理由）：PUT /story-shots/:shotId 改 shot.prompt；可选同步改写该镜所有 shot-variant 的 prompt/videoMotionPrompt。台词有变化会默认拒绝写入（需用户同意后传 allowDialogueChange=true），只能优化运镜/构图/参考图绑定等非剧情内容。改完可用 myreels_run_advance(shots, force) 重生成。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      shotNo: { type: 'number', description: '分镜号（默认 1）' },
      shotId: { type: 'string', description: '分镜 id（可空，优先于 shotNo）' },
      promptPatch: { type: 'string', description: '要写进 shot.prompt 的补丁' },
      promptMode: { type: 'string', description: 'append（默认）/ replace' },
      syncVariants: { type: 'boolean', description: '是否同步改写该镜所有 shot-variant（默认 true）' },
      variantPatch: { type: 'string', description: '写进 shot-variant 的补丁（可空=用同一个 promptPatch）' },
      subtitlePolicy: { type: 'string', description: '字幕策略（如 none / off）' },
      negativePrompt: { type: 'string', description: '负向提示词，写入 shot-variant' },
      allowDialogueChange: { type: 'boolean', description: '允许改动台词（默认 false）：只有用户明确同意改台词时才传 true，否则台词有变化会拒绝写入' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          shotId: { type: 'string' },
          shotNo: { type: 'number' },
          shotPromptUpdated: { type: 'boolean' },
          variantsUpdated: { type: 'number' },
          promptLength: { type: 'number' },
          dialogueChanged: { type: 'boolean' },
          dialogueAdded: { type: 'array', items: { type: 'string' } },
          dialogueRemoved: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const lines = [`shotfix 分镜 ${value.shotNo || value.shotId}: shot.prompt ${value.shotPromptUpdated ? '已更新' : '未改'}（${value.promptLength} 字），variant 更新 ${value.variantsUpdated}`];
        if (value.dialogueChanged) {
          lines.push(`  ! 台词有改动：新增 ${JSON.stringify(value.dialogueAdded || [])}；删除 ${JSON.stringify(value.dialogueRemoved || [])}`);
          lines.push(args?.allowDialogueChange === true
            ? '  （已按用户同意改台词；改完记得让用户确认新台词与剧本一致）'
            : '  ! 分镜台词必须与剧本逐字一致；用户没要求改台词就改回原台词');
        }
        for (const b of value.blockers || []) lines.push(`  · ${b}`);
        for (const w of value.warnings || []) lines.push(`  · 提醒：${w}`);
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

      let shot = null;
      let shotPromptUpdated = false;
      let variantsUpdated = 0;
      let promptLength = 0;
      let dialogueChanged = false;
      let dialogueAdded = [];
      let dialogueRemoved = [];
      const allowDialogueChange = args?.allowDialogueChange === true;
      let variantDialogueBlocked = 0;
      let shotDialogueBlocked = false;
      const warnings = [];
      let catalogData = null;
      if (state && token && String(args?.promptPatch || args?.variantPatch || '')) {
        try {
          catalogData = await fetchProjectPromptCatalog(base, token, state.projectId);
          if (catalogData?.status !== 200) warnings.push(`读取项目资产目录失败（${catalogData?.error || `HTTP ${catalogData?.status || '未知'}`}），未能生成正文/参考图匹配提醒；改完请运行 myreels_refcheck 由 Agent 核对`);
        } catch (error) {
          warnings.push(`读取项目资产目录异常（${String(error?.message || error)}），未能生成正文/参考图匹配提醒；改完请运行 myreels_refcheck 由 Agent 核对`);
        }
      }

      if (state && token && !blockers.length) {
        const res = await httpJsonPaged(`${base}/api/v1/story-episodes/${await resolveEpisodeId(base, token, state)}/shots`, { token });
        const shots = res.json?.data?.items || [];
        const wantedId = String(args?.shotId || '');
        const wantedNo = Number(args?.shotNo || 1);
        shot = wantedId ? shots.find((s) => s.id === wantedId) : shots.find((s) => Number(s.shotNo) === wantedNo);
        if (!shot) blockers.push('找不到分镜');
      }

      const patch = String(args?.promptPatch || '');
      if (shot && token && !blockers.length) {
        const replace = String(args?.promptMode || 'append') === 'replace';
        if (patch) {
          const next = replace ? patch : `${String(shot.prompt || '')}\n\n${patch}`.trim();
          const diff = dialogueDiff(shot.prompt || '', next);
          if (diff.changed && !allowDialogueChange) {
            promptLength = String(shot.prompt || '').length;
            shotDialogueBlocked = true;
            blockers.push(`台词有改动，已拒绝写入：新增 ${diff.added.join(' / ') || '无'}；删除 ${diff.removed.join(' / ') || '无'}。分镜台词必须与剧本逐字一致；确需改台词请先征得用户同意，再传 allowDialogueChange=true`);
          } else {
            const mentionIssues = auditPromptReferenceMatch({ prompt: next, catalog: catalogData?.catalog || [] });
            if (mentionIssues.length) {
              warnings.push(`参考图/正文匹配提醒：${mentionIssues.map((issue) => issue.message).join('；')}；请 Agent 对照剧本与画面判断是否需要补绑或调整描述`);
            }
            const put = await httpJson(`${base}/api/v1/story-shots/${shot.id}`, { method: 'PUT', token, body: { prompt: next } });
            if (put.status === 200) {
              shotPromptUpdated = true;
              promptLength = next.length;
              shot = put.json?.data || shot;
              if (diff.changed) {
                dialogueChanged = true;
                dialogueAdded = diff.added;
                dialogueRemoved = diff.removed;
              }
            } else {
              blockers.push(`更新 shot.prompt 失败（${put.status}）`);
            }
          }
        }
        const variantPatch = String(args?.variantPatch || patch);
        const hasVariantExtra = Boolean(args?.subtitlePolicy || args?.negativePrompt);
        // 主提示词因改台词被拒时，不再同步改变体，避免出现「变体改了、shot.prompt 没改」的不一致
        if (args?.syncVariants !== false && !shotDialogueBlocked && (variantPatch || hasVariantExtra)) {
          const res = await httpJsonPaged(`${base}/api/v1/story-episodes/${await resolveEpisodeId(base, token, state)}/shots`, { token });
          const fresh = (res.json?.data?.items || []).find((s) => s.id === shot.id) || shot;
          for (const variant of fresh.variants || []) {
            const current = String(variant.prompt || '');
            const next = variantPatch ? (replace ? variantPatch : `${current}\n\n${variantPatch}`.trim()) : '';
            const diff = next ? dialogueDiff(current, next) : { changed: false, added: [], removed: [] };
            if (diff.changed && !allowDialogueChange) {
              variantDialogueBlocked += 1;
              if (!dialogueChanged) {
                dialogueChanged = true;
                dialogueAdded = diff.added;
                dialogueRemoved = diff.removed;
              }
              continue;
            }
            if (next) {
              const mentionIssues = auditPromptReferenceMatch({ prompt: next, catalog: catalogData?.catalog || [] });
              if (mentionIssues.length) {
                warnings.push(`变体参考图/正文匹配提醒：${mentionIssues.map((issue) => issue.message).join('；')}；请 Agent 对照剧本与画面判断`);
              }
            }
            const post = await httpJson(`${base}/api/v1/story-shot-variants/${variant.id}`, {
              method: 'POST',
              token,
              body: {
                ...(next ? { prompt: next } : {}),
                ...(args?.subtitlePolicy ? { subtitlePolicy: String(args.subtitlePolicy) } : {}),
                ...(args?.negativePrompt ? { negativePrompt: String(args.negativePrompt) } : {}),
              },
            });
            if (post.status === 200) variantsUpdated += 1;
          }
          if (variantDialogueBlocked > 0) {
            blockers.push(`${variantDialogueBlocked} 个变体的台词有改动，已拒绝写入：分镜台词必须与剧本逐字一致；确需改台词请先征得用户同意，再传 allowDialogueChange=true`);
          }
        }
      }

      return compactNulls({
        ok: blockers.length === 0,
        runId,
        shotId: String(shot?.id || ''),
        shotNo: Number(shot?.shotNo) || 0,
        shotPromptUpdated,
        variantsUpdated,
        promptLength,
        dialogueChanged,
        dialogueAdded,
        dialogueRemoved,
        warnings,
        blockers,
      });
    },
  });
}
