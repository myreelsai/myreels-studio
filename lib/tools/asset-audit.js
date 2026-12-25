import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolveEpisodeId, fetchVariantsByAsset } from '../story/client.js';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState, writeRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { auditAssetPrompts } from '../story/asset-audit.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_asset_audit',
    description: '生成前资产审查包（免费）：输出每个资产/变体的完整提示词、描述、参考图、分镜引用和平台硬约束问题。画面准确度由 Harness 阅读提示词/剧情/参考图后判断；审查后用 confirm=true + reviewNotes 留下结论，再生成资产。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      confirm: { type: 'boolean', description: '审查完成且无结构阻断后，标记“资产提示词已由 Harness 确认”（默认 false）' },
      reviewNotes: { type: 'string', description: '审查结论：哪些提示词改过、参考图依据、仍存风险；confirm=true 时必填' },
      maxPromptChars: { type: 'number', description: '每个变体提示词打印多少字（默认 300；传 0 = 全文不截断）' },
      assetName: { type: 'string', description: '只看某个资产（名字精确或包含匹配，可空=全部）' },
      assetType: { type: 'string', description: '只看某类资产：character/scene/item/creature（可空=全部）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          confirmed: { type: 'boolean' },
          reviewNotes: { type: 'string' },
          blockers: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
          summary: {
            type: 'object',
            additionalProperties: false,
            properties: {
              assets: { type: 'number' },
              variants: { type: 'number' },
              blockers: { type: 'number' },
              warnings: { type: 'number' },
              missingReferences: { type: 'number' },
            },
          },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                assetId: { type: 'string' },
                assetName: { type: 'string' },
                assetType: { type: 'string' },
                assetDescription: { type: 'string' },
                variantName: { type: 'string' },
                variantType: { type: 'string' },
                prompt: { type: 'string' },
                negativePrompt: { type: 'string' },
                description: { type: 'string' },
                promptLength: { type: 'number' },
                hasImage: { type: 'boolean' },
                referenceImageUrl: { type: 'string' },
                imageUrl: { type: 'string' },
                shotRefs: { type: 'array', items: { type: 'number' } },
              },
            },
          },
        },
      },
      render(args, value) {
        const lines = [
          `asset_audit ${value.runId}: ${value.summary.assets} 资产 / ${value.summary.variants} 变体`,
          `结构阻断 ${value.summary.blockers}，提醒 ${value.summary.warnings}，缺参考 ${value.summary.missingReferences}`,
        ];
        const cap = args?.maxPromptChars === 0 ? 0 : Math.max(60, Number(args?.maxPromptChars || 300));
        const nameFilter = String(args?.assetName || '').trim().toLowerCase();
        const typeFilter = String(args?.assetType || '').trim().toLowerCase();
        const items = (Array.isArray(value.items) ? value.items : []).filter((item) => {
          if (typeFilter && String(item.assetType || '').toLowerCase() !== typeFilter) return false;
          if (nameFilter && !((String(item.assetName || '') + ' ' + String(item.variantName || '')).toLowerCase().includes(nameFilter))) return false;
          return true;
        });
        lines.push(cap ? `（提示词每段最多 ${cap} 字；要看全文传 maxPromptChars=0，或传 assetName 只看某个资产）` : '（以下为完整提示词）');
        if (!items.length) lines.push('（没有匹配 assetName/assetType 的资产）');
        let lastAsset = '';
        for (const item of items) {
          const assetKey = `${item.assetType || ''} / ${item.assetName || ''}`;
          if (assetKey !== lastAsset) {
            lastAsset = assetKey;
            lines.push('');
            lines.push(`【${assetKey}】${item.assetDescription ? String(item.assetDescription).slice(0, 80) : ''}`);
          }
          const text = String(item.prompt || item.description || '');
          const shown = cap && text.length > cap ? `${text.slice(0, cap)}…（共 ${text.length} 字，已截断）` : text;
          lines.push(`  · ${item.variantName || '(默认)'}${item.hasImage ? ' [有图]' : ' [无图]'}${item.shotRefs?.length ? ` 分镜${item.shotRefs.join('/')}` : ''}`);
          lines.push(`    提示词: ${shown || '(空)'}`);
          if (item.negativePrompt) {
            const neg = String(item.negativePrompt);
            lines.push(`    负向: ${cap && neg.length > cap ? `${neg.slice(0, cap)}…（共 ${neg.length} 字）` : neg}`);
          }
        }
        lines.push('');        for (const b of value.blockers) lines.push(`  ✗ ${b}`);
        for (const w of value.warnings.slice(0, 20)) lines.push(`  ! ${w}`);
        if (value.warnings.length > 20) lines.push(`  · 其余 ${value.warnings.length - 20} 条省略`);
        if (value.confirmed) lines.push(`  ✓ 已确认${value.reviewNotes ? `：${value.reviewNotes}` : ''}`);
        else if (!value.blockers.length) lines.push('  完整审查后执行 confirm=true + reviewNotes，再生成资产图。');
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const runId = String(args?.runId || '');
      const state = readRunState(runId);
      const blockers = [];
      const token = await loginToken(base, credentialsOf(cfg));
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);

      let assets = [];
      const variantsByAsset = new Map();
      let shots = [];
      if (state && token && !blockers.length) {
        const episodeKey = await resolveEpisodeId(base, token, state);
        const [res, sres] = await Promise.all([
          httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token }),
          httpJsonPaged(`${base}/api/v1/story-episodes/${episodeKey}/shots`, { token }),
        ]);
        if (res.status !== 200) blockers.push(`读取资产失败（${res.status}）`);
        assets = res.json?.data?.items || [];
        for (const [assetId, variants] of await fetchVariantsByAsset(base, token, assets, { concurrency: 8 })) {
          variantsByAsset.set(assetId, variants);
        }
        shots = sres.json?.data?.items || [];
      }

      const audit = blockers.length
        ? { ok: false, blockers, warnings: [], items: [], summary: { assets: assets.length, variants: 0, blockers: blockers.length, warnings: 0, missingReferences: 0 } }
        : auditAssetPrompts({ assets, variantsByAsset, shots });

      const reviewNotes = String(args?.reviewNotes || '').trim();
      let confirmed = false;
      if (args?.confirm === true) {
        if (!audit.ok || blockers.length) blockers.push('存在结构阻断问题，不能确认资产提示词');
        else if (!reviewNotes) blockers.push('confirm=true 需要 reviewNotes：写明已修改的提示词、参考图依据和剩余风险');
        else {
          writeRunState(runId, {
            ...state,
            assetPromptsConfirmed: true,
            assetPromptsConfirmedAt: new Date().toISOString(),
            assetPromptsReview: reviewNotes,
          });
          confirmed = true;
        }
      }

      return compactNulls({
        ok: audit.ok && blockers.length === 0,
        runId,
        confirmed,
        reviewNotes,
        blockers: [...blockers, ...(audit.blockers || [])],
        warnings: audit.warnings || [],
        summary: audit.summary,
        items: audit.items,
      });
    },
  });
}
