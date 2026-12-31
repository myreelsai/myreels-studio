import { join } from 'node:path';
import { readdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { budgetGuard, shouldAutoConfirm, retryTargets, pickDuration } from '../decisions.js';
import { DEFAULT_API, configOf, clampParallelism } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged, fetchBinary } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState, updateRunState, projectSpentPoints, stateDir } from '../core/state.js';
import { chargeRun, createBudget, reconcileAnalysisCost } from '../core/spend.js';
import { acquireGlobalSlots, adoptGlobalLeases, consumeGlobalSlot, coverGlobalTasks, globalLimitForConfig, markGlobalRunIdle, releaseGlobalReservation, releaseGlobalTasks, touchGlobalRun } from '../core/global-limits.js';
import { compactNulls, mapConcurrent } from '../core/util.js';
import { buildVariantGenerateBody } from '../story/prompt.js';
import { missingAssetTemplates, missingAssetRatios, resolveAssetTemplateForAsset, styleWikiIdFromMetadata, ratioKeyFor, assetNeedsSubjectImage } from '../story/templates.js';
import { projectSettingsReady } from '../story/analysis.js';
import { auditAssetPrompts } from '../story/asset-audit.js';
import { variantHasImage, assetHasMainImage } from '../story/image-state.js';
import { resolveAssetReferenceImage } from '../story/asset-reference.js';
import { findVideoTool } from '../story/video-model.js';
import { findImageTool as findConfiguredImageTool } from '../story/image-model.js';
import { ensureAssetMainImage } from '../story/ensure-main.js';
import { buildShotVideoItemFromParts, buildShotVideoTaskConfig, resolveShotVideoResolution, resolveShotVideoModelForResolution, resolveShotVideoResolutionFromModel } from '../story/payload.js';
import { planShotVoice, voiceGate, resolveAssetVoice, signedUserFileUrl, stripAutoVoiceReferenceInstructions } from '../story/voice.js';
import { buildRefIndex, compileShotRefs } from '../story/refs.js';
import { planDrawTargets, appliesAssetPromptReview, filterDrawTargetsByInflight, drawTargetLabel } from '../story/draw-targets.js';
import { signMediaUrl, fetchMediaToken } from '../story/media.js';
import { ensureCanvas, resolveUserFileIdByUrl, resolveUserFileIdByTask, syncGeneratedResult, findImageTool, findToolBySlug, submitVariantGenerate, submitShotVideoBatch, resolveEpisodeId, createAssetCandidatesBatch, waitTaskStatuses, fetchToolsListCached, fetchVariantsByAsset } from '../story/client.js';
import { applyCandidateImage } from '../story/apply-candidate.js';
import { evaluateShotReroll, bumpShotReroll, rerollSummaryText, promptReadinessIssues } from '../story/shot-reroll.js';
import { normalizeDrawCount, resolveDrawRequest, selectAutoApplyDraws, buildAssetCandidate, buildVariantCandidate, buildCandidateGroup, parseCandidateBatchResult } from '../story/candidates.js';
import { runRollingPool } from '../story/pool.js';
import { probeMediaDurationSecAsync } from '../media/ffmpeg.js';
import { isAutonomyEnabled } from '../core/autonomy.js';
import assetcheckFactory from './assetcheck.js';
import { hubFor, hubDiagnostics } from '../story/task-hub.js';

// 分镜等待的默认单次时长：每约 3 分钟带进度返回一次，再次调用 run_advance 续查；
// 传 wait=true 可恢复旧行为（一次等到全部完成，最长 40 分钟）。
const SHOT_WAIT_YIELD_MS = 3 * 60 * 1000;
// 统计「项目内其它 run 占用并发名额」的时效窗口（沿用旧口径）。
const SHOT_TASK_SLOT_FRESH_MS = 30 * 60 * 1000;
// 本 run 自己的待收尾任务可用更长窗口接手：视频生成偶发超过 30 分钟时，不能当成新任务重复提交。
const SHOT_TASK_RESUME_MS = 6 * 60 * 60 * 1000;
// 音色样本按文件 id 不可变：时长只测一次，续查/补位时不再重复下载样本。
const voiceDurationCache = new Map();

async function pollTaskStatuses(base, token, taskIds) {
  const ids = [...new Set((taskIds || []).map((id) => String(id || '')).filter(Boolean))];
  const streamed = await hubFor(base, token).poll(ids, { waitMs: 1500 }).catch(() => null);
  if (streamed) return streamed;
  const responses = await Promise.all(ids.map((id) => (
    httpJson(`${base}/api/v1/tasks/${id}`, { token }).catch(() => null)
  )));
  const statuses = new Map();
  ids.forEach((id, index) => {
    const response = responses[index];
    if (response?.status === 404) {
      // 平台任务已不存在（被清理/权限变化）时不能永久当 unknown 挂住 pending；
      // 按失败终态收尾，让变体/分镜释放并在后续调用可重新生成。
      statuses.set(id, 'failed');
      return;
    }
const status = String(response?.json?.data?.status || '');
    statuses.set(id, status || 'unknown');
  });
  return statuses;
}

export default function createTool(config) {
  return defineTool({
        name: 'myreels_run_advance',
        description:
  '推进一次 run：assets=补齐缺图变体（默认并行 50）、shots=逐镜出视频（默认并行 20）。两者都是滚动并发：保持 imageParallelism/videoParallelism 个任务在跑，完成一个立即补下一个，直到本次队列跑完或超时；分镜等待默认每次最多约 3 分钟，返回 stage=SHOTS_RUNNING（ok=true）时表示仍在生成，再次调用同一 runId 会接手在跑任务继续轮询/收尾（已提交任务不会重复提交或扣点），直到返回 SHOTS_DONE/BLOCKED；需要一次等到底传 wait=true（最长 40 分钟）。分镜视频只负责生成：完成后直接按结果收尾，不做抽帧验收、不确认、不自动重抽/抽卡；只有用户明确点名要求重做某个已有视频的分镜时才用 force+shotNos。逐镜独立提示词与角色音色参考（按发声角色逐条注入 audios，并按 WebUI 提交版格式在提示词开头注入「音频参考：角色名的台词配音使用<<<audioN>>>中的音色。」，N 与 audios 下标一一对应）；完成后自愈 shot output。抽卡（draw=true 或 candidates>0）只用于资产图，直接生成新候选图，不做资产提示词审查、不需要 manual 确认（模板/比例/预算等硬约束仍生效）。',
        parameters: {
          runId: { type: 'string', description: 'run_start 返回的 runId' },
          stage: { type: 'string', description: 'assets / shots（默认 assets）' },
          limit: { type: 'number', description: '本次生成的变体总数上限（默认=全部缺图变体；同时在跑的并发数=项目 imageParallelism，默认50）' },
          modelName: { type: 'string', description: '图片模型（默认见 config.imageModel）' },
          imageModelSlug: { type: 'string', description: '图片模型 slug（可空=项目默认；显式指定时按该模型生成，不自动切换）' },
          aspect: { type: 'string', description: '画幅（默认 9:16）' },
          assetType: { type: 'string', description: '只生成某类资产：character/scene/item/creature（可空）' },
          assetName: { type: 'string', description: '只生成某个资产（按名称精确匹配，可空）' },
          assetNames: { type: 'array', items: { type: 'string' }, description: '只生成指定资产列表（按名称精确匹配，可空；与 assetName 可同时使用）' },
          variantName: { type: 'string', description: '只生成某个变体（按变体名精确匹配，可空；配合 assetName 补参考图）' },
          draw: { type: 'boolean', description: '抽卡开关：true = 抽卡且默认每个目标只抽 1 张；assetName 默认只抽该资产主图，不连带变体（要连带传 drawVariants=true）；要走「补缺图」流程时不要传' },
          wait: { type: 'boolean', description: '抽卡：是否同步等待结果（默认 false=异步，提交后立即返回 taskId，之后用 myreels_draw_status 每 30 秒查一次）；分镜：是否一次等到全部完成（默认 false=每次最多等约 3 分钟，返回 SHOTS_RUNNING 后再次调用续查；true=一次等到完成，最长 40 分钟）' },
          submitOnly: { type: 'boolean', description: '仅 assets/shots 补缺图/分镜生成：true=填满当前可用并发槽位后立即返回（不等待模型完成），之后再次调用同一 runId 续查/补位；适合同一会话内同时推进本剧其它集。不改变原有 wait/阻塞行为' },
          autoApply: { type: 'boolean', description: '抽卡完成后是否自动把每个目标最新一张设为当前图（默认 true）；要「抽完自己挑」时传 false' },
          drawVariants: { type: 'boolean', description: '抽卡是否连带该资产的所有变体（默认 false：assetName 只抽资产主图）；只有用户明确说“变体一起抽/所有变体都抽”时才传 true' },
          candidates: { type: 'number', description: '抽卡张数（1~10，默认 1）；只有用户明确说要几张时才传。传了等同开始抽卡，不走「补缺图」流程' },
          videoModelSlug: { type: 'string', description: '视频模型 slug（可空=项目默认；显式指定时按该模型生成，不自动切换）' },
          shotLimit: { type: 'number', description: '本次生成分镜的总数上限（默认=全部待生成；同时在跑的并发数=项目 videoParallelism，默认20）' },
          shotNo: { type: 'number', description: '只处理某个分镜号（可空；用于定点补生成）' },
          shotNos: { type: 'array', items: { type: 'number' }, description: '只处理指定分镜号列表（可空；优先于 shotNo）' },
          force: { type: 'boolean', description: '强制重跑已有视频的分镜（默认 false）；仅在用户明确点名要求重做某个已有视频的分镜时才可用，且应配 shotNos；Agent 不得因生成后抽帧验收而主动重抽' },
          confirmReroll: { type: 'boolean', description: '仅用于用户明确要求重做且已超过单镜重做次数上限时的人工确认；分镜默认生成后不验收、不重抽' },
          retryFailed: { type: 'boolean', description: '资产图失败后自动重试 1 次（默认 false）' },
          strictRefs: { type: 'boolean', description: '参考图有问题时阻止分镜下单（默认 false，只告警）' },
          assetAudit: { type: 'string', description: '资产生成前提示词审计：strict / warn / off（默认 strict）' },
    duration: { type: 'number', description: '视频时长秒（可空：按分镜 durationSeconds 自动选模型支持的档位）' },
    resolution: { type: 'string', description: '分镜视频分辨率档位（如 480P / 720P / 1080P；可空=模型 schema 默认值；会按当前模型 schema 选项校验，不支持则阻止下单）' },
    videoParams: { type: 'object', additionalProperties: true, description: '可选：按当前模型 schema 覆盖可见的非媒体生成参数（如 sound、parameter_mode、task_type、negative_prompt 或可见子模型字段 model）；会校验字段/选项，未知或固定内部字段会阻止下单' },
    budgetPoints: { type: 'number', description: '本次预算覆盖（可空=用 state 里的预算）' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean' },
              runId: { type: 'string' },
              stage: { type: 'string' },
              generatedCount: { type: 'number' },
              syncedCount: { type: 'number' },
              healedCount: { type: 'number' },
              confirmedCount: { type: 'number' },
              estimatedCost: { type: 'number' },
              autoApplied: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    clientKey: { type: 'string' },
                    candidateId: { type: 'string' },
                    target: { type: 'string' },
                    variantId: { type: 'string' },
                    ok: { type: 'boolean' },
                    method: { type: 'string' },
                    imageUrl: { type: 'string' },
                    error: { type: 'string' },
                  },
                },
              },
              draws: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    clientKey: { type: 'string' },
                    candidateId: { type: 'string' },
                    taskId: { type: 'string' },
                    status: { type: 'string' },
                    url: { type: 'string' },
                    error: { type: 'string' },
                  },
                },
              },
              message: { type: 'string' },
              tasks: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    variantId: { type: 'string' },
                    taskId: { type: 'string' },
                    status: { type: 'string' },
                  },
                },
              },
              blockers: { type: 'array', items: { type: 'string' } },
              refIssues: { type: 'array', items: { type: 'string' } },
              durations: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    shotNo: { type: 'number' },
                    target: { type: 'number' },
                    chosen: { type: 'number' },
                  },
                },
              },
    durationWarnings: { type: 'array', items: { type: 'string' } },
    resolution: { type: 'string' },
              promptWarnings: { type: 'array', items: { type: 'string' } },
        voiceWarnings: { type: 'array', items: { type: 'string' } },
        warnings: { type: 'array', items: { type: 'string' } },
        skippedInflightTargets: { type: 'array', items: { type: 'string' } },
        visualCheck: {
          type: 'object',
          additionalProperties: false,
          properties: {
            variants: { type: 'number' },
            issues: { type: 'number' },
            error: { type: 'string' },
          },
        },
        statusDiag: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sseConnections: { type: 'number' },
            sseEvents: { type: 'number' },
            sseFailures: { type: 'number' },
            httpVerifications: { type: 'number' },
            usedSse: { type: 'boolean' },
          },
        },
              voice: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  shots: { type: 'number' },
                  withAudio: { type: 'number' },
                  textOnly: { type: 'number' },
                  unbound: { type: 'array', items: { type: 'string' } },
                  capped: { type: 'array', items: { type: 'string' } },
                  promptSkipped: { type: 'array', items: { type: 'number' } },
                  noAudioModel: { type: 'boolean' },
                  firstFrameOnly: { type: 'boolean' },
                  referenced: { type: 'array', items: { type: 'string' } },
                  unboundAll: { type: 'array', items: { type: 'string' } },
                  blocked: { type: 'boolean' },
                  blockedNames: { type: 'array', items: { type: 'string' } },
              brokenNames: { type: 'array', items: { type: 'string' } },
              invalidNames: { type: 'array', items: { type: 'string' } },
                },
              },
            },
          },
          render(args, value) {
            const lines = [];
            lines.push(`advance ${value.runId}: ${value.stage}（生成 ${value.generatedCount} 张，回写 ${value.syncedCount} 个，自愈 ${value.healedCount || 0} 个 output，确认 ${value.confirmedCount || 0} 个）`);
  if (value.estimatedCost) lines.push(`- 预估消耗: ${value.estimatedCost} 点`);
  if (value.resolution) lines.push(`- 分辨率: ${value.resolution}`);
            if (value.draws?.length) {
              const done = value.draws.filter((row) => row.status === 'completed').length;
              lines.push(`- 抽卡: ${value.draws.length} 张（完成 ${done}），候选已进平台的「候选列表」，用 myreels_asset_apply 应用选中的那张`);
              for (const row of value.draws.slice(0, 12)) {
                lines.push(`  · ${row.clientKey} → 候选 ${String(row.candidateId || '').slice(0, 8)} / task ${String(row.taskId || '').slice(0, 8)} ${row.status}${row.url ? ` ${row.url.slice(0, 60)}` : ''}`);
              }
              if (value.draws.length > 12) lines.push(`  · …另外 ${value.draws.length - 12} 张（完整列表见工具返回值）`);
              if (value.autoApplied?.length) {
                const okCount = value.autoApplied.filter((row) => row.ok).length;
                lines.push(`- 已自动设为当前图: ${okCount}/${value.autoApplied.length}（默认自动设图，传 autoApply=false 可改为自己挑）`);
                for (const row of value.autoApplied) lines.push(`  · ${row.target === 'main' ? '主图' : row.variantId.slice(0, 8)} ← 候选 ${String(row.candidateId || '').slice(0, 8)} ${row.ok ? 'ok' : `失败: ${row.error || ''}`}`);
              }
            }
            if (value.message) lines.push(`- ${value.message}`);
            for (const warning of value.warnings || []) lines.push(`  ! ${warning}`);
            for (const t of value.tasks || []) {
              lines.push(`  · ${t.variantId.slice(0, 8)} → task ${t.taskId.slice(0, 8)} ${t.status}`);
            }
            if (value.durations?.length) {
              for (const d of value.durations) lines.push(`  · 分镜 ${d.shotNo}: 目标 ${d.target || '-'}s → 采用 ${d.chosen}s`);
            }
            if (value.durationWarnings?.length) {
              for (const w of value.durationWarnings) lines.push(`  ! 时长: ${w}`);
            }
            if (value.promptWarnings?.length) {
              for (const w of value.promptWarnings) lines.push(`  ! 提示词: ${w}`);
            }
            const voice = value.voice;
            if (voice?.shots) {
              lines.push(`- 音色: ${voice.withAudio}/${voice.shots} 个分镜带角色参考音频${voice.noAudioModel ? '（模型无 audios 字段，仅注入文字音色）' : ''}${voice.firstFrameOnly ? '（模型只支持首尾帧，首尾帧与参考音频互斥，仅注入文字音色）' : ''}${voice.textOnly ? `（${voice.textOnly} 处只用文字音色描述）` : ''}`);
              for (const warning of value.voiceWarnings || []) lines.push(`  ! 音色: ${warning}`);
              if (voice.blocked) lines.push('  → 建议用户从面板「资产预览」入口先绑定（可试听候选或上传自定义音色），不绑定也能生成');
            if (voice.brokenNames?.length) lines.push(`  ! 音色文件已丢失（绑定指向的音频不存在）: ${voice.brokenNames.join('、')}，请重新生成/上传`);
            if (voice.invalidNames?.length) lines.push(`  ! 音色参考音频不符合当前模型时长约束，本次未注入: ${voice.invalidNames.join('、')}`);
              if (voice.unbound?.length) lines.push(`  ! 未绑定音色的发声角色: ${voice.unbound.join('、')}（myreels_voice 可列候选并绑定）`);
              if (voice.capped?.length) lines.push(`  ! 超出参考音频上限未带: ${voice.capped.join('、')}`);
              if (voice.promptSkipped?.length) lines.push(`  ! 提示词接近模型上限，未加音色说明行: 分镜 ${voice.promptSkipped.join('、')}`);
            }
    if (value.refIssues?.length) {
      for (const issue of value.refIssues) lines.push(`  ! 参考图: ${issue}`);
    }
    if (value.visualCheck) {
      lines.push(value.visualCheck.error
        ? `  ! 视觉资产检查包未生成: ${value.visualCheck.error}`
        : `  · 视觉资产检查包: ${value.visualCheck.variants || 0} 个新变体 / ${value.visualCheck.issues || 0} 个事实问题（请 Agent 结合图片核对）`);
    }
    if (value.statusDiag) {
      lines.push(`  · 状态通道: SSE连接${value.statusDiag.sseConnections || 0} / 事件${value.statusDiag.sseEvents || 0} / 降级${value.statusDiag.usedSse ? '否' : '是'}`);
    }
            if (value.blockers?.length) {
              for (const b of value.blockers) lines.push(`  · ${b}`);
            }
            return [{ type: 'text', text: lines.join('\n') }];
          },
        },
        async execute(args) {
          const cfg = configOf(config);
          const base = apiBaseOf(config);
          const creds = credentialsOf(cfg);
          const runId = String(args?.runId || '');
          const stage = String(args?.stage || 'assets');
          const blockers = [];
          const tasks = [];
          let syncedCount = 0;
          let healedCount = 0;
          const refIssues = [];
          const durationPlan = [];
          const durationWarnings = [];
  const promptWarnings = [];
  let appliedResolution = '';
          // 音色：未绑定只提示（不阻止下单），绑了才按分镜台词注入参考音频（≤ schema 上限）+ 一句音色映射。
          // 由 Agent 决定绑哪个音色；voice.blocked 仅表示"本集有未绑定角色"这个事实。
          const voiceWarnings = [];
            const voiceSummary = { shots: 0, withAudio: 0, textOnly: 0, unbound: [], capped: [], promptSkipped: [], noAudioModel: false, firstFrameOnly: false, referenced: [], unboundAll: [], blocked: false, blockedNames: [], brokenNames: [], invalidNames: [] };
          let confirmedCount = 0;
          let needHuman = false;
          let message = '';
          let shotsAllDone = false;
          let shotsRunning = false;
          let assetsRunning = false;
          let shotFailedCount = 0;
          let chargedThisCall = 0;
          let imageCost = cfg.unitCost.image;
let ensuredMainCount = 0;
let statusDiag;
          let videoCost = cfg.unitCost.video;
          const force = args?.force === true;

          const state = readRunState(runId);
          if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
          if (stage !== 'assets' && stage !== 'shots') blockers.push(`stage=${stage} 暂未实现（支持 assets / shots）`);

          const token = await loginToken(base, creds);
          if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');

          let tool = null;
          let projectMeta = {};
          if (state && token) {
            const projectRes = await httpJson(`${base}/api/v1/story-projects/${state.projectId}`, { token });
            projectMeta = projectRes.json?.data?.metadata && typeof projectRes.json.data.metadata === 'object' ? projectRes.json.data.metadata : {};
    if (!projectSettingsReady(projectMeta)) blockers.push('请先到任务列表打开项目设置并保存，完成项目设置后再生成资产/分镜');
            await reconcileAnalysisCost(base, token, state);
          }
          const imageParallelism = clampParallelism('image', projectMeta.imageParallelism);
          const videoParallelism = clampParallelism('video', projectMeta.videoParallelism);
          const imageSlug = String(args?.imageModelSlug || projectMeta.imageModelSlug || state?.settings?.imageModelSlug || cfg.imageModelSlug || '');
          const imageName = String(args?.modelName || state?.settings?.imageModel || cfg.imageModel || '');
          if (state && token && !blockers.length) {
            const imageToolsRes = await fetchToolsListCached(base, token, 500);
            const imageToolItems = imageToolsRes.json?.data?.items || [];
            const requestedImageRef = String(args?.imageModelSlug || '').trim() || String(args?.modelName || '').trim();
            // 显式指定图片模型时优先使用，不能因为项目默认值存在就忽略调用方选择。
            const configuredImageTool = requestedImageRef
              ? findConfiguredImageTool(imageToolItems, {}, requestedImageRef)
              : findConfiguredImageTool(imageToolItems, projectMeta);
            if (requestedImageRef && !configuredImageTool) {
              blockers.push(`图片模型不存在：${requestedImageRef}`);
            } else {
              const effectiveImageSlug = String(configuredImageTool?.slug || imageSlug || '');
              tool = configuredImageTool
                || (effectiveImageSlug ? await findToolBySlug(base, token, effectiveImageSlug) : await findImageTool(base, token, imageName));
              if (!tool) blockers.push(`图片模型不存在：${effectiveImageSlug || imageName}`);
            }
            imageCost = Number(tool?.estimatedCost) || cfg.unitCost.image;
          }

          const effectiveAssetReview = String(projectMeta.assetReview || state?.settings?.assetReview || 'manual');
          const assetPromptReviewApplies = appliesAssetPromptReview(stage, args);
          if (stage === 'shots' && state && effectiveAssetReview === 'manual' && (!state.assetsConfirmed || state.assetsConfirmedBy !== 'user')) {
            blockers.push('manual 模式：资产图需要用户本人确认，确认时传 myreels_run_confirm(confirmedBy="user") 后才能生成分镜');
          }

          if (state && token && stage === 'shots' && !blockers.length) {
            // 分镜、项目、模型目录、资产四个接口互不依赖：并行拉取，减少提交前的串行等待。
            const episodeKey = await resolveEpisodeId(base, token, state);
            const [epShots, projForVideo, toolsRes, assetsRes] = await Promise.all([
              httpJsonPaged(`${base}/api/v1/story-episodes/${episodeKey}/shots`, { token }),
              httpJson(`${base}/api/v1/story-projects/${state.projectId}`, { token }),
              fetchToolsListCached(base, token, 400),
              httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token }),
            ]);
            const shots = epShots.json?.data?.items || [];
            const videoRatio = String(projForVideo.json?.data?.metadata?.defaultVideoRatio || state.settings?.aspect || cfg.defaultAspect);
            const shotCfg = { ...cfg, defaultAspect: videoRatio };
            if (!shots.length) blockers.push('该集没有分镜');
            const toolItems = toolsRes.json?.data?.items || [];
            const projectPendingTaskIds = (() => {
              const ids = new Set();
              const now = Date.now();
              try {
                for (const file of readdirSync(stateDir())) {
                  if (!file.endsWith('.json')) continue;
                  let candidate;
                  try { candidate = readRunState(file.replace(/\.json$/i, '')); } catch { continue; }
                  if (!candidate || candidate.projectId !== state.projectId) continue;
                  for (const t of Array.isArray(candidate.shotTasks) ? candidate.shotTasks : []) {
                    const status = String(t.status || '');
                    if (!['pending', 'processing', 'running'].includes(status)) continue;
                    const at = Date.parse(String(t.submittedAt || ''));
                    if (Number.isFinite(at) && now - at >= SHOT_TASK_SLOT_FRESH_MS) continue;
                    if (t.taskId) ids.add(String(t.taskId));
                  }
                }
              } catch { /* state dir may not exist on first run */ }
              return ids;
            })();
            const requestedShotLimit = Number(args?.shotLimit || 0);
            const requestedNos = Array.isArray(args?.shotNos)
              ? args.shotNos.map((n) => Number(n)).filter(Number.isFinite)
              : args?.shotNo
                ? [Number(args.shotNo)].filter(Number.isFinite)
                : [];
            let remainingShots = requestedNos.length
              ? shots.filter((s) => requestedNos.includes(Number(s.shotNo)))
              : shots;
            const hasShotVideo = (shot) => {
              if (String(shot?.url || '').trim()) return true;
              const latest = shot?.outputs?.latestVideo;
              return latest?.status === 'completed' && Boolean(latest?.url || latest?.userFileId);
            };
            if (!force) remainingShots = remainingShots.filter((s) => !hasShotVideo(s));
            // 整集是否真的全部有视频（用于防止“只查了已完成的某镜”就把整集误标为 SHOTS_DONE）。
            const allShotsHaveVideo = shots.length > 0 && shots.every((s) => hasShotVideo(s));
            // 默认把本次待生成的分镜全部交给滚动池，并发由 videoParallelism 控制；显式 shotLimit 才是总量上限。
            let targetShots = remainingShots.slice(0, requestedShotLimit > 0 ? requestedShotLimit : remainingShots.length);
            const nowMs = Date.now();
            // 本 run 仍在跑的分镜任务：不再只是阻断，而是接手继续轮询/收尾。
            // 这样每次调用只等一小段（默认约 3 分钟）就会带着进度返回，再次调用续查即可，
            // 已提交任务不会重复提交、也不会重复扣点。
            const resumeEntries = (Array.isArray(state.shotTasks) ? state.shotTasks : [])
              .filter((t) => ['pending', 'processing', 'running'].includes(String(t.status || '')))
              .filter((t) => {
                const at = Date.parse(String(t.submittedAt || ''));
                return !Number.isFinite(at) || nowMs - at < SHOT_TASK_RESUME_MS;
              })
              .map((t) => ({ shotId: String(t.shotId || ''), taskId: String(t.taskId || '') }))
              .filter((t) => t.shotId && t.taskId)
              .map((t) => ({ taskId: t.taskId, itemId: t.shotId, shotId: t.shotId }));
            // 只接手本集仍然存在的分镜；找不到分镜的旧任务不纳入本次轮询。
            const shotIdSet = new Set(shots.map((s) => String(s.id)));
            const resumeList = resumeEntries.filter((t) => shotIdSet.has(t.shotId));
            const pendingShotIds = new Set(resumeList.map((t) => t.shotId));
            if (pendingShotIds.size) {
              targetShots = targetShots.filter((s) => !pendingShotIds.has(String(s.id)));
            }
            // 项目内其它 run 的在跑任务仍占用并发额度；本 run 接手的任务不重复计数。
            const resumedTaskIds = new Set(resumeList.map((t) => t.taskId));
            const otherPendingCount = [...projectPendingTaskIds].filter((id) => !resumedTaskIds.has(id)).length;
            if (otherPendingCount >= videoParallelism) {
              blockers.push(`项目视频并行数已满（${videoParallelism}），等待已有任务完成`);
            }
            // 显式重做闸门：默认生成不重抽；只有调用方传 force（用户明确点名重做）才检查单镜重做上限。
            let rerollBlocked = false;
            let rerollBlockedCount = 0;
            if (force && targetShots.length) {
              const rerollMap = state.shotRerolls && typeof state.shotRerolls === 'object' ? state.shotRerolls : {};
              const blockedRerolls = [];
              targetShots = targetShots.filter((shot) => {
                if (!hasShotVideo(shot)) return true;
                const used = Number((rerollMap[String(shot.shotNo)] || {}).count || 0);
                const verdict = evaluateShotReroll({ used, confirmed: args?.confirmReroll === true });
                if (verdict.allow) return true;
                blockedRerolls.push('分镜 ' + shot.shotNo + '：' + verdict.reason);
                return false;
              });
              if (blockedRerolls.length) {
                rerollBlocked = true;
                rerollBlockedCount = blockedRerolls.length;
                blockers.push(...blockedRerolls);
              }
            }
            if (!targetShots.length) {
              if (!resumeList.length && !rerollBlocked) {
                if (allShotsHaveVideo) {
                  updateRunState(runId, { shotsDone: true, stage: 'SHOTS_DONE' });
                  shotsAllDone = true;
                }
              }
            }
            const projectVideoMeta = projForVideo.json?.data?.metadata && typeof projForVideo.json.data.metadata === 'object'
              ? projForVideo.json.data.metadata
              : {};
            const requestedSlug = String(args?.videoModelSlug || '');
            const resolvedVideoTool = findVideoTool(toolItems, projectVideoMeta, requestedSlug);
            const videoSlug = String(resolvedVideoTool?.slug || requestedSlug || projectVideoMeta.videoModelSlug || state.settings?.videoModelSlug || cfg.videoModelSlug || '');
            const videoTool = resolvedVideoTool
              || toolItems.find((x) => x.slug === videoSlug)
              || toolItems.find((x) => String(x.modelName) === videoSlug)
              || null;
            if (!videoTool) blockers.push(`视频模型不存在：${videoSlug}`);
            videoCost = Number(videoTool?.estimatedCost) || cfg.unitCost.video;
            if (videoTool) {
              shotCfg.videoModel = String(videoTool.modelName && videoTool.modelName !== '{{model}}' ? videoTool.modelName : (videoTool.name || videoTool.slug || shotCfg.videoModel));
              shotCfg.videoModelSlug = String(videoTool.slug || videoSlug);
            }
            shotCfg.videoSchema = videoTool?.userInputSchema || null;
  const videoSchema = videoTool?.userInputSchema || {};
  const hasVideoRatio = ['aspect_ratio', 'ratio', 'aspectRatio', 'image_aspect_ratio', 'output_aspect_ratio'].some((k) => Object.prototype.hasOwnProperty.call(videoSchema, k));
  const hasVideoDuration = ['duration', 'duration_seconds', 'target_duration_seconds', 'end_seconds', 'max_clip_seconds'].some((k) => Object.prototype.hasOwnProperty.call(videoSchema, k));
  if (videoTool && !hasVideoRatio) blockers.push(`视频模型 ${videoSlug} 不支持画幅控制（schema 无 ratio/aspect 字段），拒绝生成以免画幅失效`);
  if (videoTool && !hasVideoDuration) blockers.push(`视频模型 ${videoSlug} 不支持时长控制（schema 无 duration 字段），拒绝生成`);
  // 模型缺失或 schema 不满足画幅/时长硬约束时绝不能继续提交（旧代码只记 blocker 仍可能进入下单分支）。
  const videoModelBlocked = !videoTool || (videoTool && (!hasVideoRatio || !hasVideoDuration));
  const requestedResolution = String(args?.resolution || '').trim();
  const resolutionChoice = resolveShotVideoResolution(videoSchema, requestedResolution);
  let resolutionBlocked = false;
  if (requestedResolution) {
    if (!resolutionChoice.supported) {
      resolutionBlocked = true;
      blockers.push(`视频模型 ${videoSlug} 不支持指定分辨率（schema 无 resolution 字段）`);
    } else if (!resolutionChoice.value) {
      resolutionBlocked = true;
      const choices = resolutionChoice.options.map((option) => option.value).join(' / ') || '模型未提供可选档位';
      blockers.push(`分辨率 ${requestedResolution} 不受 ${videoSlug} 支持；可选：${choices}`);
    } else {
      shotCfg.resolution = resolutionChoice.value;
      appliedResolution = resolutionChoice.value;
    }
  }
  const extraInputs = {};
  let extraParamsBlocked = false;
  const protectedVideoParamKeys = new Set([
    'prompt', 'images', 'reference_images', 'image1', 'image2', 'image3', 'image4',
    'videos', 'video', 'audios', 'audio', 'audio_voice',
    'duration', 'duration_seconds', 'target_duration_seconds', 'end_seconds', 'max_clip_seconds',
    'aspect_ratio', 'ratio', 'aspectRatio', 'image_aspect_ratio', 'output_aspect_ratio',
    'resolution', 'optimizePrompt', 'optimize_prompt',
  ]);
  const rawVideoParams = args?.videoParams;
  if (rawVideoParams !== undefined && rawVideoParams !== null) {
    if (typeof rawVideoParams !== 'object' || Array.isArray(rawVideoParams)) {
      extraParamsBlocked = true;
      blockers.push('videoParams 必须是对象');
    } else {
      for (const [key, value] of Object.entries(rawVideoParams)) {
        if (value === undefined || value === null || value === '') continue;
        if (protectedVideoParamKeys.has(key)) {
          extraParamsBlocked = true;
          blockers.push(`videoParams 不支持覆盖 ${key}（请使用对应顶层参数或固定策略）`);
          continue;
        }
        const field = videoSchema?.[key];
        if (!field || typeof field !== 'object') {
          extraParamsBlocked = true;
          blockers.push(`当前视频模型 ${videoSlug} 不支持参数 ${key}`);
          continue;
        }
        if (field.hidden === true) {
          extraParamsBlocked = true;
          blockers.push(`参数 ${key} 为 ${videoSlug} 的模型内部字段，不支持显式指定`);
          continue;
        }
        const fieldType = String(field.type || '');
        if (['image', 'images', 'video', 'videos', 'audio', 'audios'].includes(fieldType)) {
          extraParamsBlocked = true;
          blockers.push(`参数 ${key} 是媒体字段，不能通过 videoParams 覆盖`);
          continue;
        }
        let normalized = value;
        if (Array.isArray(field.options) && field.options.length) {
          const wanted = String(value).trim().toLowerCase();
          const option = field.options.find((rawItem) => {
            const item = typeof rawItem === 'object' && rawItem !== null
              ? rawItem
              : { value: rawItem, label: rawItem };
            const optionValue = String(item?.value ?? item?.label ?? '').trim().toLowerCase();
            const optionLabel = String(item?.label ?? item?.value ?? '').trim().toLowerCase();
            return optionValue === wanted || optionLabel === wanted;
          });
          if (!option) {
            extraParamsBlocked = true;
            const choices = field.options.map((rawItem) => {
              const item = typeof rawItem === 'object' && rawItem !== null
                ? rawItem
                : { value: rawItem, label: rawItem };
              return String(item?.value ?? item?.label ?? '');
            }).filter(Boolean).join(' / ');
            blockers.push(`参数 ${key}=${String(value)} 不受 ${videoSlug} 支持；可选：${choices}`);
            continue;
          }
          normalized = typeof option === 'object' && option !== null
            ? (option.value ?? option.label ?? value)
            : option;
          } else if (fieldType === 'number') {
            const numeric = Number(value);
            if (!Number.isFinite(numeric)) {
              extraParamsBlocked = true;
              blockers.push(`参数 ${key} 必须是数字`);
              continue;
            }
            normalized = numeric;
          } else if (fieldType === 'switch' || fieldType === 'boolean') {
            normalized = value === true || value === 1 || ['true', '1', 'on', 'yes'].includes(String(value).trim().toLowerCase());
          }
        extraInputs[key] = normalized;
      }
    }
  }
  if (appliedResolution && !extraInputs.model) {
    const syncedModel = resolveShotVideoModelForResolution(videoSchema, appliedResolution);
    if (syncedModel) extraInputs.model = syncedModel;
  }
  if (extraInputs.model) {
    const modelResolution = resolveShotVideoResolutionFromModel(videoSchema, extraInputs.model);
    if (modelResolution && appliedResolution && modelResolution !== appliedResolution) {
      extraParamsBlocked = true;
      blockers.push(`videoParams.model=${extraInputs.model} 对应分辨率 ${modelResolution}，与 resolution=${appliedResolution} 冲突`);
    } else if (modelResolution && !appliedResolution) {
      shotCfg.resolution = modelResolution;
      appliedResolution = modelResolution;
    }
  }
  shotCfg.extraInputs = extraInputs;
  const requiredImageSlotCount = ['image1', 'image2', 'image3', 'image4'].filter((key) =>
    videoSchema?.[key]?.required === true && videoSchema?.[key]?.default === undefined,
  ).length;
  let imageSlotBlocked = false;
            const assetItems = assetsRes.json?.data?.items || [];
            // 平台返回的 imageUrl 可能是相对路径（private/...），必须补成当前站点的
            // 可访问地址，否则任务里提交的参考图模型侧拉不到，等于没带图。
            // 变体列表与逐个变体换签名都改为有界并发，避免资产多时按个数线性变慢；结果口径不变。
            const variantsByAsset = await fetchVariantsByAsset(base, token, assetItems, { concurrency: 8 });
            const signJobs = [];
            for (const asset of assetItems) {
              const variants = (variantsByAsset.get(asset.id) || []).map((v) => ({ ...v }));
              variantsByAsset.set(asset.id, variants);
              for (const variant of variants) {
                if (variant.userFileId) signJobs.push(variant);
              }
            }
            await mapConcurrent(signJobs, 8, async (variant) => {
              const dl = await httpJson(`${base}/api/v1/user-files/download/${variant.userFileId}`, { token });
              const signed = dl.json?.data;
              if (typeof signed === 'string' && signed.startsWith('http')) variant.imageUrl = signed;
            });
            let mediaToken = null;
            for (const variants of variantsByAsset.values()) {
              if (!variants.some((v) => v.imageUrl && !/^https?:\/\//i.test(String(v.imageUrl)))) continue;
              if (mediaToken === null) mediaToken = await fetchMediaToken(base, token);
              for (const variant of variants) {
                if (variant.imageUrl && !/^https?:\/\//i.test(String(variant.imageUrl))) {
                  variant.imageUrl = signMediaUrl(variant.imageUrl, mediaToken, base);
                }
              }
            }
            const refIndex = buildRefIndex(assetItems, variantsByAsset);
            const durationOptions = ((videoTool?.userInputSchema?.duration?.options) || [])
              .map((o) => Number(o.value))
              .filter((n) => Number.isFinite(n) && n > 0)
              .sort((a, b) => a - b);
            const maxDuration = durationOptions.length ? durationOptions[durationOptions.length - 1] : 0;
            const overrideDuration = Number(args?.duration || 0);
            let durationBlocked = false;
            // 音色门禁：本集分镜出场的角色必须都已绑定音色，否则不下单（避免同角色跨镜头嗓音不一致）。
            const gate = voiceGate({ shots: targetShots, assets: assetItems });
            voiceSummary.referenced = gate.referenced;
            voiceSummary.unboundAll = gate.unboundAll;
            const voiceBlocked = gate.blocked;
            voiceSummary.blocked = voiceBlocked;
            voiceSummary.blockedNames = gate.unboundInShots;
            if (voiceBlocked) {
              // 推荐而非强制：未绑定不阻止生成，只提示嗓音可能不一致
              voiceWarnings.push(`本集分镜出场角色 ${gate.unboundInShots.join('、')} 还没绑定音色：照常生成，但这些角色不会注入参考音频，同一角色跨镜头嗓音可能不一致；建议让用户从面板「资产预览」入口绑定`);
            }
            // 用户上传的音色（voiceFileId）每次生成前换新签名地址；公有音色库 URL 直接使用。
            const voiceSignedUrls = new Map();
            const canSendAudio = Boolean(videoSchema?.audios || videoSchema?.audio);
            if (canSendAudio) {
              const voiceBroken = [];
              const invalidVoice = [];
              // 从模型 schema 描述读取参考音频单段时长范围（如「单段 2–45 秒」）；不满足会导致整条视频任务被平台拒绝。
              const audioRangeMatch = String(videoSchema?.audios?.description || '').match(/单段\s*(\d+)\s*(?:[–—\-~至到]\s*(\d+))?\s*秒/);
              const audioMinSec = audioRangeMatch ? Number(audioRangeMatch[1]) : 0;
              const audioMaxSec = audioRangeMatch ? Number(audioRangeMatch[2] || audioRangeMatch[1]) : 0;
              await Promise.all(assetItems
                .filter((asset) => String(asset?.assetType || '') === 'character')
                .map(async (asset) => {
                  const resolved = resolveAssetVoice(asset);
                  // 私有媒体一律重新签名；story-user-file:<id> 同样在这里换成下载地址。
                  if (!resolved?.fileId) return;
                  const signed = await signedUserFileUrl(base, token, resolved.fileId).catch(() => '');
                  if (signed) {
                    let duration = 0;
                    if (audioMinSec > 0 && audioMaxSec > 0) {
                      const durationKey = `${base}|${resolved.fileId}`;
                      duration = voiceDurationCache.get(durationKey) || 0;
                      const buf = duration ? null : await fetchBinary(signed).catch(() => null);
                      if (buf?.length) {
                        const tmpFile = join(tmpdir(), `myreels-voice-check-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
                        try {
                          writeFileSync(tmpFile, buf);
                          duration = await probeMediaDurationSecAsync(tmpFile);
                          if (duration > 0) voiceDurationCache.set(durationKey, duration);
                        } finally {
                          try { unlinkSync(tmpFile); } catch { /* ignore */ }
                        }
                      }
                    }
                    if (duration > 0 && (duration < audioMinSec || duration > audioMaxSec)) {
                      invalidVoice.push(`${String(asset.displayName || asset.name || '')}（${duration.toFixed(1)}s，要求 ${audioMinSec}–${audioMaxSec}s）`);
                    } else {
                      voiceSignedUrls.set(asset.id, signed);
                    }
                  }
                  else voiceBroken.push(String(asset.displayName || asset.name || ''));
                }));
              voiceSummary.invalidNames = invalidVoice;
              if (invalidVoice.length) {
                voiceWarnings.push(`参考音频时长不符合当前模型要求，本次不注入这些音色（改用文字音色描述，照常生成）：${invalidVoice.join('、')}；建议重新生成/上传 2–45 秒音色样本`);
              }
              // 绑了但音频文件已丢失（被删除）：当作没绑定，否则会静默生成没有音色的分镜。
              const brokenInShots = voiceBroken.filter((name) => gate.referenced.includes(name));
              voiceSummary.brokenNames = brokenInShots;
              if (brokenInShots.length) {
                // 与「未绑定」同一口径：只提示，不阻止生成（这些角色只是不会注入参考音频）
                voiceWarnings.push(`音色文件不可用：${brokenInShots.join('、')} 绑定的音频已经丢失（可能被删除），本次不会注入参考音频；建议重新生成/上传音色，或先解绑再重绑`);
              }
            }
            const generationItems = targetShots.map((shot) => {
              const compiled = compileShotRefs(shot.prompt || shot.description, refIndex);
              // 与 WebUI 一致：先剥掉旧数据里被回存的自动音色参考指令，再按当前绑定重新注入，避免重复/编号错位。
              const basePrompt = stripAutoVoiceReferenceInstructions(compiled.prompt);
              // 双保险：解析出的图统一为绝对地址（个别变体可能仍带相对路径）
      const refImages = (compiled.images || [])
                .map((url) => (/^https?:\/\//i.test(String(url)) ? String(url) : signMediaUrl(url, mediaToken || '', base)))
        .filter(Boolean);
      if (requiredImageSlotCount > 0 && refImages.length < requiredImageSlotCount) {
        imageSlotBlocked = true;
        blockers.push(`分镜 ${shot.shotNo} 的模型 ${videoSlug} 需要至少 ${requiredImageSlotCount} 张参考图（固定槽位 image1..image4），当前仅 ${refImages.length} 张`);
      }
              for (const issue of compiled.issues) {
                refIssues.push(`分镜 ${shot.shotNo}：${issue.variant || issue.asset}（${issue.status}）`);
              }
              const target = Number(shot.durationSeconds) || 0;
              const chosen = pickDuration(target, durationOptions, overrideDuration);
              durationPlan.push({ shotNo: shot.shotNo, target, chosen });
              if (maxDuration && target > maxDuration) {
                if (overrideDuration > 0 && overrideDuration <= maxDuration) {
                  durationWarnings.push(`分镜 ${shot.shotNo} 目标 ${target}s，已按显式 duration=${overrideDuration}s 截到模型上限`);
                } else {
                  durationBlocked = true;
                  blockers.push(`分镜 ${shot.shotNo} 目标 ${target}s 超过 ${videoSlug} 单段上限 ${maxDuration}s；不会自动切换模型，请显式指定支持该时长的 videoModelSlug、用 myreels_shot_split 拆短，或显式指定不超过 ${maxDuration}s 的 duration`);
                }
              }
              const voicePlan = planShotVoice(shot, { assets: assetItems, schema: videoSchema, prompt: basePrompt, voiceUrls: voiceSignedUrls });
              voiceSummary.shots += 1;
              if (voicePlan.facts.audios) voiceSummary.withAudio += 1;
              voiceSummary.textOnly += Number(voicePlan.facts.textOnly) || 0;
              for (const name of voicePlan.facts.unbound) if (!voiceSummary.unbound.includes(name)) voiceSummary.unbound.push(name);
              for (const name of voicePlan.facts.capped) voiceSummary.capped.push(`分镜 ${shot.shotNo}: ${name}`);
              if (voicePlan.facts.promptSkipped) voiceSummary.promptSkipped.push(Number(shot.shotNo));
              if (voicePlan.facts.noAudioCapability) voiceSummary.noAudioModel = true;
              if (voicePlan.facts.firstFrameOnly) voiceSummary.firstFrameOnly = true;
              const promptMax = Number(videoSchema?.prompt?.maxLength) || 0;
              if (promptMax && basePrompt.length > promptMax) {
                promptWarnings.push(`分镜 ${shot.shotNo} 提示词 ${basePrompt.length} 字 > ${videoSlug} 上限 ${promptMax} 字，提交可能被拒（先 myreels_shotfix 精简或 shot_split 拆短）`);
              }
              // 生成前自检：只提示事实，帮助提高一次成功率。
              for (const issue of promptReadinessIssues({ prompt: basePrompt, imageCount: refImages.length, maxLength: promptMax })) {
                promptWarnings.push(`分镜 ${shot.shotNo} ${issue}`);
              }
              return buildShotVideoItemFromParts(shot, basePrompt, refImages, shotCfg, chosen, voicePlan);
            });
            const refBlocked = args?.strictRefs === true && refIssues.length > 0;
            if (refBlocked) {
              blockers.push(`参考图有问题（strictRefs）：${refIssues.slice(0, 5).join('；')}`);
            }
            const generationTaskConfig = videoTool ? buildShotVideoTaskConfig(videoTool, shotCfg) : null;
            // 代码只提供事实与花费预估，是否重抽、重抽几个由 Agent 判断（默认口径见 systemPrompt）。
            const forceRegenCount = force ? remainingShots.filter((shot) => hasShotVideo(shot)).length : 0;
            // 仍有在跑任务要接手时不能跳过：即使本次没有新分镜要提交，也要继续轮询/收尾。
            // state.shotsDone 可能是旧版本/外部写坏的陈旧标记：只有整集确实都有视频时才据此跳过。
            const skipShots = ((state.shotsDone === true && allShotsHaveVideo && !force) || !targetShots.length) && !resumeList.length;
            if (skipShots) {
              message = rerollBlocked
                ? '本轮显式重做被次数上限拦下（需用户确认后传 confirmReroll=true）'
                : (!targetShots.length && !allShotsHaveVideo
                  ? '本次指定范围内没有待生成的分镜（整集尚未全部完成；去掉 shotNo/shotNos 过滤后再调用）'
                  : '分镜视频已完成，跳过下单（需强制重跑传 force=true）');
        } else if (refBlocked || durationBlocked || videoModelBlocked || resolutionBlocked || extraParamsBlocked || imageSlotBlocked) {
          message = '分镜生成被阻止（参考图/模型/时长/分辨率/参数限制），未下单';
            } else {
            const budget = Number(args?.budgetPoints ?? projectMeta.runBudgetPoints ?? state.settings?.budgetPoints ?? 0);
            let budgetSpent = Math.max(Number(state.spentPoints || 0), projectSpentPoints(state.projectId));
            // 本项目可用并发 = videoParallelism - 其它 run 在跑数；本 run 接手任务已在其中。
            // 额度不足时只收尾已提交任务、不新提交，绝不因接手旧任务而突破项目并发上限。
            const slots = Math.min(
              Math.max(0, videoParallelism - otherPendingCount),
              resumeList.length + targetShots.length,
            );
            adoptGlobalLeases('video', runId, resumeList.map((entry) => entry.taskId));
            touchGlobalRun('video', runId);
            const desiredNewShotSlots = Math.max(0, Math.min(targetShots.length, slots - resumeList.length));
            const shotAdmission = acquireGlobalSlots('video', {
              runId,
              desired: desiredNewShotSlots,
              limit: globalLimitForConfig(cfg, 'video'),
            });
            const shotGrantedNew = shotAdmission.granted;
            coverGlobalTasks(shotAdmission.id, resumeList.map((entry) => entry.taskId));
            const poolSlots = Math.min(slots, resumeList.length + shotGrantedNew);
            const shotGlobalQueued = desiredNewShotSlots > 0 && shotGrantedNew === 0;
            const itemByShotId = new Map(generationItems.map((item) => [String(item.shotId), item]));
            // 用全集：接手上一轮在跑的任务时，shotId 可能不在本轮 targetShots 里，回写输出仍需要它原来的 metadata/url。
            const shotById = new Map(shots.map((shot) => [String(shot.id), shot]));
            let shotCanvasProjectId = Number(state.canvasProjectId || 0);
            const ensureShotCanvasOnce = async () => {
              if (!shotCanvasProjectId) {
                shotCanvasProjectId = await ensureCanvas(base, token, state.projectId, state.groupId, '');
              }
              return shotCanvasProjectId;
            };
            const submitShot = async ([shot]) => {
              const guard = budgetGuard({ budget, spent: budgetSpent, nextCost: videoCost });
              if (!guard.allow) {
                blockers.push(guard.reason);
                return [];
              }
              const submitBody = {
                shotIds: [shot.id],
                targetScope: 'selected',
                generationItems: [itemByShotId.get(String(shot.id))],
                storyProjectId: state.projectId,
                ...(generationTaskConfig ? { generationTaskConfig } : {}),
                ...(state.groupId ? { canvasProjectGroupId: Number(state.groupId) } : {}),
                ...(state.canvasProjectId ? { canvasProjectId: Number(state.canvasProjectId) } : {}),
              };
              const gen = await submitShotVideoBatch(base, token, await resolveEpisodeId(base, token, state), submitBody);
              if (gen.status !== 200 && gen.status !== 201) {
                blockers.push(`提交视频失败（${gen.status}）：${JSON.stringify(gen.json).slice(0, 180)}`);
                return [];
              }
              const genItems = gen.json?.data?.items || [];
              const pair = genItems
                .map((x) => ({
                  shotId: String(x.targetId || x.shotId || x.metadata?.shotId || ''),
                  taskId: String(x.taskId || x.metadata?.taskId || ''),
                }))
                .find((x) => x.taskId && x.shotId);
              if (!pair) {
                blockers.push('提交视频未返回任务 id，稍后重试');
                return [];
              }
              budgetSpent += videoCost;
              chargedThisCall += videoCost;
              consumeGlobalSlot(shotAdmission.id, pair.taskId);
              const submittedAt = new Date().toISOString();
              // 就地增删：并发提交时避免「读-改-写」把彼此的任务记录冲掉。
              if (!Array.isArray(state.shotTasks)) state.shotTasks = [];
              for (let i = state.shotTasks.length - 1; i >= 0; i -= 1) {
                if (String(state.shotTasks[i]?.shotId) === String(pair.shotId)) state.shotTasks.splice(i, 1);
              }
              state.shotTasks.push({ shotId: pair.shotId, taskId: pair.taskId, status: 'pending', submittedAt });
              // 已有视频再提交 = 一次重抽，计数与花费留痕（用于闸门与回报）。
              if (hasShotVideo(shot)) {
                state.shotRerolls = bumpShotReroll(state.shotRerolls, shot.shotNo, { points: videoCost, at: submittedAt });
              }
              chargeRun(state, videoCost, { stage: 'SHOTS_RUNNING', lastAdvanceAt: submittedAt, shotTasks: state.shotTasks, shotRerolls: state.shotRerolls });
              return [{ taskId: pair.taskId, itemId: pair.shotId, shotId: pair.shotId }];
            };
            const settleShot = async ({ shotId, taskId, status }) => {
              releaseGlobalTasks([taskId]);
              let referenceSynced = false;
              if (status === 'completed') {
                const outs = await httpJson(`${base}/api/v1/story-shots/${shotId}/outputs`, { token });
                const list = outs.json?.data?.items || outs.json?.data || [];
                const bound = (Array.isArray(list) ? list : [])
                  .find((x) => String(x.taskId || '') === taskId && x.status === 'completed' && (x.url || x.userFileId));
                if (!bound) {
                  const t = await httpJson(`${base}/api/v1/tasks/${taskId}`, { token });
                  const resultUrl = (t.json?.data?.resultUrls || [])[0]?.url || '';
                  if (resultUrl) {
                    const userFileId = await resolveUserFileIdByTask(base, token, taskId, resultUrl, { storyProjectId: state.projectId });
                    if (!userFileId) {
                      const canvasId = await ensureShotCanvasOnce();
                      const sync = await syncGeneratedResult(base, token, {
                        targetType: 'shot',
                        storyProjectId: state.projectId,
                        ...(canvasId ? { canvasProjectId: canvasId } : {}),
                        ...(state.groupId ? { canvasProjectGroupId: Number(state.groupId) } : {}),
                        shotId,
                        taskId,
                        episodeId: state.episodeId,
                        outputType: 'video',
                        idempotencyKey: `${state.projectId}:${taskId}:${shotId}:${userFileId || resultUrl}`,
                        url: resultUrl,
                        thumbnailUrl: (t.json?.data?.resultUrls || [])[0]?.thumbnailUrl,
                      });
                      if (sync.status === 200 || sync.status === 201) {
                        healedCount += 1;
                        syncedCount += 1;
                        referenceSynced = true;
                      }
                    } else {
                      const imp = await httpJson(`${base}/api/v1/story-shots/${shotId}/outputs/import-from-user-file`, {
                        method: 'POST',
                        token,
                        body: {
                          storyProjectId: state.projectId,
                          ...(state.canvasProjectId ? { canvasProjectId: Number(state.canvasProjectId) } : {}),
                          ...(state.groupId ? { canvasProjectGroupId: Number(state.groupId) } : {}),
                          userFileId,
                          shotId,
                          outputType: 'video',
                          url: resultUrl,
                        },
                      });
                      if (imp.status === 200 || imp.status === 201) healedCount += 1;
                    }
                  }
                }
                const outs2 = await httpJson(`${base}/api/v1/story-shots/${shotId}/outputs`, { token });
                const list2 = outs2.json?.data?.items || outs2.json?.data || [];
                const completed = (Array.isArray(list2) ? list2 : [])
                  .filter((x) => x.status === 'completed' && (x.url || x.userFileId));
                const chosen = completed.find((x) => String(x.taskId || '') === taskId) || completed[0];
                if (chosen?.id) {
                  const current = shotById.get(String(shotId)) || {};
                  await httpJson(`${base}/api/v1/story-shots/${shotId}`, {
                    method: 'PUT',
                    token,
                    body: {
                      url: chosen.url || current.url || '',
                      thumbnailUrl: chosen.thumbnailUrl || current.thumbnailUrl || '',
                      userFileId: chosen.userFileId || current.userFileId || '',
                      taskId,
                      metadata: {
                        ...(current.metadata && typeof current.metadata === 'object' ? current.metadata : {}),
                        selectedVideoOutputId: chosen.id,
                        selectedVideoOutputAt: new Date().toISOString(),
                      },
                    },
                  });
                  if (!referenceSynced && (chosen.userFileId || chosen.url)) {
                    try {
                      let syncUserFileId = String(chosen.userFileId || '').trim();
                      if (!syncUserFileId) {
                        syncUserFileId = await resolveUserFileIdByTask(base, token, taskId, chosen.url || '', { storyProjectId: state.projectId }).catch(() => '');
                      }
                      const canvasId = await ensureShotCanvasOnce();
                      const sync = await syncGeneratedResult(base, token, {
                        targetType: 'shot_output',
                        storyProjectId: state.projectId,
                        ...(state.episodeId ? { storyEpisodeId: state.episodeId } : {}),
                        ...(canvasId ? { canvasProjectId: canvasId } : {}),
                        ...(state.groupId ? { canvasProjectGroupId: Number(state.groupId) } : {}),
                        shotId,
                        outputId: chosen.id,
                        sourceRefType: 'story_shot_output',
                        sourceRefId: String(chosen.id),
                        taskId,
                        idempotencyKey: `${state.projectId}:${taskId}:${chosen.id}:${syncUserFileId || chosen.url || ''}`,
                        ...(syncUserFileId ? { userFileId: syncUserFileId } : {}),
                        outputType: 'video',
                        ...(chosen.url ? { url: chosen.url } : {}),
                        ...(chosen.thumbnailUrl ? { thumbnailUrl: chosen.thumbnailUrl } : {}),
                      });
                      if (sync.status === 200 || sync.status === 201) syncedCount += 1;
                    } catch {
                      /* 文件引用同步失败不影响已落库的分镜视频；下次生成/修复可再次补齐 */
                    }
                  }
                }
              }
              if (Array.isArray(state.shotTasks)) {
                state.shotTasks = state.shotTasks.map((t) => (
                  String(t.taskId) === String(taskId)
                    ? { ...t, status, settledAt: new Date().toISOString() }
                    : t
                ));
              }
            };
            // 滚动池：始终保持 slots 个任务在跑，完成一个立即补下一个，而不是整批等齐。
            let pool = { settled: [], pending: 0, inflight: [], stop: '' };
            // slots=0 但有待接手任务时仍要轮询/收尾（只 poll、不提交）。
            try {
              if (poolSlots > 0 || resumeList.length > 0) {
                pool = await runRollingPool({
                  items: targetShots,
                  slots: poolSlots,
                  inflight: resumeList,
                  submit: submitShot,
                  poll: (taskIds) => pollTaskStatuses(base, token, taskIds),
                  onSettled: settleShot,
                  intervalMs: 30000,
                  deadline: Date.now() + (args?.wait === true ? 40 * 60 * 1000 : SHOT_WAIT_YIELD_MS),
                  submitOnly: args?.submitOnly === true,
                });
              }
            } finally {
              releaseGlobalReservation(shotAdmission.id);
            }
            for (const done of pool.settled) {
              tasks.push({ variantId: done.shotId, taskId: done.taskId, status: done.status });
            }
            for (const entry of pool.inflight) {
              tasks.push({ variantId: entry.shotId, taskId: entry.taskId, status: 'running' });
            }
            if (pool.stop === 'submitted') {
              shotsRunning = pool.inflight.length > 0 || pool.pending > 0 || targetShots.length > 0;
              message = `分镜任务已提交并立即返回：当前共 ${pool.inflight.length} 个在跑（本轮新提交 ${pool.submitted} 个）${pool.pending ? `、${pool.pending} 个待后续提交` : ''}。已提交任务不会重复扣点或重复提交；再次调用 myreels_run_advance(stage="shots", runId="${runId}") 续查/补位，直到返回 SHOTS_DONE。`;
            } else if (pool.stop === 'timeout') {
              // 仍在生成不是失败：不把计时性返回记成 blocker，避免 Agent 误判为阻断而停工。
              shotsRunning = pool.inflight.length > 0 || pool.pending > 0;
              if (shotsRunning) {
                const completedThisCall = pool.settled.filter((x) => x.status === 'completed').length;
                message = `分镜视频仍在生成：本轮完成 ${completedThisCall} 个，仍有 ${pool.inflight.length} 个在跑${pool.pending ? `、${pool.pending} 个待提交` : ''}。已提交任务不会重复扣点或重复提交；请再次调用 myreels_run_advance(stage="shots", runId="${runId}") 继续等待，直到返回 SHOTS_DONE。`;
              }
            } else if (pool.stop === 'submit-failed') {
              blockers.push(`视频提交被阻断，剩余 ${pool.pending} 个分镜未提交`);
            }
            if (pool.inflight.length > 0) shotsRunning = true;
            const shotWaitingGlobal = !pool.stop && shotGlobalQueued && pool.submitted === 0 && !pool.settled.length;
            if (shotWaitingGlobal) {
              shotsRunning = true;
              message = `全局视频并发槽位已满/正在等待其他会话释放，本轮未提交新任务；稍后再次调用 myreels_run_advance(stage="shots", runId="${runId}") 续查/补位。`;
            }
            if (pool.inflight.length === 0 && !shotWaitingGlobal) markGlobalRunIdle('video', runId);
            shotFailedCount = pool.settled.filter((x) => ['failed', 'cancelled', 'canceled', 'error'].includes(x.status)).length;
            const actualRerollCount = targetShots.filter((shot) => hasShotVideo(shot)).length;
            if (actualRerollCount > 0 || rerollBlockedCount > 0) {
              const rerollText = rerollSummaryText(state.shotRerolls, targetShots.map((shot) => shot.shotNo));
              const parts = [];
              if (actualRerollCount > 0) parts.push(`force 重抽 ${actualRerollCount} 个已有视频的分镜，预计 ${actualRerollCount * videoCost} 点`);
              if (rerollBlockedCount > 0) parts.push(`${rerollBlockedCount} 个分镜因显式重做次数达到上限被拦下，需用户确认（confirmReroll=true）`);
              if (rerollText) parts.push(rerollText);
              message = [parts.join('；'), message].filter(Boolean).join('；');
            }
            const afterShotsRes = await httpJsonPaged(`${base}/api/v1/story-episodes/${await resolveEpisodeId(base, token, state)}/shots`, { token });
            const afterShots = afterShotsRes.json?.data?.items || [];
            shotsAllDone = afterShots.length > 0 && afterShots.every((s) => hasShotVideo(s));
            if (shotFailedCount > 0) {
              message = [message, `有 ${shotFailedCount} 个分镜生成失败，可再次调用 myreels_run_advance(stage="shots") 重新提交`].filter(Boolean).join('；');
            }
            updateRunState(runId, (fresh) => ({
              ...fresh,
              // force 重抽时旧视频 URL 仍在，afterShots 会误判“全完成”；本轮仍在跑时必须优先记 SHOTS_RUNNING。
              stage: shotsRunning ? 'SHOTS_RUNNING' : shotsAllDone ? 'SHOTS_DONE' : 'SHOTS_PARTIAL',
              lastAdvanceAt: new Date().toISOString(),
              shotsDone: shotsRunning ? false : shotsAllDone,
              healedCount,
              shots: (fresh.shots || []).concat(tasks.map((t) => ({ shotId: t.variantId, taskId: t.taskId, status: t.status }))),
              shotTasks: Array.isArray(state.shotTasks) ? state.shotTasks : [],
              shotRerolls: state.shotRerolls,
            }));
            }
          }

          if (state && token && stage === 'assets') {
            const meta = projectMeta;
            const missing = missingAssetTemplates(meta);
            if (missing.length) blockers.push(`资产模板未选（${missing.join(', ')}）；先 myreels_templates 列出并让用户选择，set 写入项目后再生成`);
            const missingRatio = missingAssetRatios(meta);
            if (missingRatio.length) blockers.push(`资产比例未设（${missingRatio.join(', ')}）；先 myreels_templates set 自动推荐并写入比例`);
            const auditMode = String(args?.assetAudit || 'strict').toLowerCase();
            // 抽卡重做不审查提示词：用户明确要重新生成/再抽一张时直接生成（仅保留模板/比例/预算等硬约束）。
            if (assetPromptReviewApplies && auditMode !== 'off' && !blockers.length) {
              const auditAssetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token });
              const auditAssets = auditAssetsRes.json?.data?.items || [];
              const auditEpisodeKey = await resolveEpisodeId(base, token, state);
              const [auditVariants, shotsRes] = await Promise.all([
                fetchVariantsByAsset(base, token, auditAssets, { concurrency: 8 }),
                httpJsonPaged(`${base}/api/v1/story-episodes/${auditEpisodeKey}/shots`, { token }),
              ]);
              const audit = auditAssetPrompts({ assets: auditAssets, variantsByAsset: auditVariants, shots: shotsRes.json?.data?.items || [] });
              if (auditMode === 'strict' && audit.blockers.length) {
                for (const item of audit.blockers.slice(0, 12)) blockers.push(`资产审计未通过：${item}`);
                blockers.push('先修正提示词/描述，或 myreels_asset_audit 查看全部问题');
              }
              if (effectiveAssetReview === 'manual' && !state.assetPromptsConfirmed) {
                blockers.push('manual 模式：先用 myreels_asset_audit 审查完整提示词/参考素材，再 confirm=true + reviewNotes 确认，之后才能生成资产图');
              }
            }
          }

          if (state && token && tool && stage === 'assets' && !blockers.length) {
            const projMeta = projectMeta && typeof projectMeta === 'object' ? projectMeta : {};
            const templateCache = new Map();
            const ratioCache = new Map();
            const referenceCache = new Map();
            let assetMediaToken;
            const referenceFor = async (asset) => {
              if (!assetNeedsSubjectImage(asset?.assetType)) return '';
              if (!referenceCache.has(asset.id)) {
                if (assetMediaToken === undefined) assetMediaToken = await fetchMediaToken(base, token);
                referenceCache.set(asset.id, await resolveAssetReferenceImage(base, token, asset, { mediaToken: assetMediaToken }));
              }
              return referenceCache.get(asset.id);
            };
            const templateFor = async (asset) => {
              const key = String(asset?.id || '');
              if (!templateCache.has(key)) {
                let template = await resolveAssetTemplateForAsset(base, token, asset, asset?.assetType, projMeta, '', true);
                if (!template.id) {
                  await new Promise((resolve) => setTimeout(resolve, 500));
                  template = await resolveAssetTemplateForAsset(base, token, asset, asset?.assetType, projMeta, '', true);
                }
                templateCache.set(key, template);
              }
              return templateCache.get(key);
            };
            const ratioFor = (assetType) => {
              if (!ratioCache.has(assetType)) {
                ratioCache.set(assetType, String(projMeta[ratioKeyFor(assetType)] || state.settings?.aspect || '9:16'));
              }
              return ratioCache.get(assetType);
            };
            const assetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token });
            const assets = assetsRes.json?.data?.items || [];
            const onlyType = String(args?.assetType || '');
            const onlyName = String(args?.assetName || '').trim();
            const assetNames = (Array.isArray(args?.assetNames) ? args.assetNames : []).map((item) => String(item || '').trim()).filter(Boolean);
            const onlyVariant = String(args?.variantName || '').trim();
            const sameName = (value, expected) => String(value || '').trim() === expected;
            const matchesAssetFilter = (asset) => {
              if (onlyType && asset.assetType !== onlyType) return false;
              if (onlyName && !sameName(asset.name, onlyName) && !sameName(asset.displayName, onlyName)) return false;
              if (assetNames.length && !assetNames.some((name) => sameName(asset.name, name) || sameName(asset.displayName, name))) return false;
              return true;
            };
            // ── 抽卡：一次给目标出 N 张候选图，不改现有图，只进候选列表 ──
            const drawArg = args?.candidates;
            const drawIntent = resolveDrawRequest(args?.draw === true, drawArg);
            const drawCount = drawIntent.count;
            // 抽卡目标若还在跑，同一目标重复下单会重复扣费：下面按目标判冲突并跳过（不同目标可并行）。
            // state 里的状态可能已经过期（任务早完成了没回写），所以先按 taskId 核对一次真实状态。
            const openDrawRows = (Array.isArray(state.candidateDraws) ? state.candidateDraws : []).filter((row) => {
              const at = Date.parse(String(row?.at || ''));
              const status = String(row?.status || '').toLowerCase();
              return Number.isFinite(at) && Date.now() - at < 20 * 60 * 1000 && ['pending', 'running', 'processing', 'queued', ''].includes(status);
            });
            const archiveWarnings = [];
            const inflightDraws = [];
            for (const row of openDrawRows) {
              if (!row?.taskId) { inflightDraws.push(row); continue; }
              const task = await httpJson(`${base}/api/v1/tasks/${row.taskId}`, { token }).catch(() => null);
              const real = String(task?.json?.data?.status || '');
              if (real) {
                row.status = real;
                if (['completed', 'failed', 'cancelled', 'canceled', 'error'].includes(real.toLowerCase())) continue;
              }
              inflightDraws.push(row);
            }
            if (drawIntent.invalid) {
              blockers.push(`candidates 参数无效（收到 ${JSON.stringify(drawArg)}）：需要 1~10 的整数`);
              return compactNulls({
                ok: false,
                runId,
                stage: 'BLOCKED',
                generatedCount: 0,
                syncedCount: 0,
                healedCount: 0,
                confirmedCount: 0,
                draws: [],
                blockers,
              });
            }
            if (drawCount > 0) {
              // 先按类型/名字过滤再拉变体，避免每次抽卡都请求全项目 100+ 个资产的变体；过滤后的变体列表并行拉取。
              const drawAssets = assets.filter((asset) => matchesAssetFilter(asset));
              const drawVariantsByAsset = await fetchVariantsByAsset(base, token, drawAssets, { concurrency: 8 });
              const drawEntries = drawAssets.map((asset) => ({ asset, variants: drawVariantsByAsset.get(asset.id) || [] }));
    let drawTargets = planDrawTargets(drawEntries, {
                sameName,
                onlyType,
                onlyName,
                onlyVariant,
      drawVariants: args?.drawVariants === true,
    });
              if (!drawTargets.length) {
                blockers.push('没有匹配到可抽卡的目标（检查 assetType / assetName / assetNames / variantName）');
              }
              // 并行抽卡：只拦「同一目标」已在跑的重复下单；不同资产、主图与变体之间互不影响。
              const drawWarnings = [];
              let skippedInflightTargets = [];
              if (drawTargets.length && inflightDraws.length) {
                const filtered = filterDrawTargetsByInflight(drawTargets, inflightDraws);
                drawTargets = filtered.targets;
                if (filtered.skipped.length) {
                  skippedInflightTargets = filtered.skipped.map(drawTargetLabel);
                  if (!drawTargets.length) {
                    blockers.push(`目标已有抽卡任务在跑：${skippedInflightTargets.join('、')}；同一目标暂不能重复提交（避免重复扣费），可先用 myreels_draw_status 查看，不同资产/主图与变体之间可以并行抽卡`);
                  }
                }
                if (filtered.unknown.length) drawWarnings.push(`有 ${filtered.unknown.length} 条历史抽卡任务未记录目标，无法判断是否与本次目标重复；如担心重复扣费可先用 myreels_draw_status 查看`);
              }
              if (skippedInflightTargets.length) {
                drawWarnings.push(`已跳过已有抽卡任务在跑的目标：${skippedInflightTargets.join('、')}（同一目标不重复提交，避免重复扣费；可先用 myreels_draw_status 查看，其它目标照常并行抽卡）`);
              }
              const drawLimit = Math.max(0, Math.floor(Number(args?.limit) || 0));
              if (drawLimit > 0 && drawTargets.length > drawLimit) drawTargets = drawTargets.slice(0, drawLimit);
              // 硬上限：一次最多 40 张，避免误传 candidates 或漏过滤导致大额扣费。
              const requestedDraws = drawTargets.length * drawCount;
              if (requestedDraws > 40) {
                blockers.push(`一次抽卡最多 40 张（当前目标 ${drawTargets.length} 个 × ${drawCount} 张 = ${requestedDraws} 张）：请收窄 assetName / variantName / assetType，或减少 candidates，未下单`);
              }
              // 抽卡分支一旦进入就必须 return：绝不回落到「补缺图」流程。
              const blockedDraw = (cost = 0) => compactNulls({
                ok: false,
                runId,
                stage: 'BLOCKED',
                generatedCount: 0,
                syncedCount: 0,
                healedCount: 0,
                confirmedCount: 0,
                ...(cost ? { estimatedCost: cost } : {}),
                draws: [],
                blockers,
                ...(drawWarnings.length ? { warnings: drawWarnings } : {}),
                ...(skippedInflightTargets.length ? { skippedInflightTargets } : {}),
              });
              if (blockers.length) return blockedDraw();
              const drawCandidates = [];
              const drawGroups = [];
              const skippedTargets = [];
              const targetByClientKey = new Map();
              for (const target of drawTargets) {
                const template = await templateFor(target.asset);
                if (!template.id) {
                  // 没有模板生成出来也是废图：跳过并要求先选模板（与资产生成口径一致）。
                  skippedTargets.push(`${target.asset.displayName || target.asset.name || target.asset.id}${target.kind === 'variant' ? `·${target.variant.name}` : '（主图）'}`);
                  continue;
                }
                const ratio = ratioFor(target.asset.assetType);
                const referenceImage = await referenceFor(target.asset);
                const generateBody = buildVariantGenerateBody(tool, {
                  aspect: ratio,
                  assetType: target.asset.assetType,
                  templateId: template.id,
                  styleWikiId: styleWikiIdFromMetadata(projMeta),
                  referenceImage,
                });
                const generate = {
                  targetType: 'asset_variant',
                  assetType: target.asset.assetType,
                  targetScope: 'selected',
                  ...(Number(state.canvasProjectId || projMeta.canvasProjectId || 0) ? { canvasProjectId: Number(state.canvasProjectId || projMeta.canvasProjectId) } : {}),
                  ...(Number(state.groupId || projMeta.projectGroupId || 0) ? { canvasProjectGroupId: Number(state.groupId || projMeta.projectGroupId) } : {}),
                  storyProjectId: state.projectId,
                  generationTaskConfig: generateBody.generationTaskConfig,
                };
                for (let index = 1; index <= drawCount; index += 1) {
                  const candidate = target.kind === 'asset'
                    ? buildAssetCandidate({ asset: target.asset, prompt: target.asset.description, modelName: tool.modelName, index })
                    : buildVariantCandidate({ asset: target.asset, variant: target.variant, prompt: target.variant.prompt, modelName: tool.modelName, index });
                  drawCandidates.push(candidate);
                  drawGroups.push(buildCandidateGroup({ candidate, generate }));
                  targetByClientKey.set(candidate.clientKey, target);
                }
              }
              if (!drawCandidates.length) {
                blockers.push(`没有可抽卡的目标：以下资产缺模板，先 myreels_templates set 再抽（${skippedTargets.slice(0, 6).join('、')}）`);
                return blockedDraw();
              }
              const drawCost = imageCost * drawCandidates.length;
              const budget = Number(args?.budgetPoints ?? projMeta.runBudgetPoints ?? state.settings?.budgetPoints ?? 0);
              const spentNow = Math.max(Number(state.spentPoints || 0), projectSpentPoints(state.projectId));
              const guard = budgetGuard({ budget, spent: spentNow, nextCost: drawCost });
              if (!guard.allow) {
                blockers.push(guard.reason);
                return blockedDraw(drawCost);
              }
              const batchRes = await createAssetCandidatesBatch(base, token, state.projectId, { candidates: drawCandidates, groups: drawGroups });
              const data = batchRes.json?.data || {};
              const rows = parseCandidateBatchResult(data);
              const taskIds = [...new Set(rows.map((row) => row.taskId).filter(Boolean))];
              if (batchRes.status < 200 || batchRes.status >= 300 || !rows.length) {
                blockers.push(`抽卡提交失败：HTTP ${batchRes.status} ${String(batchRes.text || '').slice(0, 160)}`);
                return blockedDraw(drawCost);
              }
              // wait=false：只提交不等待（异步抽卡，避免把对话卡在几分钟的轮询里）。
              if (args?.wait !== true) {
                const submitted = rows.map((row) => ({
                  clientKey: String(row.clientKey || ''),
                  candidateId: String(row.candidateId || ''),
                  taskId: String(row.taskId || ''),
                  status: String(row.status || 'pending'),
                  url: '',
                  ...(row.error ? { error: String(row.error) } : {}),
                }));
                const submittedAt = new Date().toISOString();
                // 并发抽卡可能同时在写同一 run：持锁重读最新 state 再合并，避免覆盖其它并行提交的记录/花费。
                updateRunState(runId, (fresh) => ({
                  ...fresh,
                  lastDrawAt: submittedAt,
                  spentPoints: Number(fresh.spentPoints || 0) + drawCost,
                  candidateDraws: (Array.isArray(fresh.candidateDraws) ? fresh.candidateDraws : []).concat(submitted.map((row) => ({
                    at: submittedAt,
                    candidateId: row.candidateId,
                    taskId: row.taskId,
                    status: row.status,
                    clientKey: row.clientKey,
                  }))),
                }));
                return compactNulls({
                  ok: true,
                  runId,
                  stage: 'ASSETS_SUBMITTED',
                  generatedCount: 0,
                  syncedCount: 0,
                  healedCount: 0,
                  confirmedCount: 0,
                  estimatedCost: drawCost,
                  draws: submitted,
                  blockers,
                  ...(drawWarnings.length ? { warnings: drawWarnings } : {}),
                  ...(skippedInflightTargets.length ? { skippedInflightTargets } : {}),
                  message: '已提交抽卡任务，未等待结果；约 30 秒后调用 myreels_draw_status 查询（完成会自动设为当前图）',
                });
              }
              let statuses = new Map();
              if (taskIds.length) {
                try {
    const diagBefore = hubDiagnostics(base, token);
    statuses = await waitTaskStatuses(base, token, taskIds, { intervalMs: 5000, maxRounds: 120 });
    const diagAfter = hubDiagnostics(base, token);
    const delta = {
      sseConnections: (diagAfter.sseConnections || 0) - (diagBefore.sseConnections || 0),
      sseEvents: (diagAfter.sseEvents || 0) - (diagBefore.sseEvents || 0),
      sseFailures: (diagAfter.sseFailures || 0) - (diagBefore.sseFailures || 0),
      httpVerifications: (diagAfter.httpVerifications || 0) - (diagBefore.httpVerifications || 0),
    };
    statusDiag = { ...delta, usedSse: delta.sseEvents > 0 || delta.sseConnections > 0 };
                } catch (error) {
                  // 登录态失效/状态查不到：任务已提交，别把调用方卡在等待里；下面仍逐条取结果，能拿到的照常回报。
                  blockers.push(`等待抽卡结果中止：${String(error?.message || error)}（任务已提交，可稍后用候选 id 或刷新候选列表查看）`);
                }
              }
              const draws = [];
              for (const row of rows) {
                let status = statuses.get(row.taskId) || row.status;
                let url = '';
                if (row.taskId) {
                  const task = await httpJson(`${base}/api/v1/tasks/${row.taskId}`, { token }).catch(() => null);
                  // 轮询被中止时这里可能是唯一一次状态读取：拿到终态就按终态算，别误报 pending。
                  const fetched = String(task?.json?.data?.status || '');
                  if (fetched) status = fetched;
                  url = String(task?.json?.data?.resultUrls?.[0]?.url || '');
                }
                draws.push({ ...row, status, url });
              }
              const completedDraws = draws.filter((row) => row.status === 'completed').length;
              const failedDraws = draws.filter((row) => row.status === 'failed').length;
              if (failedDraws) blockers.push(`抽卡有 ${failedDraws} 张失败（其余 ${completedDraws} 张完成），失败原因见 draws[].error`);
              // 生成后默认把每个目标最新完成的一张设为当前图（用户明确要"每次都自动设成主图"）。
              const autoApply = args?.autoApply !== false;
              const autoApplied = [];
              if (autoApply) {
                // 同一目标多张时只取最后完成的那张（纯函数，见 candidates.js）。
                for (const { row, target } of selectAutoApplyDraws(draws, targetByClientKey)) {
                  const targetType = target.kind === 'asset' ? 'main' : 'variant';
                  const fileUserId = Number(await resolveUserFileIdByUrl(base, token, row.url, row.taskId, { storyProjectId: state.projectId }).catch(() => '')) || 0;
                  const result = await applyCandidateImage({
                    base,
                    token,
                    storyProjectId: state.projectId,
                    canvasProjectId: Number(state.canvasProjectId || projMeta.canvasProjectId || 0),
                    canvasProjectGroupId: Number(state.groupId || projMeta.projectGroupId || 0),
                    assetId: target.asset.id,
                    targetType,
                    targetVariantId: target.variant?.id || '',
                    candidateId: row.candidateId,
                    imageUrl: row.url,
                    userFileId: fileUserId,
                    taskId: row.taskId,
                    listVariants: async (assetId) => (await httpJsonPaged(`${base}/api/v1/story-assets/${assetId}/variants`, { token })).json?.data?.items || [],
                  }).catch((error) => ({ ok: false, blockers: [String(error?.message || error)] }));
                  autoApplied.push({
                    clientKey: row.clientKey,
                    candidateId: row.candidateId,
                    target: targetType,
                    variantId: target.variant?.id || '',
                    ok: Boolean(result?.ok),
                    method: String(result?.method || ''),
                    imageUrl: String(result?.imageUrl || ''),
                    ...(result?.ok ? {} : { error: String((result?.blockers || []).join('；') || '应用失败') }),
                  });
                  if (!result?.ok) blockers.push(`自动设图失败（${String(target.variant?.name || target.asset?.name || '')}）：${String((result?.blockers || []).join('；') || '未知原因')}`);
                }
              }
              const drawnAt = new Date().toISOString();
              updateRunState(runId, (fresh) => ({
                ...fresh,
                lastDrawAt: drawnAt,
                spentPoints: Number(fresh.spentPoints || 0) + drawCost,
                candidateDraws: (Array.isArray(fresh.candidateDraws) ? fresh.candidateDraws : []).concat(draws.map((row) => ({
                  at: drawnAt,
                  candidateId: row.candidateId,
                  taskId: row.taskId,
                  status: row.status,
                  clientKey: row.clientKey,
                }))),
              }));
              return compactNulls({
                ok: blockers.length === 0,
                runId,
                stage: blockers.length ? 'BLOCKED' : 'ASSETS_DRAWN',
                generatedCount: completedDraws,
                syncedCount: 0,
                healedCount: 0,
      confirmedCount: 0,
    estimatedCost: drawCost,
    statusDiag,
                ...(autoApplied.length ? { autoApplied } : {}),
                ...(skippedTargets.length ? { message: `已跳过缺模板的目标：${skippedTargets.slice(0, 8).join('、')}（先 myreels_templates set 再抽）` } : {}),
                draws,
                blockers,
                ...(drawWarnings.length ? { warnings: drawWarnings } : {}),
                ...(skippedInflightTargets.length ? { skippedInflightTargets } : {}),
              });
            }
            const resumeAssets = (Array.isArray(state.pendingTasks) ? state.pendingTasks : [])
              .filter((x) => String(x?.asset || '') === 'assets' && x?.taskId && x?.variantId)
              // 仅接手近期任务，避免历史遗留 pendingTasks 永久占用并发/阻塞续查。
              .filter((x) => {
                const at = Date.parse(String(x.submittedAt || state.lastAdvanceAt || ''));
                return Number.isFinite(at) && Date.now() - at < 6 * 60 * 60 * 1000;
              })
              .map((x) => ({
                taskId: String(x.taskId),
                variantId: String(x.variantId),
                assetId: String(x.assetId || ''),
                itemId: String(x.variantId),
                submittedAt: String(x.submittedAt || ''),
              }));
            const resumeAssetIds = new Set(resumeAssets.map((x) => x.variantId));
            const candidates = [];
            const candidateAssets = assets.filter((asset) => matchesAssetFilter(asset));
            const candidateVariantsByAsset = await fetchVariantsByAsset(base, token, candidateAssets, { concurrency: 8 });
            for (const asset of candidateAssets) {
              for (const v of candidateVariantsByAsset.get(asset.id) || []) {
                if (onlyVariant && !sameName(v.name, onlyVariant)) continue;
                if (resumeAssetIds.has(String(v.id))) continue;
                const s = String(v.status || '');
                if (!variantHasImage(v) && s !== 'pending' && s !== 'processing') {
                  candidates.push({ assetId: asset.id, assetType: asset.assetType, variantId: v.id, variantName: v.name, asset, variant: v });
                }
              }
            }
            // 默认生成全部缺图变体，并发由 imageParallelism 控制；显式 limit 才是总量上限。
            const explicitLimit = Number(args?.limit || 0);
            const totalCap = explicitLimit > 0 ? explicitLimit : candidates.length;
            let picked = candidates.slice(0, totalCap);
            if (!picked.length && !resumeAssets.length) {
              blockers.push('没有可生成的资产变体（可能都已出图）');
            }
            const mainAssetIds = [...new Set(picked.map((item) => item.assetId))];
            const assetBudget = Number(args?.budgetPoints ?? projectMeta.runBudgetPoints ?? state.settings?.budgetPoints ?? 0);
            const mainBudget = createBudget(state, assetBudget);
            const noMainAssets = new Set();
            let mainBudgetReason = '';
            await Promise.all(mainAssetIds.map(async (assetId) => {
              const asset = assets.find((x) => x.id === assetId);
              if (!asset || !assetNeedsSubjectImage(asset.assetType)) return;
              if (assetHasMainImage(asset)) return;
              const ensured = await ensureAssetMainImage({
                base,
                token,
                asset,
                metadata: projMeta,
                tool,
                state,
                budget: mainBudget,
                cost: imageCost,
              });
              if (ensured.submitted) ensuredMainCount += 1;
              if (ensured.url || ensured.userFileId) {
                asset.referenceImageUrl = ensured.url;
                if (ensured.userFileId) asset.referenceUserFileId = ensured.userFileId;
              } else if (ensured.overBudget) {
                noMainAssets.add(assetId);
                mainBudgetReason = mainBudgetReason || ensured.blocker;
              } else {
                noMainAssets.add(assetId);
                blockers.push(`资产主图生成失败（${asset.name}）：${ensured.blocker || '未知原因'}，已阻止变体生成`);
              }
            }));
            // 主图没出来的资产不生成变体（没有垫图，人物/场景会对不上）。
            if (mainBudgetReason) blockers.push(`${mainBudgetReason}；有资产的主图因此没有生成，对应变体也未提交`);
            picked = picked.filter((item) => !noMainAssets.has(item.assetId));
            let budgetSpent = Math.max(Number(state.spentPoints || 0), projectSpentPoints(state.projectId));
            const slots = Math.max(0, Math.min(imageParallelism, picked.length));
            const submitted = [];
            const livePendingAssets = new Map(resumeAssets.map((x) => [String(x.taskId), {
              variantId: String(x.variantId), assetId: String(x.assetId), taskId: String(x.taskId), asset: 'assets', status: 'running',
              submittedAt: x.submittedAt || state.lastAdvanceAt || new Date().toISOString(),
            }]));
            const autoConfirm = shouldAutoConfirm(effectiveAssetReview);
            let canvasProjectId = Number(state.canvasProjectId || 0);
            const ensureCanvasOnce = async () => {
              if (!canvasProjectId) {
                canvasProjectId = await ensureCanvas(base, token, state.projectId, state.groupId, '');
              }
              return canvasProjectId;
            };
            const settleAsset = async ({ taskId, variantId, assetId, status }) => {
              releaseGlobalTasks([taskId]);
              livePendingAssets.delete(String(taskId));
              tasks.push({ variantId, taskId, status });
              if (status !== 'completed') return;
              const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${assetId}/variants`, { token });
              const variant = (vs.json?.data?.items || []).find((x) => x.id === variantId);
              const url = String(variant?.imageUrl || '');
              if (!url) return;
              const userFileId = await resolveUserFileIdByUrl(base, token, url, taskId, { storyProjectId: state.projectId });
              const canvasId = await ensureCanvasOnce();
              const sync = await syncGeneratedResult(base, token, {
                targetType: 'asset_variant',
                storyProjectId: state.projectId,
                storyAssetId: assetId,
                sourceRefType: 'story_asset_variant',
                sourceRefId: String(variantId),
                ...(canvasId ? { canvasProjectId: canvasId } : {}),
                ...(state.groupId ? { canvasProjectGroupId: Number(state.groupId) } : {}),
                outputType: 'image',
                idempotencyKey: `${state.projectId}:${taskId}:${variantId}:${userFileId || url}`,
                url,
                ...(userFileId ? { userFileId } : {}),
                taskId,
                variantId,
                assetId,
              });
              if (sync.status === 200) syncedCount += 1;
              if (autoConfirm) {
                const meta = variant.metadata && typeof variant.metadata === 'object' ? variant.metadata : {};
                const rc = await httpJson(`${base}/api/v1/story-asset-variants/${variantId}`, {
                  method: 'POST',
                  token,
                  body: { metadata: { ...meta, confirmed: true, confirmedAt: new Date().toISOString(), confirmedBy: 'agent' } },
                });
                if (rc.status === 200) confirmedCount += 1;
              }
            };
            const submitAsset = async ([item]) => {
              const asset = assets.find((x) => x.id === item.assetId);
              const template = await templateFor(asset);
              if (!template.id) {
                blockers.push(`资产 ${item.variantId.slice(0, 8)} 缺少 ${item.assetType} 模板 id`);
                return [];
              }
              const guard = budgetGuard({ budget: assetBudget, spent: budgetSpent, nextCost: imageCost });
              if (!guard.allow) {
                blockers.push(guard.reason);
                return [];
              }
              const referenceImage = asset ? await referenceFor(asset) : '';
              const body = buildVariantGenerateBody(tool, {
                aspect: ratioFor(item.assetType),
                assetType: item.assetType,
                templateId: template.id,
                styleWikiId: styleWikiIdFromMetadata(projMeta),
                referenceImage,
              });
              // 硬约束：已有图的变体绝不原地重生成（只能抽卡）。提交前再查一次最新状态，防并发/过期列表。
              const beforeVariants = await httpJsonPaged(`${base}/api/v1/story-assets/${item.assetId}/variants`, { token }).catch(() => null);
              if (!beforeVariants || beforeVariants.status !== 200) {
                blockers.push(`无法确认变体当前图状态（${String(item.variantId).slice(0, 8)}）：已中止补缺图，避免误覆盖已有图`);
                return [];
              }
              const before = (beforeVariants.json?.data?.items || []).find((v) => String(v.id) === String(item.variantId));
              if (before && variantHasImage(before)) {
                blockers.push(`变体已有图（${String(item.variantId).slice(0, 8)}）：禁止原地重生成；重新生成请用抽卡（myreels_run_advance draw=true）`);
                return [];
              }
              if (!before) {
                blockers.push(`找不到目标变体（${String(item.variantId).slice(0, 8)}）：已中止补缺图`);
                return [];
              }
              const r = await submitVariantGenerate(base, token, item.variantId, body);
              if (!(r.status >= 200 && r.status < 300) || !r.taskId) {
                blockers.push(`提交失败 ${item.variantId.slice(0, 8)}（${r.status}）`);
                return [];
              }
              budgetSpent += imageCost;
              chargedThisCall += imageCost;
              consumeGlobalSlot(assetAdmission.id, r.taskId);
              const pendingRow = { variantId: item.variantId, assetId: item.assetId, taskId: r.taskId, asset: 'assets', status: 'pending', submittedAt: new Date().toISOString() };
              submitted.push(pendingRow);
              livePendingAssets.set(String(r.taskId), pendingRow);
              // 只更新本次改动的字段：同一 run 同时在跑抽卡/补主图时，不能用旧快照冲掉它们的花费和记录。
              chargeRun(state, imageCost, {
                stage: 'ASSETS_RUNNING',
                lastAdvanceAt: new Date().toISOString(),
                pendingTasks: [...livePendingAssets.values()],
              });
              return [{ taskId: r.taskId, itemId: item.variantId, variantId: item.variantId, assetId: item.assetId }];
            };
            adoptGlobalLeases('image', runId, resumeAssets.map((x) => x.taskId));
            touchGlobalRun('image', runId);
            const assetLocalSlots = Math.min(imageParallelism, resumeAssets.length + picked.length);
            const desiredAssetSlots = Math.max(0, Math.min(picked.length, assetLocalSlots - resumeAssets.length));
            const assetAdmission = acquireGlobalSlots('image', {
              runId,
              desired: desiredAssetSlots,
              limit: globalLimitForConfig(cfg, 'image'),
            });
            const assetGrantedNew = assetAdmission.granted;
            coverGlobalTasks(assetAdmission.id, resumeAssets.map((x) => x.taskId));
            const assetPoolSlots = Math.min(assetLocalSlots, resumeAssets.length + assetGrantedNew);
            const assetGlobalQueued = desiredAssetSlots > 0 && assetGrantedNew === 0;
            // 图片同样用滚动池：完成一张就立刻补下一张，而不是等整批 10 张。
            let pool = { settled: [], pending: 0, inflight: [], stop: '' };
            try {
              if (assetPoolSlots > 0 || resumeAssets.length > 0) {
                pool = await runRollingPool({
                  items: picked,
                  slots: assetPoolSlots,
                  inflight: resumeAssets,
                  submit: submitAsset,
                  poll: (taskIds) => pollTaskStatuses(base, token, taskIds),
                  onSettled: settleAsset,
                  intervalMs: 15000,
                  deadline: Date.now() + 30 * 60 * 1000,
                  submitOnly: args?.submitOnly === true,
                });
              }
            } finally {
              releaseGlobalReservation(assetAdmission.id);
            }
            if (pool.stop === 'submitted') {
              message = `资产任务已提交并立即返回：${pool.inflight.length} 个在跑${pool.pending ? `、${pool.pending} 个待后续提交` : ''}。已提交任务不会重复扣点；再次调用 myreels_run_advance(stage="assets", runId="${runId}") 续查/补位。`;
            } else if (pool.stop === 'timeout') {
              blockers.push(`本轮仍有 ${pool.inflight.length} 个资产任务在跑、${pool.pending} 个待提交；再次调用 run_advance 继续`);
            } else if (pool.stop === 'submit-failed') {
              blockers.push(`资产提交被阻断，剩余 ${pool.pending} 个变体未提交`);
            }
            const assetWaitingGlobal = !pool.stop && assetGlobalQueued && pool.submitted === 0 && !pool.settled.length;
            if (assetWaitingGlobal) {
              message = '全局图片并发槽位已满/正在等待其他会话释放，本轮未提交新任务；稍后再次调用 myreels_run_advance(stage="assets") 续查/补位。';
            }
            if (pool.inflight.length === 0 && !assetWaitingGlobal) markGlobalRunIdle('image', runId);
            if (archiveWarnings.length) {
              // 归档问题只作为事实带回，不翻 ok（避免 Agent 误判为生成失败而重复下单）。
              message = [message, `旧图归档未成功 ${archiveWarnings.length} 处：${archiveWarnings.slice(0, 3).join('；')}`].filter(Boolean).join(' / ');
            }
            if (submitted.length || resumeAssets.length || assetWaitingGlobal) {
              await ensureCanvasOnce();
              assetsRunning = pool.inflight.length > 0 || ['timeout', 'submitted'].includes(pool.stop) || assetWaitingGlobal;
              if (!autoConfirm && !assetsRunning) {
                needHuman = true;
                message = '资产图已出，等待人工确认（myreels_run_confirm）';
              } else if (!autoConfirm && assetsRunning) {
                message = [message, '资产图仍在生成，完成后会再进入人工确认'].filter(Boolean).join('；');
              }
              const stillRunningAssets = [...livePendingAssets.values()].map((x) => ({ ...x }));
              updateRunState(runId, (fresh) => ({
                ...fresh,
                stage: assetsRunning ? 'ASSETS_RUNNING' : 'ASSETS_DONE',
                lastAdvanceAt: new Date().toISOString(),
                canvasProjectId,
                syncedCount,
                needHuman,
                refIssues,
                generated: (fresh.generated || []).concat(tasks.map((t) => ({ variantId: t.variantId, taskId: t.taskId, status: t.status }))),
                pendingTasks: stillRunningAssets,
              }));
            }
            if (!assetsRunning) assetsRunning = pool.inflight.length > 0 || ['timeout', 'submitted'].includes(pool.stop) || assetWaitingGlobal;
          }

const generatedCount = tasks.filter((t) => t.status === 'completed').length;
 let visualCheck;
 // 直接使用 run_advance 补图时也在生成完成后做一次视觉检查包（仅本次确有新完成资产，非阻塞）。
 if (stage === 'assets' && !assetsRunning && generatedCount > 0 && isAutonomyEnabled('visual_asset_check')) {
   try {
     const visual = await assetcheckFactory(config).execute({ runId, limit: 8, downloadImages: true });
     const issues = (visual?.variants || []).reduce((n, item) => n + (item.issues?.length || 0), 0);
     visualCheck = { variants: visual?.variants?.length || 0, issues };
   } catch (error) {
     visualCheck = { variants: 0, issues: 0, error: String(error?.message || error) };
   }
 }
// 只汇报「本次调用新下单」的预估消耗：接手旧任务只收尾、不重复计费。
          const estimatedCost = chargedThisCall + (stage === 'assets' ? ensuredMainCount * imageCost : 0);
          return compactNulls({
            ok: blockers.length === 0,
            runId,
            stage: blockers.length
              ? 'BLOCKED'
              : stage === 'shots'
                ? (shotsRunning ? 'SHOTS_RUNNING' : shotsAllDone ? 'SHOTS_DONE' : 'SHOTS_PARTIAL')
                : assetsRunning ? 'ASSETS_RUNNING' : 'ASSETS_DONE',
            generatedCount,
            syncedCount,
            healedCount,
            confirmedCount,
            estimatedCost,
            message,
            tasks,
            blockers,
            refIssues,
            durations: durationPlan,
    durationWarnings,
    ...(appliedResolution ? { resolution: appliedResolution } : {}),
            promptWarnings,
    voiceWarnings,
    visualCheck,
            voice: stage === 'shots' && voiceSummary.shots ? voiceSummary : undefined,
          });
        },
})
}
