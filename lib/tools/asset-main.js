import { defineTool } from '@deepseek-ai/dsh-tools';
import { DEFAULT_API, configOf, clampParallelism } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { openBudget } from '../core/spend.js';
import { compactNulls, mapConcurrent } from '../core/util.js';
import { findToolBySlug } from '../story/client.js';
import { ensureAssetMainImage } from '../story/ensure-main.js';
import { findImageTool as findConfiguredImageTool } from '../story/image-model.js';
import { assetNeedsSubjectImage } from '../story/templates.js';
import { assetHasMainImage } from '../story/image-state.js';
import { archiveAssetMainImage } from '../story/archive.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_asset_main',
    description: '设置/清空资产主图（与变体图分离）：生成变体不再覆盖主图；set 可指定变体图；clear 清空主图需用户明确要求并传 confirm=true（旧主图会先存成候选）。',
    parameters: {
      runId: { type: 'string', description: 'run_start / episode_add 返回的 runId' },
      assetId: { type: 'string', description: '资产 id（可空，用 assetName 查）' },
      assetName: { type: 'string', description: '资产名（精确匹配）' },
      assetNames: { type: 'array', items: { type: 'string' }, description: 'action=ensure 时只补这些资产的主图（精确匹配，可空=补全部缺主图资产）' },
      action: { type: 'string', description: 'set / clear / ensure（generate 兼容别名，等同 ensure；并发生成并等待，并发数按项目 imageParallelism）' },
      variantName: { type: 'string', description: 'set 时用哪个变体的图（可空=保留当前主图）' },
      confirm: { type: 'boolean', description: '清空主图（action=clear）必须传 true：只有用户明确说“清空/删除主图”时才用' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          assetId: { type: 'string' },
          assetName: { type: 'string' },
          action: { type: 'string' },
          referenceImageUrl: { type: 'string' },
          referenceUserFileId: { type: 'string' },
          taskIds: { type: 'array', items: { type: 'string' } },
          ensured: { type: 'array', items: { type: 'string' } },
          fallback: { type: 'array', items: { type: 'string' } },
          blockers: { type: 'array', items: { type: 'string' } },
          archiveNote: { type: 'string' },
          archivedCandidateId: { type: 'string' },
        },
      },
      render(args, value) {
        const lines = [`asset_main ${value.assetName || value.assetId}: ${value.ok ? 'ok' : '失败'}`];
        lines.push(`- action: ${value.action}`);
        lines.push(`- 主图: ${value.referenceImageUrl || '(空)'}`);
        if (value.ensured?.length) lines.push(`- 已生成: ${value.ensured.join('、')}`);
        if (value.archivedCandidateId) lines.push(`- 旧主图已存为候选: ${String(value.archivedCandidateId).slice(0, 8)}（故事台可切回）`);
        if (value.archiveNote) lines.push(`  ! ${value.archiveNote}`);
        if (value.fallback?.length) lines.push(`- 回退变体: ${value.fallback.join('、')}`);
        for (const b of value.blockers || []) lines.push(`  · ${b}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const runId = String(args?.runId || '');
      const state = readRunState(runId);
      const blockers = [];
      let archiveNote = '';
      let archivedCandidateId = '';
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
      const token = await loginToken(base, credentialsOf(cfg));
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
      let assetId = String(args?.assetId || '');
      let assetName = String(args?.assetName || '');
      const action = String(args?.action || 'set') === 'generate' ? 'ensure' : String(args?.action || 'set');
      let referenceImageUrl = '';
      let referenceUserFileId = '';
      const taskIds = [];
      const ensured = [];
      const fallback = [];
      if (action === 'clear' && args?.confirm !== true) {
        blockers.push('清空主图会让资产暂时没有主图：只有用户明确说“清空/删除主图”时才传 confirm=true');
      }
      if (state && token && !blockers.length) {
        const assets = (await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token })).json?.data?.items || [];
        if (action === 'ensure') {
          // 只补真正没有主图的资产（url 和 fileId 都没有）；已有主图只能走抽卡，绝不原地重生成
          const requestedNames = [
            ...(assetName ? [assetName] : []),
            ...(Array.isArray(args?.assetNames) ? args.assetNames : []),
          ].map((name) => String(name || '').trim()).filter(Boolean);
          const targets = assets.filter((x) => assetNeedsSubjectImage(x.assetType)
            && !assetHasMainImage(x)
            && (!assetId || String(x.id) === assetId)
            && (!requestedNames.length || requestedNames.some((name) => String(x.name) === name || String(x.displayName) === name)));
          if (!targets.length) blockers.push('没有缺主图的资产');
          const proj = (await httpJson(`${base}/api/v1/story-projects/${state.projectId}`, { token })).json?.data || {};
          const meta = proj.metadata && typeof proj.metadata === 'object' ? proj.metadata : {};
          const toolsRes = await httpJson(`${base}/api/v1/tools?limit=500`, { token });
          const tool = findConfiguredImageTool(toolsRes.json?.data?.items || [], meta)
            || await findToolBySlug(base, token, meta.imageModelSlug || state.settings?.imageModelSlug || cfg.imageModelSlug);
          if (!tool) blockers.push('图片模型不存在');
          const imageParallelism = clampParallelism('image', meta.imageParallelism);
          const imageCost = Number(tool?.estimatedCost) || cfg.unitCost.image;
          const budget = await openBudget(base, token, state, Number(meta.runBudgetPoints ?? state.settings?.budgetPoints ?? 0));
          const results = tool ? await mapConcurrent(targets, imageParallelism, async (target) => {
            const r = await ensureAssetMainImage({ base, token, asset: target, metadata: meta, tool, state, budget, cost: imageCost });
            const name = String(target.name || '');
            if (r.url) return { taskId: r.taskId, ...(r.fallback ? { fallback: name } : { ensured: name }) };
            return { taskId: r.taskId, blocker: `${name}：${r.blocker || '主图生成失败'}` };
          }) : [];
          for (const result of results) {
            if (result.taskId) taskIds.push(result.taskId);
            if (result.ensured) ensured.push(result.ensured);
            if (result.fallback) fallback.push(result.fallback);
            if (result.blocker) blockers.push(result.blocker);
          }
          return compactNulls({ ok: blockers.length === 0, action, taskIds, ensured, fallback, blockers });
        }
        const asset = assetId
          ? assets.find((x) => x.id === assetId)
          : assets.find((x) => String(x.name) === assetName);
        if (!asset) blockers.push('找不到资产');
        if (asset) {
          assetId = String(asset.id);
          assetName = String(asset.name || assetName);
          if (action === 'set') {
            const variantName = String(args?.variantName || '');
            if (variantName) {
              const vs = (await httpJsonPaged(`${base}/api/v1/story-assets/${assetId}/variants`, { token })).json?.data?.items || [];
              const variant = vs.find((v) => String(v.name) === variantName);
              if (!variant) blockers.push(`找不到变体：${variantName}`);
              else {
                referenceImageUrl = String(variant.imageUrl || '');
                referenceUserFileId = String(variant.userFileId || '');
                if (!referenceImageUrl && !referenceUserFileId) blockers.push('该变体没有图');
              }
            } else {
              referenceImageUrl = String(asset.referenceImageUrl || '');
              referenceUserFileId = String(asset.referenceUserFileId || '');
            }
          }
          if (!blockers.length) {
            // 覆盖/清空主图前先把旧主图存成候选，保证可回溯。
            // 新主图就是当前主图时不用归档（避免把仍在用的图存成候选）。
            const currentMain = String(asset.referenceImageUrl || '');
            const nextMain = action === 'clear' ? '' : String(referenceImageUrl || '');
            const sameAsNext = currentMain && nextMain && currentMain.split('?')[0].split('/').pop() === nextMain.split('?')[0].split('/').pop();
            if (!sameAsNext) {
              const archived = await archiveAssetMainImage({ base, token, assetId, reason: `asset-main-${action}` }).catch((error) => ({ ok: false, error: String(error?.message || error) }));
              if (archived && !archived.ok) blockers.push(`旧主图归档失败，已中止写主图：${archived.error || '未知原因'}`);
              else if (archived?.candidateId) archivedCandidateId = String(archived.candidateId);
            }
            if (!blockers.length) {
              const put = await httpJson(`${base}/api/v1/story-assets/${assetId}`, {
                method: 'PUT',
                token,
                body: {
                  referenceImageUrl: action === 'clear' ? null : (referenceImageUrl || null),
                  referenceUserFileId: action === 'clear' ? null : (referenceUserFileId || null),
                },
              });
              if (put.status !== 200) blockers.push(`写主图失败（${put.status}）`);
              if (put.status === 200) {
                referenceImageUrl = String(put.json?.data?.referenceImageUrl || '');
                referenceUserFileId = String(put.json?.data?.referenceUserFileId || '');
              }
            }
          }
        }
      }
      return compactNulls({
        ok: blockers.length === 0,
        assetId,
        assetName,
        action,
        referenceImageUrl,
        referenceUserFileId,
        blockers,
        ...(archiveNote ? { archiveNote } : {}),
        ...(archivedCandidateId ? { archivedCandidateId } : {}),
      });
    },
  });
}
