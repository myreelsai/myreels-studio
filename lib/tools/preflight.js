import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolveEpisodeId, fetchToolsListCached, fetchVariantsByAsset } from '../story/client.js';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { compactNulls, mapConcurrent } from '../core/util.js';
import { isCandidateVariant } from '../story/asset-select.js';
import { buildRefIndex } from '../story/refs.js';
import { shotPreflight, variantPreflight, summarizePreflight } from '../story/preflight.js';
import { loadRules, findRuleForCode } from '../rules/index.js';
import { auditShotContract } from '../story/contract.js';
import { auditDialogueFit } from '../story/dialogue-fit.js';
import { findVideoTool } from '../story/video-model.js';
import { findImageTool } from '../story/image-model.js';
import { voiceGate, resolveAssetVoice, signedUserFileUrl } from '../story/voice.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_preflight',
    description: '生成前检查（免费）：参考图是否齐全/数量超限、提示词是否超模型上限、时长是否需分段、变体文本/图状态、本集出场角色是否都绑定了音色（未绑定会阻塞分镜生成）；只报事实，不生成。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      shotNo: { type: 'number', description: '只查某个分镜（可空=全部分镜）' },
      checkVariants: { type: 'boolean', description: '是否检查资产变体（默认 true）' },
      videoModelSlug: { type: 'string', description: '按指定视频模型检查提示词/参考图/时长上限（可空=项目默认；与 run_advance 显式指定的模型保持一致）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          ready: { type: 'boolean' },
          summary: {
            type: 'object',
            additionalProperties: false,
            properties: {
              total: { type: 'number' },
              errors: { type: 'number' },
              warnings: { type: 'number' },
              infos: { type: 'number' },
              ready: { type: 'boolean' },
            },
          },
          models: {
            type: 'object',
            additionalProperties: false,
            properties: {
              image: { type: 'string' },
              video: { type: 'string' },
              videoMaxDuration: { type: 'number' },
              videoPromptMaxLength: { type: 'number' },
              videoMaxImages: { type: 'number' },
            },
          },
          results: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                scope: { type: 'string' },
                assetId: { type: 'string' },
                name: { type: 'string' },
                shotNo: { type: 'number' },
                assetName: { type: 'string' },
                variantName: { type: 'string' },
                promptLength: { type: 'number' },
                refs: { type: 'number' },
                issues: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      code: { type: 'string' },
                      ruleId: { type: 'string' },
                      level: { type: 'string' },
                      message: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
          blockers: { type: 'array', items: { type: 'string' } },
          voice: {
            type: 'object',
            additionalProperties: false,
            properties: {
              referenced: { type: 'array', items: { type: 'string' } },
              unboundInShots: { type: 'array', items: { type: 'string' } },
              unboundAll: { type: 'array', items: { type: 'string' } },
            },
          },
          rulesLoaded: { type: 'number' },
          manualRules: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                scope: { type: 'string' },
                level: { type: 'string' },
                message: { type: 'string' },
              },
            },
          },
        },
      },
      render(args, value) {
        const lines = [`preflight ${value.runId}: ${value.ready ? '可生成' : '有阻塞'}（error ${value.summary.errors} / warn ${value.summary.warnings} / info ${value.summary.infos}）`];
        lines.push(`- 规则: ${value.rulesLoaded} 条（人工检查 ${value.manualRules.length} 项，生成后由 Agent 看）`);
        lines.push(`- 模型: 图 ${value.models?.image || '?'} / 视频 ${value.models?.video || '?'} / 单段上限 ${value.models?.videoMaxDuration || '?'}s / 提示词上限 ${value.models?.videoPromptMaxLength || '?'} 字`);
        for (const item of value.results) {
          const issues = item.issues || [];
          const errors = issues.filter((i) => i.level === 'error');
          const dialogue = issues.filter((i) => i.code === 'dialogue-overflow');
          if (!errors.length && !dialogue.length) continue;
          const label = item.scope === 'shot'
            ? `分镜 ${item.shotNo}`
            : item.scope === 'character'
              ? `角色 ${item.name || item.assetName || item.assetId}`
              : `${item.assetName}/${item.variantName}`;
          for (const issue of errors) lines.push(`  · ${label}: ${issue.message}`);
          for (const issue of dialogue) lines.push(`  · ${label}（台词）: ${issue.message}`);
        }
        if (!value.ready) lines.push('  → 按上述事实修复（精简提示词/补参考图/换更长时长模型）；默认不拆段，只有明确要求时才拆');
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

      let imageSchema = null;
      let videoSchema = null;
      let imageName = String(state?.settings?.imageModel || cfg.imageModel || '');
      let videoName = String(state?.settings?.videoModelSlug || cfg.videoModelSlug || '');
      let voiceFacts = null;
      const results = [];

      if (state && token && !blockers.length) {
        // 模型目录 / 项目 / 分镜 / 资产互不依赖：并行拉取；变体列表也并发行拉取，避免资产多时线性变慢。
        const episodeKey = await resolveEpisodeId(base, token, state);
        const [toolsRes, projectRes, shotsRes, assetsRes] = await Promise.all([
          fetchToolsListCached(base, token, 400),
          httpJson(`${base}/api/v1/story-projects/${state.projectId}`, { token }),
          httpJsonPaged(`${base}/api/v1/story-episodes/${episodeKey}/shots`, { token }),
          httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token }),
        ]);
        const tools = toolsRes.json?.data?.items || [];
        const projectMeta = projectRes.json?.data?.metadata && typeof projectRes.json.data.metadata === 'object'
          ? projectRes.json.data.metadata
          : {};
        const shotItems = shotsRes.json?.data?.items || [];
        const imageSlug = String(state?.settings?.imageModelSlug || cfg.imageModelSlug || '');
        const configuredImageTool = findImageTool(tools, projectMeta);
        const imageTool = configuredImageTool
          || tools.find((t) => String(t.slug) === imageSlug)
          || tools.find((t) => String(t.modelName) === imageName)
          || null;
        const effectiveImageSlug = String(imageTool?.slug || imageSlug || '');
        const overrideVideoSlug = String(args?.videoModelSlug || '').trim();
        const requestedVideoSlug = overrideVideoSlug || String(state?.settings?.videoModelSlug || cfg.videoModelSlug || '');
        const configuredVideoTool = overrideVideoSlug ? null : findVideoTool(tools, projectMeta);
        const effectiveVideoSlug = String(overrideVideoSlug || configuredVideoTool?.slug || requestedVideoSlug || '');
        const videoTool = (overrideVideoSlug ? tools.find((t) => String(t.slug) === overrideVideoSlug) : null)
          || configuredVideoTool
          || tools.find((t) => String(t.slug) === effectiveVideoSlug)
          || tools.find((t) => String(t.slug) === requestedVideoSlug)
          || null;
        imageSchema = imageTool?.userInputSchema || null;
        videoSchema = videoTool?.userInputSchema || null;
        imageName = String(imageTool?.name || effectiveImageSlug || imageName);
        videoName = String(videoTool?.name || effectiveVideoSlug || videoName);
        if (!imageTool) blockers.push(`图片模型不存在：${effectiveImageSlug || imageName}`);
        if (!videoTool) blockers.push(`视频模型不存在：${effectiveVideoSlug}`);

        const assets = assetsRes.json?.data?.items || [];
        const variantsByAsset = await fetchVariantsByAsset(base, token, assets, { concurrency: 8 });
        const index = buildRefIndex(assets, variantsByAsset);
        // 与 run_advance 同口径：只检查这次要生成的分镜（指定 shotNo 时只看那一镜）。
        const shotNoFilter = Number(args?.shotNo || 0);
        const gateShots = shotNoFilter ? shotItems.filter((shot) => Number(shot.shotNo) === shotNoFilter) : shotItems;
        const voice = voiceGate({ shots: gateShots, assets });
        voiceFacts = voice;
        for (let voiceIndex = 0; voiceIndex < voice.unboundInShots.length; voiceIndex += 1) {
          const name = voice.unboundInShots[voiceIndex];
          results.push({
            scope: 'character',
            assetId: voice.unboundInShotIds[voiceIndex] || '',
            name,
            issues: [{
              code: 'voice-unbound',
              level: 'warn',
              message: `${name} 出现在本集分镜里但还没绑定音色：仍可生成，但不会注入参考音频、跨镜头嗓音可能不一致。建议用户从面板「资产预览」入口绑定（可试听候选或上传自定义音色）`,
            }],
          });
        }
        // 绑了音色但音频文件已丢失（被删除）：按未绑定处理，避免生成出没有音色的分镜。
        const voiceCheckedAssets = assets
          .filter((item) => String(item?.assetType || '') === 'character')
          .map((asset) => ({ asset, resolved: resolveAssetVoice(asset) }))
          .filter(({ asset, resolved }) => resolved?.fileId && voice.referenced.includes(String(asset.displayName || asset.name || '')));
        const voiceSigned = await mapConcurrent(voiceCheckedAssets, 6, async ({ resolved }) => (
          Boolean(await signedUserFileUrl(base, token, resolved.fileId).catch(() => ''))
        ));
        const brokenVoiceNames = voiceCheckedAssets
          .filter((_, index) => !voiceSigned[index])
          .map(({ asset }) => String(asset.displayName || asset.name || ''));
        for (const name of brokenVoiceNames) {
          const asset = assets.find((item) => String(item.displayName || item.name || '') === name);
          results.push({
            scope: 'character',
            assetId: String(asset?.id || ''),
            name,
            issues: [{
              code: 'voice-missing',
              level: 'warn',
              message: `${name} 绑定的音色音频已丢失（可能被删除）：仍可生成，但该角色不会注入参考音频，建议重新生成/上传音色或解绑后重绑`,
            }],
          });
        }

        for (const shot of gateShots) {
          const shotResult = shotPreflight(shot, index, videoSchema);
          const audit = auditShotContract(shot, { maxRefs: 4 });
          const fit = auditDialogueFit(shot, { rates: cfg.speechRates });
          const dialogueIssues = fit.fits ? [] : [{
            code: 'dialogue-overflow',
            level: 'info',
            message: `台词约 ${fit.units} 字 ≈ ${fit.seconds}s，当前 ${fit.duration}s（超出 ${fit.overflowSec}s）；改台词前需用户同意`,
          }];
          results.push({ scope: 'shot', ...shotResult, issues: [...shotResult.issues, ...audit.issues, ...dialogueIssues] });
        }

        if (args?.checkVariants !== false) {
          for (const asset of assets) {
            for (const variant of variantsByAsset.get(asset.id) || []) {
              // 候选快照（抽卡/归档旧图）不是在用变体，不参与“缺少 prompt/图片”等预检（与 asset_detail/asset-select 口径一致）。
              if (isCandidateVariant(variant)) continue;
              results.push({ scope: 'variant', ...variantPreflight(asset, variant, imageSchema) });
            }
          }
        }
      }

      const { rules, manual } = loadRules();
      for (const item of results) {
        for (const issue of item.issues || []) {
          const rule = findRuleForCode(issue.code, rules);
          if (!rule) continue;
          issue.ruleId = rule.id;
          issue.level = rule.level;
        }
      }
      const summary = summarizePreflight(results);
      return compactNulls({
        ok: blockers.length === 0,
        runId,
        ready: summary.ready && blockers.length === 0,
        ...(voiceFacts ? { voice: { referenced: voiceFacts.referenced, unboundInShots: voiceFacts.unboundInShots, unboundAll: voiceFacts.unboundAll } } : {}),
        summary,
        rulesLoaded: rules.length,
        manualRules: manual.map((rule) => ({ id: rule.id, scope: rule.scope, level: rule.level, message: rule.message })),
        models: {
          image: imageName,
          video: videoName,
          videoMaxDuration: Number((videoSchema?.duration?.options || []).map((o) => Number(o.value)).filter((n) => n > 0).reduce((a, b) => Math.max(a, b), 0)) || 0,
          videoPromptMaxLength: Number(videoSchema?.prompt?.maxLength) || 0,
          videoMaxImages: Number(videoSchema?.images?.maxFiles) || 0,
        },
        results,
        blockers,
      });
    },
  });
}
