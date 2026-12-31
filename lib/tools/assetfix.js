import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, fetchBinary, httpJsonPaged } from '../core/http.js';
import { missingAssetTemplates, missingAssetRatios, resolveAssetTemplateForAsset, stripLayoutHint, resolveLayoutHint, isVariantReferenced, styleWikiIdFromMetadata, ratioKeyFor, assetNeedsSubjectImage } from '../story/templates.js';
import { resolveAssetReferenceImage } from '../story/asset-reference.js';
import { ensureAssetMainImage } from '../story/ensure-main.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState, updateRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { chargeRun, openBudget } from '../core/spend.js';
import { layoutOfState, runsRoot } from '../storage/layout.js';
import { buildVariantGenerateBody } from '../story/prompt.js';
import {
  createAssetCandidatesBatch,
  findToolBySlug,
  resolveUserFileIdByUrl,
  waitTaskStatuses,
  resolveEpisodeId } from '../story/client.js';
import { findImageTool as findConfiguredImageTool } from '../story/image-model.js';
import { usesVariantContainer } from '../story/variant-container.js';
import { buildVariantCandidate, buildCandidateGroup, parseCandidateBatchResult } from '../story/candidates.js';
import { applyCandidateImage } from '../story/apply-candidate.js';
import { assetHasMainImage } from '../story/image-state.js';

const safe = (value) => String(value || 'x').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);

async function resolveImageTool(base, token, projectMetadata, preferredSlug, state, cfg) {
  const toolsRes = await httpJson(`${base}/api/v1/tools?limit=500`, { token });
  const configured = findConfiguredImageTool(
    toolsRes.json?.data?.items || [],
    projectMetadata,
    preferredSlug,
  );
  if (configured) return configured;
  const fallbackSlug = String(
    preferredSlug
      || projectMetadata?.imageModelSlug
      || state?.settings?.imageModelSlug
      || cfg?.imageModelSlug
      || '',
  );
  return fallbackSlug ? findToolBySlug(base, token, fallbackSlug) : null;
}

export default function createTool(config) {
  return defineTool({
    name: 'myreels_assetfix',
    description: '资产修复：改写变体 prompt/negativePrompt；重新生成一律按抽卡处理（新图作为候选生成并自动设为当前图，旧图保留为候选，不会原地覆盖）；或直接确认该变体。默认不改写：仅当用户明确要求，或审查发现提示词与剧本/资产硬冲突时才用；小问题不返工。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      assetName: { type: 'string', description: '资产名（精确匹配，可空但需给 variantId）' },
      variantName: { type: 'string', description: '变体名（精确匹配，可空但需给 variantId）' },
      variantId: { type: 'string', description: '变体 id（可空；给了就不必查名字）' },
      promptPatch: { type: 'string', description: '要写入的提示词补丁（追加或替换）' },
      promptMode: { type: 'string', description: 'append（默认）/ replace' },
      negativePrompt: { type: 'string', description: '负向提示词（可空=保留原值）' },
      regenerate: { type: 'boolean', description: '改词后是否重新生成（默认 true；重新生成=抽卡，不会原地覆盖旧图；纯改词/确认时传 false）' },
      confirm: { type: 'boolean', description: '是否把该变体标记为已确认（默认 false）' },
      modelName: { type: 'string', description: '图片模型（默认 config.imageModel）' },
      layout: { type: 'string', description: '布局：none（默认，不改写提示词）/ template（显式按模板布局追加，需 Harness 明确选择）' },
      templateSlug: { type: 'string', description: '按资产切换模板（可空；如群体像 wiki-page-mswpb6uh）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          assetName: { type: 'string' },
          variantName: { type: 'string' },
          variantId: { type: 'string' },
          promptUpdated: { type: 'boolean' },
          regenerated: { type: 'boolean' },
          candidateId: { type: 'string' },
          confirmed: { type: 'boolean' },
          taskId: { type: 'string' },
          imagePath: { type: 'string' },
          estimatedCost: { type: 'number' },
          blockers: { type: 'array', items: { type: 'string' } },
          archiveNote: { type: 'string' },
          archivedCandidateId: { type: 'string' },
        },
      },
      render(args, value) {
        const lines = [`assetfix ${value.assetName || ''} / ${value.variantName || value.variantId || ''}`];
        lines.push(`- prompt 更新: ${value.promptUpdated ? '是' : '否'} / 重生成: ${value.regenerated ? '是' : '否'} / 确认: ${value.confirmed ? '是' : '否'}`);
        if (value.candidateId) lines.push(`- 抽卡候选: ${String(value.candidateId).slice(0, 8)}（新图设为当前图，旧图保留在候选）`);
        if (value.estimatedCost) lines.push(`- 预估消耗: ${value.estimatedCost} 点`);
        if (value.archivedCandidateId) lines.push(`- 旧图已存为候选: ${String(value.archivedCandidateId).slice(0, 8)}（故事台可切回）`);
        if (value.archiveNote) lines.push(`  ! ${value.archiveNote}`);
        if (value.imagePath) lines.push(`- 新图: ${value.imagePath}`);
        for (const b of value.blockers || []) lines.push(`  · ${b}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const runId = String(args?.runId || '');
      const blockers = [];
      let archiveNote = '';
      let archivedCandidateId = '';
      const state = readRunState(runId);
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
      const token = await loginToken(base, credentialsOf(cfg));
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
      let projectMetadata = {};
      let episodeShots = [];
      if (state && token) {
        const proj = await httpJson(`${base}/api/v1/story-projects/${state.projectId}`, { token });
        projectMetadata = proj.json?.data?.metadata || {};
        const shotsRes = await httpJsonPaged(`${base}/api/v1/story-episodes/${await resolveEpisodeId(base, token, state)}/shots`, { token });
        episodeShots = shotsRes.json?.data?.items || [];
        const missing = missingAssetTemplates(projectMetadata);
        if (missing.length) blockers.push(`资产模板未选（${missing.join(', ')}）；先 myreels_templates 列出并让用户选择`);
        const missingRatio = missingAssetRatios(projectMetadata);
        if (missingRatio.length) blockers.push(`资产比例未设（${missingRatio.join(', ')}）；先 myreels_templates set 自动写入推荐比例`);
      }

      let asset = null;
      let variant = null;
      let promptUpdated = false;
      let regenerated = false;
      let confirmed = false;
      let taskId = '';
      let candidateId = '';
      let imagePath = '';
      let estimatedCost = 0;
      let mainCost = 0;
      const budget = Number(projectMetadata.runBudgetPoints ?? state?.settings?.budgetPoints ?? 0);
      const promptPatch = String(args?.promptPatch || '');
      const promptMode = String(args?.promptMode || 'append') === 'replace' ? 'replace' : 'append';
      const shouldRegenerate = promptPatch ? args?.regenerate !== false : args?.regenerate === true;

      if (state && token && !blockers.length) {
        const assetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token });
        const assets = assetsRes.json?.data?.items || [];
        const byId = String(args?.variantId || '');
        const byName = String(args?.assetName || '');
        const byVariant = String(args?.variantName || '');
        for (const candidate of assets) {
          if (byName && candidate.name !== byName) continue;
          const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${candidate.id}/variants`, { token });
          const found = (vs.json?.data?.items || []).find((v) => (byId ? v.id === byId : v.name === byVariant));
          if (found) {
            asset = candidate;
            variant = found;
            break;
          }
        }
        if (!variant && byName && !byId) {
          // 物品/生物：实体是「物品」「生物」容器下的变体，按实体名回查容器
          for (const candidate of assets) {
            if (!variant && usesVariantContainer(candidate.assetType)) {
              const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${candidate.id}/variants`, { token });
              const items = vs.json?.data?.items || [];
              const found = byVariant
                ? items.find((v) => v.name === byVariant || v.name === `${byName}·${byVariant}`)
                : items.find((v) => v.name === byName
                  || String(v.metadata?.originalAssetName || '') === byName);
              if (found) {
                asset = candidate;
                variant = found;
              }
            }
          }
        }
        if (!variant) blockers.push('找不到目标变体（检查 assetName / variantName / variantId）');
        if (variant && asset && shouldRegenerate && assetNeedsSubjectImage(asset.assetType) && !assetHasMainImage(asset)) {
          const ensureTool = await resolveImageTool(base, token, projectMetadata, '', state, cfg);
          const mainUnitCost = Number(ensureTool?.estimatedCost) || cfg.unitCost.image;
          const ensured = await ensureAssetMainImage({
            base,
            token,
            asset,
            metadata: projectMetadata,
            tool: ensureTool,
            state,
            budget: await openBudget(base, token, state, budget),
            cost: mainUnitCost,
            reserveAlso: mainUnitCost, // 主图之后还要抽一张卡：两张都够预算才开始
          });
          if (ensured.submitted) mainCost = mainUnitCost;
          if (ensured.url) {
            asset.referenceImageUrl = ensured.url;
          } else blockers.push(`主图生成失败，已阻止变体生成：${ensured.blocker || '未知原因'}`);
        }
      }

      if (variant && token && !blockers.length) {
        if (args?.confirm === true) {
          const meta = variant.metadata && typeof variant.metadata === 'object' ? variant.metadata : {};
          const rc = await httpJson(`${base}/api/v1/story-asset-variants/${variant.id}`, {
            method: 'POST',
            token,
            body: { metadata: { ...meta, confirmed: true, confirmedAt: new Date().toISOString(), confirmedBy: 'agent' } },
          });
          if (rc.status === 200) confirmed = true;
          else blockers.push(`确认失败（${rc.status}）`);
        }

        if (promptPatch) {
          const useDescription = !variant.prompt && !!variant.description;
          const current = String(useDescription ? variant.description : variant.prompt || '');
          const nextPrompt = promptMode === 'replace' ? promptPatch : `${current}\n\n${promptPatch}`.trim();
          const body = useDescription ? { description: nextPrompt } : { prompt: nextPrompt };
          if (args?.negativePrompt !== undefined) body.negativePrompt = String(args.negativePrompt || '');
          const upd = await httpJson(`${base}/api/v1/story-asset-variants/${variant.id}`, { method: 'POST', token, body });
          if (upd.status === 200) {
            promptUpdated = true;
            variant.prompt = nextPrompt; // 后面的抽卡候选要用新提示词，不能拿旧 prompt
          } else blockers.push(`更新提示词失败（${upd.status}）`);
        }

        if (shouldRegenerate && !blockers.length) {
          const imageSlug = String(
            args?.imageModelSlug
              || projectMetadata?.imageModelSlug
              || state.settings?.imageModelSlug
              || cfg.imageModelSlug
              || '',
          );
          const modelName = String(args?.modelName || projectMetadata?.imageName || state.settings?.imageModel || cfg.imageModel);
          const tool = await resolveImageTool(base, token, projectMetadata, args?.imageModelSlug || '', state, cfg);
          const unitCost = Number(tool?.estimatedCost) || cfg.unitCost.image;
          const guard = (await openBudget(base, token, state, budget)).reserve(unitCost);
          if (!guard.allow) blockers.push(guard.reason);
          if (guard.allow) {
            if (!tool) {
              blockers.push(`模型工具不存在：${imageSlug || modelName}`);
            } else {
              const proj = await httpJson(`${base}/api/v1/story-projects/${state.projectId}`, { token });
              const template = await resolveAssetTemplateForAsset(base, token, asset, asset?.assetType, proj.json?.data?.metadata, String(args?.templateSlug || ''), true);
              const templateId = template.id;
              if (!templateId) blockers.push(`找不到 ${asset?.assetType} 的模板 id，请重新选择模板`);
              const layoutMode = String(args?.layout || 'none');
              const hint = resolveLayoutHint(
                template.title,
                layoutMode,
                isVariantReferenced(episodeShots, variant.name),
              );
              const currentPrompt = String(variant.prompt || variant.description || '');
              const basePrompt = layoutMode === 'none' ? currentPrompt : stripLayoutHint(currentPrompt);
              const patched = hint ? `${basePrompt}\n\n${hint}`.trim() : basePrompt;
              if (templateId && patched !== currentPrompt.trim()) {
                await httpJson(`${base}/api/v1/story-asset-variants/${variant.id}`, {
                  method: 'POST',
                  token,
                  body: { prompt: patched },
                });
                variant.prompt = patched;
              }
              if (templateId && !blockers.length) {
                const ratio = String(projectMetadata[ratioKeyFor(asset?.assetType)] || state.settings?.aspect || '9:16');
                const styleWikiId = styleWikiIdFromMetadata(projectMetadata);
                const referenceImage = assetNeedsSubjectImage(asset?.assetType) ? await resolveAssetReferenceImage(base, token, asset) : '';
                const promptText = String(variant.prompt || variant.description || '');
                const imageModelName = String(tool.modelName || modelName || '');
                // 重新生成一律抽卡：先建候选 → 等出图 → 设为当前图（applyCandidateImage 先归档旧图，归档失败不覆盖）
                const candidate = buildVariantCandidate({ asset, variant, prompt: promptText, modelName: imageModelName, index: 1 });
                const generateBody = buildVariantGenerateBody(tool, {
                  aspect: ratio,
                  assetType: String(asset?.assetType || ''),
                  templateId,
                  styleWikiId,
                  referenceImage,
                });
                const generate = {
                  targetType: 'asset_variant',
                  assetType: String(asset?.assetType || ''),
                  targetScope: 'selected',
                  ...(Number(state.canvasProjectId || projectMetadata.canvasProjectId || 0) ? { canvasProjectId: Number(state.canvasProjectId || projectMetadata.canvasProjectId) } : {}),
                  ...(Number(state.groupId || projectMetadata.projectGroupId || 0) ? { canvasProjectGroupId: Number(state.groupId || projectMetadata.projectGroupId) } : {}),
                  storyProjectId: state.projectId,
                  generationTaskConfig: generateBody.generationTaskConfig,
                };
                const batchRes = await createAssetCandidatesBatch(base, token, state.projectId, {
                  candidates: [candidate],
                  groups: [buildCandidateGroup({ candidate, generate })],
                });
                const rows = parseCandidateBatchResult(batchRes.json?.data || {});
                const row = rows[0] || {};
                candidateId = String(row.candidateId || '');
                taskId = String(row.taskId || '');
                if (batchRes.status < 200 || batchRes.status >= 300 || !rows.length || !taskId || !candidateId) {
                  blockers.push(`抽卡提交失败：HTTP ${batchRes.status} ${String(batchRes.text || '').slice(0, 160)}`);
                } else {
                  estimatedCost = unitCost + mainCost;
                  chargeRun(state, unitCost);
                  let status = 'unknown';
                  try {
                    const statuses = await waitTaskStatuses(base, token, [taskId], { intervalMs: 5000, maxRounds: 120 });
                    status = statuses.get(taskId) || status;
                  } catch (error) {
                    blockers.push(`等待抽卡结果中止：${String(error?.message || error)}（候选已提交 ${candidateId.slice(0, 8)}，可稍后用 myreels_draw_status 查看）`);
                  }
                  if (!blockers.length) {
                    if (status !== 'completed') {
                      blockers.push(`抽卡未完成（${status}）；候选已保留 ${candidateId.slice(0, 8)}，可稍后用 myreels_draw_status 查看/应用`);
                    } else {
                      const task = await httpJson(`${base}/api/v1/tasks/${taskId}`, { token }).catch(() => null);
                      const url = String(task?.json?.data?.resultUrls?.[0]?.url || '');
                      if (!url) {
                        blockers.push(`抽卡完成但没有拿到图片地址（候选 ${candidateId.slice(0, 8)}，可在故事台候选列表查看）`);
                      } else {
                        const fileUserId = Number(await resolveUserFileIdByUrl(base, token, url, taskId, { storyProjectId: state.projectId }).catch(() => '')) || 0;
                        const applied = await applyCandidateImage({
                          base,
                          token,
                          storyProjectId: state.projectId,
                          canvasProjectId: Number(state.canvasProjectId || 0),
                          canvasProjectGroupId: Number(state.groupId || 0),
                          assetId: asset.id,
                          targetType: 'variant',
                          targetVariantId: variant.id,
                          candidateId,
                          candidateVariantType: 'variant_candidate',
                          imageUrl: url,
                          userFileId: fileUserId,
                          taskId,
                          listVariants: async (assetId) => (await httpJsonPaged(`${base}/api/v1/story-assets/${assetId}/variants`, { token })).json?.data?.items || [],
                        }).catch((error) => ({ ok: false, blockers: [String(error?.message || error)] }));
                        if (!applied.ok) {
                          blockers.push(`候选已生成（${candidateId.slice(0, 8)}），但设为当前图失败：${(applied.blockers || []).join('；') || '未知原因'}；旧图保持不动`);
                        } else {
                          regenerated = true;
                          if (applied.archivedCandidateId) archivedCandidateId = String(applied.archivedCandidateId);
                          if (applied.archiveNote) archiveNote = String(applied.archiveNote);
                          const dlId = Number(applied.userFileId || fileUserId || 0);
                          if (dlId) {
                            const dl = await httpJson(`${base}/api/v1/user-files/download/${dlId}`, { token }).catch(() => null);
                            const signed = typeof dl?.json?.data === 'string' ? dl.json.data : '';
                            if (signed) {
                              const buf = await fetchBinary(signed);
                              if (buf) {
                                const dir = layoutOfState(state)?.assetsDir || join(runsRoot(), '.checks', runId);
                                mkdirSync(dir, { recursive: true });
                                imagePath = join(dir, `fixed-${safe(asset?.name)}-${safe(variant.name)}.png`);
                                writeFileSync(imagePath, buf);
                              }
                            }
                          }
                          const appliedAt = new Date().toISOString();
                          updateRunState(runId, (fresh) => ({
                            ...fresh,
                            ...(promptUpdated ? { assetPromptsConfirmed: false, assetPromptsConfirmedAt: null } : {}),
                            lastAdvanceAt: appliedAt,
                            lastDrawAt: appliedAt,
                            candidateDraws: (Array.isArray(fresh.candidateDraws) ? fresh.candidateDraws : []).concat([{ at: appliedAt, candidateId, taskId, status, clientKey: candidate.clientKey }]),
                          }));
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }

      return compactNulls({
        ok: blockers.length === 0,
        runId,
        assetName: String(asset?.name || ''),
        variantName: String(variant?.name || ''),
        variantId: String(variant?.id || ''),
        promptUpdated,
        regenerated,
        confirmed,
        taskId,
        candidateId,
        imagePath,
        estimatedCost,
        blockers,
      });
    },
  });
}
