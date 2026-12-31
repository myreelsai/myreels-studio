import { defineTool } from '@deepseek-ai/dsh-tools';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { normalizeAssetType, missingAssetTemplates, missingAssetRatios, resolveAssetTemplateForAsset, styleWikiIdFromMetadata, ratioKeyFor, assetNeedsSubjectImage } from '../story/templates.js';
import { projectSettingsReady } from '../story/analysis.js';
import { ensureAssetMainImage } from '../story/ensure-main.js';
import { resolveAssetReferenceImage } from '../story/asset-reference.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { chargeRun, openBudget } from '../core/spend.js';
import { compactNulls } from '../core/util.js';
import { findToolBySlug, submitVariantGenerate, waitTaskStatuses, syncGeneratedResult, ensureCanvas, resolveUserFileIdByUrl } from '../story/client.js';
import { findImageTool as findConfiguredImageTool } from '../story/image-model.js';
import { buildVariantGenerateBody } from '../story/prompt.js';
import { usesVariantContainer, ensureVariantContainer, containerVariantName } from '../story/variant-container.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_asset_add',
    description: '补建剧本/分镜需要但分析漏掉的资产（仅补漏：同名资产/变体已存在会被拒绝，重新生成一律用 myreels_run_advance draw=true 抽卡；不要用它整体重写已有资产或已有分析的提示词，提示词以分析产出为准）：建资产（物品/生物建到「物品」「生物」容器下当变体，否则故事台不显示）→ 建变体（可选生成参考图）→ 回写；是否生成由调用方决定，之后用 shotfix 把新变体标签加进分镜。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      assetType: { type: 'string', description: 'character / scene / item / creature' },
      name: { type: 'string', description: '资产正名（如 陈默、恋爱合作协议）；物品/生物会作为容器下的变体名' },
      description: { type: 'string', description: '资产描述/外观' },
      variantName: { type: 'string', description: '变体名（默认「默认造型」；物品/生物会拼成「资产名·变体名」）' },
      prompt: { type: 'string', description: '变体生成提示词（默认用 description）' },
      negativePrompt: { type: 'string', description: '负向提示词（可空）' },
      generate: { type: 'boolean', description: '是否立即生成参考图（默认 false；显式传 true 才花钱）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          assetId: { type: 'string' },
          assetName: { type: 'string' },
          variantId: { type: 'string' },
          variantName: { type: 'string' },
          containerAssetId: { type: 'string' },
          containerName: { type: 'string' },
          taskId: { type: 'string' },
          status: { type: 'string' },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const lines = [`asset_add ${value.runId}: ${value.ok ? '已补建' : '失败'}`];
        if (value.containerAssetId) lines.push(`- 容器: ${value.containerName || value.containerAssetId}（物品/生物走容器变体，故事台才显示）`);
        if (value.assetId) lines.push(`- 资产: ${value.assetName || ''} ${value.assetId}`.trim());
        if (value.variantId) lines.push(`- 变体: ${value.variantName || ''} ${value.variantId}（${value.status || '已建'}）`.trim());
        if (value.taskId) lines.push(`- taskId: ${value.taskId}（${value.status || 'submitted'}）`);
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

      const assetType = normalizeAssetType(args?.assetType || 'item') || 'item';
      const name = String(args?.name || '').trim();
      const description = String(args?.description || '');
      const negativePrompt = String(args?.negativePrompt || '');
      const generate = args?.generate === true;
      const containerMode = usesVariantContainer(assetType);
      if (!name) blockers.push('缺少资产名');

      let projectMetadata = {};
      let imageTool = null;
      let imageCost = 0;
      if (state && token && !blockers.length && generate) {
        const proj = await httpJson(`${base}/api/v1/story-projects/${state.projectId}`, { token });
        projectMetadata = proj.json?.data?.metadata || {};
        if (!projectSettingsReady(projectMetadata)) blockers.push('请先到任务列表打开项目设置并保存，完成项目设置后再补建资产');
        const missing = missingAssetTemplates(projectMetadata);
        if (missing.length) blockers.push(`资产模板未选（${missing.join(', ')}）；先 myreels_templates 列出并让用户选择`);
        const missingRatio = missingAssetRatios(projectMetadata);
        if (missingRatio.length) blockers.push(`资产比例未设（${missingRatio.join(', ')}）；先 myreels_templates set 自动写入推荐比例`);
        if (!blockers.length) {
          const toolsRes = await httpJson(`${base}/api/v1/tools?limit=500`, { token });
          imageTool = findConfiguredImageTool(toolsRes.json?.data?.items || [], projectMetadata)
            || await findToolBySlug(base, token, cfg.imageModelSlug);
          if (!imageTool) blockers.push(`图片模型不存在：${projectMetadata.defaultImageModel || cfg.imageModelSlug}`);
          imageCost = Number(imageTool?.estimatedCost) || cfg.unitCost.image;
          // 预算不够就不建资产，避免留下没有图的空资产。
          const budget = Number(projectMetadata.runBudgetPoints ?? state.settings?.budgetPoints ?? 0);
          const guard = (await openBudget(base, token, state, budget)).reserve(imageCost * (assetNeedsSubjectImage(assetType) ? 2 : 1));
          if (!guard.allow) blockers.push(guard.reason);
        }
      }

      let assetId = '';
      let assetLabel = name;
      let variantId = '';
      let variantLabel = '';
      let containerAssetId = '';
      let containerName = '';
      let taskId = '';
      let status = '';
      let queryAssetId = '';

      if (state && token && !blockers.length) {
        // 仅补缺：同名资产/变体已存在时禁止再建一份（否则看起来像“重新生成”，实际是新资产）
        const existingRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token }).catch(() => null);
        const existing = existingRes?.json?.data?.items || [];
        if (containerMode) {
          const targetVariantName = containerVariantName(name, args?.variantName);
          for (const a of existing) {
            if (String(a.assetType || '') !== assetType) continue;
            const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${a.id}/variants`, { token }).catch(() => null);
            const hit = (vs?.json?.data?.items || []).find((v) => v.name === targetVariantName || String(v.metadata?.originalAssetName || '') === name);
            if (hit) {
              blockers.push(`资产已存在：${targetVariantName}（${String(hit.id).slice(0, 8)}）；要重新生成请用 myreels_run_advance(stage="assets", draw=true, assetName="${name}") 抽卡，不能用 asset_add 重建`);
              break;
            }
          }
        } else {
          const hit = existing.find((a) => a.name === name || a.displayName === name);
          if (hit) blockers.push(`资产已存在：${name}（${String(hit.id).slice(0, 8)}）；要重新生成请用 myreels_run_advance(stage="assets", draw=true, assetName="${name}") 抽卡，不能用 asset_add 重建`);
        }
      }
      if (state && token && !blockers.length) {
        if (containerMode) {
          const assetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token });
          const ensured = await ensureVariantContainer({
            base,
            token,
            projectId: state.projectId,
            assetType,
            assets: assetsRes.json?.data?.items || [],
          });
          for (const blocker of ensured.blockers || []) blockers.push(blocker);
          if (ensured.asset?.id) {
            assetId = String(ensured.asset.id);
            assetLabel = String(ensured.asset.name || name);
            containerAssetId = assetId;
            containerName = assetLabel;
          } else if (!blockers.length) {
            blockers.push(`默认${assetType}容器不可用，未创建变体`);
          }
        } else {
          const created = await httpJson(`${base}/api/v1/story-projects/${state.projectId}/assets`, {
            method: 'POST',
            token,
            body: {
              assetType,
              name,
              description,
              aliasNames: [],
              metadata: { source: 'dsh-agent', addedAt: new Date().toISOString() },
            },
          });
          assetId = String(created.json?.data?.id || '');
          if (!assetId) blockers.push(`建资产失败（${created.status}）`);
        }
        queryAssetId = assetId;
      }

      if (assetId && token && !blockers.length) {
        const variantType = assetType === 'character' ? 'costume' : containerMode ? 'main' : 'default';
        variantLabel = containerMode
          ? containerVariantName(name, args?.variantName)
          : String(args?.variantName || '默认造型');
        let mainReference = '';
        if (generate && assetNeedsSubjectImage(assetType)) {
          const ensuredMain = await ensureAssetMainImage({
            base,
            token,
            asset: { id: assetId, assetType, name: assetLabel, description },
            metadata: projectMetadata,
            tool: imageTool,
            state,
            cost: imageCost, // 预算在建资产前已按主图 + 变体检查过
          });
          mainReference = ensuredMain.url || '';
          if (!mainReference) blockers.push(`主图生成失败，已阻止变体生成：${ensuredMain.blocker || '未知原因'}`);
        }
        if (!blockers.length) {
          const ratio = String(projectMetadata[ratioKeyFor(assetType)] || state.settings?.aspect || '');
          const variantBody = {
            variantType,
            name: variantLabel,
            description,
            prompt: String(args?.prompt || description || variantLabel),
            negativePrompt,
            ...(containerMode
              ? {
                  metadata: {
                    source: 'dsh-agent',
                    sourceAssetType: assetType,
                    mainAssetMirror: true,
                    originalAssetName: name,
                    aliasNames: [],
                    ...(ratio ? { ratio } : {}),
                  },
                }
              : {}),
          };
          const variant = await httpJson(`${base}/api/v1/story-assets/${assetId}/variants`, {
            method: 'POST',
            token,
            body: variantBody,
          });
          variantId = String(variant.json?.data?.id || '');
          if (!variantId) blockers.push(`建变体失败（${variant.status}）`);
        }
      }

      if (variantId && generate && !blockers.length) {
        const proj = await httpJson(`${base}/api/v1/story-projects/${state.projectId}`, { token });
        const template = await resolveAssetTemplateForAsset(
          base,
          token,
          { name: assetLabel, description },
          assetType,
          proj.json?.data?.metadata,
          '',
          true,
        );
        const templateId = template.id;
        if (!templateId) blockers.push(`找不到 ${assetType} 的模板 id，请重新选择模板`);
        if (templateId && imageTool) {
          const ratio = String(projectMetadata[ratioKeyFor(assetType)] || state.settings?.aspect || '9:16');
          const styleWikiId = styleWikiIdFromMetadata(projectMetadata);
          let referenceImage = '';
          if (assetNeedsSubjectImage(assetType)) {
            const fresh = (await httpJson(`${base}/api/v1/story-assets/${assetId}`, { token })).json?.data || {};
            referenceImage = await resolveAssetReferenceImage(base, token, fresh);
          }
          const body = buildVariantGenerateBody(imageTool, {
            aspect: ratio,
            assetType,
            templateId,
            styleWikiId,
            referenceImage,
          });
          const submitted = await submitVariantGenerate(base, token, variantId, body);
          taskId = submitted.taskId;
          if (!taskId) blockers.push(`提交生成失败（${submitted.status}）`);
          if (taskId) {
            chargeRun(state, imageCost);
            const statuses = await waitTaskStatuses(base, token, [taskId], { intervalMs: 15000, maxRounds: 80 });
            status = statuses.get(taskId) || 'unknown';
            if (status !== 'completed') blockers.push(`图片任务未完成：${status}`);
            if (status === 'completed') {
              const common = {
                storyProjectId: state.projectId,
                ...(state.canvasProjectId ? { canvasProjectId: Number(state.canvasProjectId) } : {}),
                ...(state.groupId ? { canvasProjectGroupId: Number(state.groupId) } : {}),
                taskId,
              };
              let canvasProjectId = Number(common.canvasProjectId || 0);
              if (!canvasProjectId) {
                canvasProjectId = Number(await ensureCanvas(base, token, state.projectId, state.groupId, '').catch(() => 0)) || 0;
              }
              const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${assetId}/variants`, { token }).catch(() => null);
              const generated = (vs?.json?.data?.items || []).find((v) => String(v.id) === String(variantId)) || {};
              let url = String(generated.imageUrl || '');
              let userFileId = String(generated.userFileId || '').trim();
              if (!url) {
                const task = await httpJson(`${base}/api/v1/tasks/${taskId}`, { token }).catch(() => null);
                url = String(task?.json?.data?.resultUrls?.[0]?.url || '');
              }
              if (!userFileId && url) {
                userFileId = String(await resolveUserFileIdByUrl(base, token, url, taskId, { storyProjectId: state.projectId }).catch(() => '') || '').trim();
              }
              if (url || userFileId) {
                await syncGeneratedResult(base, token, {
                  ...common,
                  ...(canvasProjectId ? { canvasProjectId } : {}),
                  targetType: 'asset_variant',
                  variantId,
                  assetId,
                  sourceRefType: 'story_asset_variant',
                  sourceRefId: String(variantId),
                  outputType: 'image',
                  idempotencyKey: `${state.projectId}:${taskId}:${variantId}:${userFileId || url}`,
                  ...(url ? { url } : {}),
                  ...(userFileId ? { userFileId } : {}),
                }).catch(() => null);
              }
            }
          }
        }
      }

      return compactNulls({
        ok: blockers.length === 0,
        runId,
        assetId: queryAssetId || assetId,
        assetName: assetLabel,
        variantId,
        variantName: variantLabel,
        containerAssetId,
        containerName,
        taskId,
        status,
        blockers,
      });
    },
  });
}
