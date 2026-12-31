import { AsyncLocalStorage } from 'node:async_hooks';
import { describeAuthProblem } from './core/auth-problem.js';
import { createServer } from 'node:http';
import { PLUGIN_ID, DEFAULT_API, configOf, normalizeSite, siteLabelFor, clampParallelism, clampAnalysisEpisodesPerBatch, PARALLELISM_DEFAULTS, PARALLELISM_MAX } from './config.js';
import { readdirSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, extname } from 'node:path';
import { resolve as resolvePath, dirname as pathDirname } from 'node:path';
import { OPENABLE_MEDIA_EXTENSIONS, isAllowedMediaPath, openWithSystemPlayer } from './core/open-media.js';
import { stateDir, readRunState, writeRunState } from './core/state.js';
import { layoutOfState, runsRoot, setRuntimeWorkspaceDir, setRuntimeWorkspaceResolver } from './storage/layout.js';
import { credentialsOf, loginToken, authStatus, logoutAuthSession, resumeAuthSession, beginOAuthLogin, consumeOAuthState, saveOAuthSession, updateAuthIdentity } from './core/auth.js';
import { localRunVisible } from './core/owner.js';
import { filterRunsByBackendProject, visibleProjectsFor } from './core/project-visibility.js';
import { autonomyStatus, setAutonomy } from './core/autonomy.js';
import { lookupRunStatus, fetchStyleCandidates, fetchAnalyzerTool } from './story/client.js';
import { httpJson, httpJsonPaged } from './core/http.js';
import { apiBaseOf } from './core/base.js';
import { fetchMediaToken, isPlatformMediaUrl } from './story/media.js';
import { previewMediaDir, assetCheckCacheDir, imageMimeOf, mediaCachePath, readCacheFile, loadMedia } from './story/preview-media-cache.js';
import { signPreviewCapability, verifyPreviewCapability, verifyPreviewMediaCapability, previewCapabilityExpiryMs, previewRootOf } from './core/preview-capability.js';
import { listAssetTemplates } from './story/templates.js';
import { putProjectMetadata } from './story/client.js';
import { modelOptionsFromTools } from './story/models.js';
import { findVideoTool, videoToolOptionValue } from './story/video-model.js';
import { findImageTool } from './story/image-model.js';
import { registerCanvas, CANVAS_PROMPT_LINES } from './canvas/index.js';
import { EDITING_WORKFLOW_PROMPT, EDITING_WORKFLOW_SECTION_NAME } from './editing-workflow.js';
import { createCanvasHostHooks } from './canvas-host-hooks.js';
import { ensureShotFile, shotsDirForEpisode } from './episode/local-shots.js';
import { pluginTaskTitle } from './story/task-title.js';
import { resolveScriptAnalysisMode, scriptAnalysisModeMetadataPatch, scriptModeOptions as scriptModeOptionsFromTool, defaultScriptAnalysisMode as defaultScriptAnalysisModeFromTool } from './story/script-mode.js';
import { resolveAssetVoice, characterProfile, voiceCandidatesForCharacter, fetchVoiceLibrary, bindAssetVoice, unbindAssetVoice, uploadVoiceFile, voicePreviewPath, signedUserFileUrl, isPrivateMediaUrl, resolvePlayableVoiceUrl, generateAssetVoice, buildVoiceSampleText } from './story/voice.js';
import envCheck from './tools/env-check.js';
import plan from './tools/plan.js';
import finish from './tools/finish.js';
import subtitles from './tools/subtitles.js';
import settings from './tools/settings.js';
import templates from './tools/templates.js';
import runStart from './tools/run-start.js';
import runStatus from './tools/run-status.js';
import runConfirm from './tools/run-confirm.js';
import runAdvance from './tools/run-advance.js';
import render from './tools/render.js';
import report from './tools/report.js';
import subtitle from './tools/subtitle.js';
import refcheck from './tools/refcheck.js';
import assetcheck from './tools/assetcheck.js';
import assetAudit from './tools/asset-audit.js';
import assetDetail from './tools/asset-detail.js';
import reviewMode from './tools/review-mode.js';
import assetfix from './tools/assetfix.js';
import shotfix from './tools/shotfix.js';
import promptExport from './tools/prompt-export.js';
import promptImport from './tools/prompt-import.js';
import videoCheck from './tools/video-check.js';
import auto from './tools/auto.js';
import snapshot from './tools/snapshot.js';
import runs from './tools/runs.js';
import preflight from './tools/preflight.js';
import segments from './tools/segments.js';
import rules from './tools/rules.js';
import episodeAdd from './tools/episode-add.js';
import episodeBatch from './tools/episode-batch.js';
import wait from './tools/wait.js';
import scriptSplit from './tools/script-split.js';
import scriptCheck from './tools/script-check.js';
import shotAudit from './tools/shot-audit.js';
import dialogueFit from './tools/dialogue-fit.js';
import shotSplit from './tools/shot-split.js';
import assetAdd from './tools/asset-add.js';
import assetMain from './tools/asset-main.js';
import assetApply from './tools/asset-apply.js';
import drawStatus from './tools/draw-status.js';
import coverage from './tools/coverage.js';
import scriptFidelity from './tools/script-fidelity.js';
import analysisRetry from './tools/analysis-retry.js';
import analysisConfirm from './tools/analysis-confirm.js';
import runsClaim from './tools/runs-claim.js';
import preview, { buildPreview } from './tools/preview.js';
import reviewItems from './tools/review-items.js';
import logout from './tools/logout.js';
import upgrade from './tools/upgrade.js';
import autonomy from './tools/autonomy.js';
import storage from './tools/storage.js';
import projectOpen from './tools/project-open.js';
import voice from './tools/voice.js';
import { refreshUpdateCheck, readUpdateCache, updateNoticeText, pluginInstallInfo } from './update-check.js';
import { shotDurationChoices } from './story/analysis.js';

export const name = 'myreels-studio';
export const inject = ['tools', 'systemPrompt'];

const PREVIEW_BUILD_JOBS = new Map();
const toolExecutionStorage = new AsyncLocalStorage();

// SSO 入口要在系统浏览器里打开（没有 DSH 登录 cookie），因此对 webServer 匿名放行；
// 其余面板接口仍要求登录态。
const MYREELS_PUBLIC_PATHS = new Set([
  '/plugins/myreels-studio/auth/start',
  '/plugins/myreels-studio/auth/callback',
]);

const TOOL_FACTORIES = [envCheck, plan, settings, templates, runStart, runStatus, runConfirm, runAdvance, auto, render, report, finish, subtitles, subtitle, refcheck, assetcheck, assetAudit, assetDetail, reviewMode, assetfix, shotfix, promptExport, promptImport, videoCheck, snapshot, runs, preflight, segments, rules, episodeAdd, episodeBatch, wait, scriptSplit, scriptCheck, scriptFidelity, shotAudit, shotSplit, dialogueFit, assetAdd, assetMain, assetApply, drawStatus, coverage, voice, analysisRetry, preview, reviewItems, logout, autonomy, storage, projectOpen, analysisConfirm, runsClaim, upgrade];

function activeRunsText() {
  try {
    const files = readdirSync(stateDir()).filter((n) => n.endsWith('.json') && !n.includes('.tmp-'));
    const runs = [];
    for (const file of files) {
      try {
        const state = JSON.parse(readFileSync(join(stateDir(), file), 'utf8'));
        if (!state?.runId) continue;
        runs.push({
          runId: String(state.runId),
          title: String(state.projectTitle || state.projectId || ''),
          ep: Number(state.episodeNo) || 0,
          stage: String(state.stage || ''),
          updatedAt: String(state.lastAdvanceAt || state.createdAt || ''),
          spent: Number(state.spentPoints || 0),
          budget: Number(state.settings?.budgetPoints || 0),
        });
      } catch {
        /* skip */
      }
    }
    runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (!runs.length) return '';
    const lines = ['[MyReels Studio] 最近 run（只读；决策前用 myreels_snapshot 取详情）'];
    for (const run of runs.slice(0, 5)) {
      lines.push(`- ${run.runId.slice(0, 8)} | ${run.title || '?'} | EP${run.ep || '?'} | ${run.stage || '?'} | ${run.spent}/${run.budget} 点 | ${run.updatedAt}`);
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

function listRuns() {
  let names = [];
  try {
    names = readdirSync(stateDir()).filter((n) => n.endsWith('.json') && !n.includes('.tmp-'));
  } catch {
    return [];
  }
  const runs = [];
  for (const file of names) {
    try {
      const state = JSON.parse(readFileSync(join(stateDir(), file), 'utf8'));
      if (!state || !state.runId) continue;
      runs.push({
        runId: String(state.runId),
        projectId: String(state.projectId || ''),
        title: String(state.projectTitle || state.projectTitle || state.projectId || ''),
        episodeNo: Number(state.episodeNo) || 0,
        stage: String(state.stage || ''),
        createdAt: String(state.createdAt || ''),
        updatedAt: String(state.lastAdvanceAt || state.createdAt || ''),
        ownerUserId: String(state.ownerUserId || ''),
        ownerUsername: String(state.ownerUsername || ''),
        ownerKey: String(state.ownerKey || ''),
        ownerType: String(state.ownerType || ''),
        ownerSubaccountId: state.ownerSubaccountId ?? null,
        ownerLabel: String(state.ownerLabel || ''),
      });
    } catch {
      /* skip unreadable state file */
    }
  }
  runs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return runs.slice(0, 500);
}

async function canViewRun(base, token, viewer, runId) {
  const state = readRunState(runId);
  if (!state) return { ok: false, status: 404 };
  const session = authStatus();
  const uid = String(viewer?.userId || session.userId || '');
  if (!uid) return { ok: false, status: 403 };
  if (state.ownerKey || session.isSubaccount) {
    return localRunVisible(state, session) ? { ok: true, state } : { ok: false, status: 404 };
  }
  if (state.ownerUserId) {
    return String(state.ownerUserId) === uid ? { ok: true, state } : { ok: false, status: 404 };
  }
  if (!state.projectId) return { ok: false, status: 404 };
  const project = await httpJson(`${base}/api/v1/story-projects/${encodeURIComponent(state.projectId)}`, { token }).catch(() => null);
  if (!project || project.status !== 200) return { ok: false, status: 404 };
  writeRunState(runId, { ...state, ownerUserId: uid, ownerUsername: String(viewer.username || '') });
  return { ok: true, state };
}

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function deleteLocalRun(runId) {
  const id = String(runId || '').trim();
  if (!/^[0-9a-f-]{8,}$/i.test(id)) return { ok: false, error: 'bad runId' };
  const state = readRunState(id);
  const removed = [];
  const remove = (target) => {
    if (!target || !existsSync(target)) return;
    rmSync(target, { recursive: true, force: true });
    removed.push(target);
  };
  const storage = runsRoot();
  remove(join(stateDir(), `${id}.json`));
  remove(join(stateDir(), `${id}.lock`));
  remove(join(storage, '.previews', id));
  remove(join(storage, '.reports', `${id}.md`));
  remove(join(storage, '.renders', `${id}.mp4`));
  remove(join(storage, '.subtitles', `${id}.srt`));
  if (state) {
    const layout = layoutOfState(state);
    remove(layout?.episodeDir);
    // 共享缓存按项目存放：本机已没有这个项目的其它 run 时一并清理，避免删了还占盘。
    const projectId = String(state.projectId || '');
    if (projectId && !listRuns().some((run) => run.projectId === projectId)) {
      for (const dir of [previewMediaDir(storage, projectId), assetCheckCacheDir(storage, projectId)]) {
        try { remove(dir); } catch { /* 缓存正被占用时留着，不影响删除 run */ }
      }
    }
  }
  return { ok: true, runId: id, removed };
}

/** 媒体 token 有效期远长于 5 分钟：短时复用，避免一个页面几十张图各取一次。 */
const MEDIA_TOKEN_TTL_MS = 5 * 60 * 1000;
let mediaTokenEntry = null;

function reusableMediaToken(base, token) {
  const key = `${base}|${token}`;
  if (mediaTokenEntry?.key === key && mediaTokenEntry.expiresAt > Date.now()) return mediaTokenEntry.value;
  const entry = { key, expiresAt: Date.now() + MEDIA_TOKEN_TTL_MS, value: fetchMediaToken(base, token) };
  mediaTokenEntry = entry;
  // 取失败（空串）不缓存，下一个请求重新取。
  void entry.value.then((value) => { if (!value && mediaTokenEntry === entry) mediaTokenEntry = null; });
  return entry.value;
}

function reportPathOf(runId) {
  const legacy = join(runsRoot(), '.reports', `${runId}.md`);
  const layout = layoutOfState(readRunState(runId));
  const candidates = [layout?.reportPath, legacy].filter(Boolean);
  return candidates.find((file) => existsSync(file)) || legacy;
}

const STORY_TOOLS_CACHE = new Map();
const STORY_TOOLS_CACHE_TTL_MS = 60 * 1000;

async function loadStoryTools(base, token) {
  const key = `${base}|${token}`;
  const cached = STORY_TOOLS_CACHE.get(key);
  if (cached && Date.now() - cached.at < STORY_TOOLS_CACHE_TTL_MS) {
    return cached.tools;
  }
  try {
    const res = await httpJson(`${base}/api/v1/tools?limit=400`, { token });
    const tools = Array.isArray(res.json?.data?.items) ? res.json.data.items : [];
    if (tools.length) STORY_TOOLS_CACHE.set(key, { tools, at: Date.now() });
    return tools;
  } catch {
    return [];
  }
}

function readJwtPayload(token) {
  try {
    const part = String(token || '').split('.')[1];
    return part ? JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) : null;
  } catch {
    return null;
  }
}

/**
 * 平台故事项目总数（账号维度），用于区分「真没项目」和「项目没接入插件」。
 * 失败返回 null（未知），不要用 0 冒充「没有项目」。
 */
async function fetchStoryProjectTotal(base, token) {
  if (!base || !token) return null;
  const r = await httpJson(`${base}/api/v1/story-projects?page=1&limit=1`, { token }).catch(() => null);
  if (!r || r.status !== 200) return null;
  const data = r.json?.data || {};
  const total = Number(data.pagination?.total);
  if (Number.isFinite(total)) return total;
  return Array.isArray(data.items) ? data.items.length : null;
}

async function listRemoteProjects(base, token) {
  try {
    const groupsRes = await httpJson(
      `${base}/api/v1/canvas/project-groups?page=1&pageSize=100&limit=100&scope=all`,
      { token },
    ).catch(() => null);
    const byProjectId = new Map();
    const add = (projectId, title, groupId, ownerKey = '') => {
      const id = String(projectId || '');
      if (!id || byProjectId.has(id)) return;
      byProjectId.set(id, { projectId: id, title: String(title || id), groupId: Number(groupId) || 0, ownerKey: String(ownerKey || '') });
    };
    const groups = Array.isArray(groupsRes?.json?.data?.items) ? groupsRes.json.data.items : [];
    for (const item of groups) {
      if (!item || String(item.status || '') === 'deleted' || item.deletedAt) continue;
      const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
      if (String(metadata.source || '') !== 'dsh-agent' && metadata.harnessManaged !== true) continue;
      add(item.storyProjectId || item.story_project_id, item.name || item.storyProjectId || item.id, item.id, metadata.harnessOwnerKey);
    }
    const result = [...byProjectId.values()];
    await Promise.all(result.map(async (project) => {
      try {
        const r = await httpJson(`${base}/api/v1/story-projects/${encodeURIComponent(project.projectId)}/episodes?page=1&limit=1`, { token });
        const total = Number(r.json?.data?.pagination?.total);
        if (Number.isFinite(total) && total > 0) project.episodeCount = total;
      } catch {
        /* count is optional */
      }
    }));
    return result;
  } catch {
    return [];
  }
}


async function checkRunAccess(config, runId) {
  const state = readRunState(runId);
  if (!state) return { ok: false, status: 404 };
  const session = authStatus();
  if (session.userId && (state.ownerKey || session.isSubaccount)) {
    return localRunVisible(state, session) ? { ok: true, state } : { ok: false, status: 404 };
  }
  if (session.userId && state.ownerUserId) {
    return String(state.ownerUserId) === String(session.userId) ? { ok: true, state } : { ok: false, status: 404 };
  }
  return canAccessRunWithConfig(config, runId);
}

async function canAccessRunWithConfig(config, runId) {
  const base = configOf(config).apiBaseUrl;
  const token = await loginToken(base, credentialsOf(config));
  let viewer = { userId: String(authStatus().userId || ''), username: String(authStatus().username || '') };
  if (token) {
    const meRes = await httpJson(`${base}/api/v1/users/me`, { token, apiKey: configOf(config).publicApiKey || '' }).catch(() => null);
    const me = meRes?.json?.data || meRes?.json || {};
    viewer = { userId: String(me.id ?? viewer.userId ?? ''), username: String(me.username || viewer.username || '') };
  }
  return canViewRun(base, token, viewer, runId);
}

async function runDetail(config, runId) {
  const state = readRunState(runId);
  if (!state) return null;
  const base = (configOf(config).apiBaseUrl || DEFAULT_API).replace(/\/+$/, '');
  const currentLayout = layoutOfState(state);
  const currentRenderPath = currentLayout?.renderPath || '';
  const currentSubtitlePath = currentLayout?.subtitlePath || '';
  const detail = {
    runId,
    projectId: String(state.projectId || ''),
    episodeNo: Number(state.episodeNo) || 0,
    stage: String(state.stage || ''),
    createdAt: String(state.createdAt || ''),
    updatedAt: String(state.lastAdvanceAt || state.createdAt || ''),
    assetsCount: null,
    assetsWithImage: null,
    shotsCount: null,
    videoCount: null,
    nextAction: '',
    liveError: '',
    reportExists: existsSync(reportPathOf(runId)),
    renderPath: currentRenderPath && existsSync(currentRenderPath) ? currentRenderPath : String(state.renderPath || ''),
    subtitlePath: currentSubtitlePath && existsSync(currentSubtitlePath) ? currentSubtitlePath : String(state.subtitlePath || ''),
  };
  try {
    const token = await loginToken(base, credentialsOf(configOf(config)));
      if (!token) throw new Error('未登录：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权');
    const status = await lookupRunStatus(base, token, state, { skipVariantScan: true });
    detail.stage = status.stage || detail.stage;
    detail.assetsCount = status.assetsCount;
    detail.assetsWithImage = status.assetsWithImage;
    detail.shotsCount = status.shotsCount;
    detail.videoCount = status.videoCount;
    detail.nextAction = state.needHuman
      ? 'confirm-assets'
      : state.renderPath
        ? (state.renderPartial ? 'render' : 'done')
        : state.shotsDone
          ? 'render'
          : state.assetsConfirmed
            ? 'generate-shots'
            : 'generate-assets';
  } catch (error) {
    detail.liveError = String(error?.message || error);
  }
  return detail;
}

async function readJsonBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readFormBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return new URLSearchParams(raw);
}

/** 读原始 body（音频上传用），超限返回 null。 */
async function readRawBody(req, limit = 20 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * 预览页「角色音色」的状态：已绑定的音色 + 未绑定角色的候选（带试听地址）。
 * 预览页的绑定/解绑按钮走同一份数据，保证页面和 Agent 看到的口径一致。
 */
let voiceLibraryCache = { base: '', at: 0, voices: [] };

export async function voiceStatePayload(config, runId) {
  const cfg = configOf(config);
  const base = apiBaseOf(config);
  const state = readRunState(runId);
  if (!state) return { ok: false, status: 404, error: `找不到 run：${runId || '(空)'}` };
  const token = await loginToken(base, credentialsOf(cfg));
  if (!token) return { ok: false, status: 401, error: '登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）' };
  const assetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token });
  const assetItems = assetsRes.json?.data?.items || [];
  const characters = assetItems.filter((asset) => String(asset?.assetType || '') === 'character');
  // 音色库 160 条、每次预览都拉一遍太慢；短缓存 10 分钟。
  let library = { voices: [] };
  if (characters.some((asset) => !resolveAssetVoice(asset))) {
    const cache = voiceLibraryCache;
    if (cache.base === base && cache.voices.length && Date.now() - cache.at < 10 * 60 * 1000) {
      library = { voices: cache.voices };
    } else {
      library = await fetchVoiceLibrary(base, token, { lang: 'zh' }).catch(() => ({ voices: [] }));
      if (library.voices.length) voiceLibraryCache = { base, at: Date.now(), voices: library.voices };
    }
  }
  const charactersOut = await Promise.all(characters.map(async (asset) => {
    const resolved = resolveAssetVoice(asset);
    const profile = characterProfile(asset);
    // 用户上传/生成的是私有对象：签不出地址说明音色文件已丢失，页面要能提示用户重绑。
    const playable = await resolvePlayableVoiceUrl(base, token, resolved).catch(() => ({ url: '', missing: false }));
    const audioUrl = playable.url;
    const text = resolved?.mode === 'description' ? String(resolved.voice || '') : '';
    return {
      assetId: profile.assetId,
      name: profile.name || profile.assetName,
      gender: profile.gender,
      age: profile.age,
      identity: profile.identity,
      bound: Boolean(resolved),
      audioMissing: Boolean(playable.missing),
      voiceName: resolved?.voiceName || '',
      mode: resolved?.mode || '',
      audioUrl,
      text,
      candidates: resolved
        ? []
        : voiceCandidatesForCharacter(library.voices, profile, { limit: 5 })
          .filter((candidate) => candidate.url)
          .map((candidate) => ({
            pageId: candidate.pageId,
            title: candidate.title,
            reason: candidate.reason,
            audioUrl: candidate.url,
          })),
    };
  }));
  return { ok: true, runId, projectId: state.projectId, previewPath: voicePreviewPath(runId), characters: charactersOut };
}

/** 生成音色的在途任务：同角色重复点击不再下单（避免重复扣费）。 */
const voiceGenerateJobs = new Map();

/** 预览页「生成音色」：调音频模型给角色生成一段音色样本，完成后自动绑定。 */
export async function generateVoiceForRun(config, { runId, assetId } = {}) {
  const base = apiBaseOf(config);
  const state = readRunState(String(runId || '').trim());
  if (!state) return { ok: false, status: 404, error: 'run not found' };
  const id = String(assetId || '').trim();
  const jobKey = `${state.runId || runId}|${id}`;
  if (voiceGenerateJobs.has(jobKey)) {
    return { ok: false, status: 409, error: '这个角色正在生成音色，请等它结束再试' };
  }
  const job = (async () => {
    const token = await loginToken(base, credentialsOf(configOf(config)));
    if (!token) return { ok: false, status: 401, error: '登录态无效' };
    const target = await findCharacterAsset(base, token, state.projectId, id);
    if (!target.ok) return target;
    const [projectRes, toolsRes] = await Promise.all([
      httpJson(`${base}/api/v1/story-projects/${state.projectId}`, { token }).catch(() => null),
      httpJson(`${base}/api/v1/tools?limit=500`, { token }).catch(() => null),
    ]);
    const metadata = projectRes?.json?.data?.metadata || {};
    const tools = toolsRes?.json?.data?.items || toolsRes?.json?.data || [];
    const profile = characterProfile(target.asset);
    // 样本朗读文本：约 30 个有效字，正常语速 7~10 秒；超过 10 秒的部分由 generateAssetVoice 裁剪掉。
    const sampleText = buildVoiceSampleText(profile.name || '这个角色');
    const result = await generateAssetVoice({
      base,
      token,
      asset: target.asset,
      projectId: state.projectId,
      canvasProjectId: Number(metadata.canvasProjectId || 0) || 0,
      metadata,
      tools,
      sampleText,
    });
    return { ...result, status: result.ok ? 200 : 400 };
  })();
  voiceGenerateJobs.set(jobKey, job);
  try {
    return await job;
  } finally {
    voiceGenerateJobs.delete(jobKey);
  }
}

/** 项目「音色」文件夹：上传到这里的音频才会出现在故事台「我的音色文件」。 */
export async function resolveVoiceFolder(base, token, metadata, projectId = '') {
  let meta = metadata && typeof metadata === 'object' ? metadata : {};
  if (!Number(meta.canvasProjectId || 0) && projectId) {
    // /metadata 端点不一定返回画布 id，退回项目详情里的 metadata。
    const detail = await httpJson(`${base}/api/v1/story-projects/${projectId}`, { token }).catch(() => null);
    meta = detail?.json?.data?.metadata || meta;
  }
  const canvasProjectId = Number(meta.canvasProjectId || 0) || 0;
  if (!canvasProjectId) return { canvasProjectId: 0, folderId: 0 };
  const r = await httpJson(`${base}/api/v1/user-files/folders?parent_id=all&canvasProjectId=${canvasProjectId}`, { token }).catch(() => null);
  const folders = Array.isArray(r?.json?.data) ? r.json.data : (r?.json?.data?.items || []);
  const voice = folders.find((folder) => String(folder?.folder_scope || '') === 'canvas'
    && Number(folder?.canvas_project_id) === canvasProjectId
    && String(folder?.folder_key || '') === 'voice'
    && !folder?.is_deleted);
  return { canvasProjectId, folderId: Number(voice?.id || 0) || 0 };
}

/** 预览页「上传自定义音色」：预签名上传音频 → 登记 userFile → 绑定到角色。 */
export async function uploadVoiceForRun(config, { runId, assetId, bytes, filename, mimeType }) {
  const base = apiBaseOf(config);
  const state = readRunState(String(runId || '').trim());
  if (!state) return { ok: false, status: 404, error: 'run not found' };
  const id = String(assetId || '').trim();
  if (!id) return { ok: false, status: 400, error: '缺少 assetId' };
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (!buffer.length) return { ok: false, status: 400, error: '音频内容为空' };
  if (buffer.length > 20 * 1024 * 1024) return { ok: false, status: 413, error: '音频超过 20MB 上限' };
  const token = await loginToken(base, credentialsOf(configOf(config)));
  if (!token) return { ok: false, status: 401, error: '登录态无效' };
  const target = await findCharacterAsset(base, token, state.projectId, id);
  if (!target.ok) return target;
  const metaRes = await httpJson(`${base}/api/v1/story-projects/${state.projectId}/metadata`, { token }).catch(() => null);
  const folder = await resolveVoiceFolder(base, token, metaRes?.json?.data || {}, state.projectId);
  const uploaded = await uploadVoiceFile(base, token, {
    bytes: buffer,
    filename,
    mimeType,
    canvasProjectId: folder.canvasProjectId,
    folderId: folder.folderId,
  });
  if (!uploaded.ok) return { ok: false, status: 400, error: uploaded.error };
  const bound = await bindAssetVoice(base, token, id, { voice: uploaded.voice, voiceName: uploaded.voiceName, voiceFileId: uploaded.fileId });
  if (!bound.ok) {
    // 绑定失败时删掉刚上传的文件，避免留下孤儿。
    await httpJson(`${base}/api/v1/user-files/${uploaded.fileId}`, { token, method: 'DELETE' }).catch(() => null);
  }
  return {
    ok: bound.ok,
    status: bound.ok ? 200 : 400,
    fileId: uploaded.fileId,
    voiceName: uploaded.voiceName,
    inVoiceFolder: Boolean(folder.folderId),
    error: bound.ok ? '' : `绑定失败：HTTP ${bound.status} ${bound.text}`,
  };
}

/** 预览页按钮：给角色绑定音色（pageId 查库，或直传音频 URL）。 */
export async function bindVoiceForRun(config, body = {}) {
  const base = apiBaseOf(config);
  const runId = String(body.runId || '').trim();
  const assetId = String(body.assetId || '').trim();
  const state = readRunState(runId);
  if (!state) return { ok: false, status: 404, error: 'run not found' };
  if (!assetId) return { ok: false, status: 400, error: '缺少 assetId' };
  const token = await loginToken(base, credentialsOf(configOf(config)));
  if (!token) return { ok: false, status: 401, error: '登录态无效' };
  const target = await findCharacterAsset(base, token, state.projectId, assetId);
  if (!target.ok) return target;
  let voice = String(body.voiceUrl || '').trim();
  let voiceName = String(body.voiceName || '').trim();
  const voiceFileId = Number(body.voiceFileId || 0) || 0;
  const pageId = Number(body.voicePageId || 0);
  if (!voice && voiceFileId) voice = `story-user-file:${voiceFileId}`;
  if (!voice && pageId) {
    const library = await fetchVoiceLibrary(base, token, { lang: 'zh' });
    const picked = library.voices.find((candidate) => candidate.pageId === pageId);
    voice = picked?.url || '';
    voiceName = voiceName || picked?.title || '';
  }
  if (!voice) return { ok: false, status: 400, error: '缺少 voiceUrl 或无效的 voicePageId' };
  const result = await bindAssetVoice(base, token, assetId, { voice, voiceName, voiceFileId });
  return {
    ok: result.ok,
    status: result.ok ? 200 : 400,
    voiceName,
    error: result.ok ? '' : `HTTP ${result.status} ${result.text}`,
  };
}

/** 预览页按钮：解除角色音色绑定。 */
export async function unbindVoiceForRun(config, body = {}) {
  const base = apiBaseOf(config);
  const runId = String(body.runId || '').trim();
  const assetId = String(body.assetId || '').trim();
  const state = readRunState(runId);
  if (!state) return { ok: false, status: 404, error: 'run not found' };
  if (!assetId) return { ok: false, status: 400, error: '缺少 assetId' };
  const token = await loginToken(base, credentialsOf(configOf(config)));
  if (!token) return { ok: false, status: 401, error: '登录态无效' };
  const target = await findCharacterAsset(base, token, state.projectId, assetId);
  if (!target.ok) return target;
  const result = await unbindAssetVoice(base, token, assetId);
  return { ok: result.ok, status: result.ok ? 200 : 400, error: result.ok ? '' : `HTTP ${result.status} ${result.text}` };
}

/** 校验资产属于该 run 的项目且是角色，避免拿别的项目 assetId 写绑定。 */
async function findCharacterAsset(base, token, projectId, assetId) {
  const assetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${projectId}/assets?page=1&limit=100`, { token });
  const target = (assetsRes.json?.data?.items || []).find((asset) => String(asset.id) === assetId);
  if (!target) return { ok: false, status: 404, error: '资产不属于该项目' };
  if (String(target.assetType || '') !== 'character') return { ok: false, status: 400, error: '只有角色支持绑定音色' };
  return { ok: true, asset: target };
}

/**
 * 用 myreels.tv 一次性 code 换插件自己的登录态。
 * 返回值里的 message 用于失败时回显。
 */
async function exchangeStudioCode(config, code) {
  const cfg = configOf(config);
  const base = (cfg.apiBaseUrl || DEFAULT_API).replace(/\/+$/, '');
  const authBase = (cfg.authBaseUrl || base).replace(/\/+$/, '');
  // 只在当前站点内兑换：跨 TLD（.tv ↔ .ai）拿别家的 code 去换既换不到，
  // 也会把一次性 code 泄露给另一个环境。
  const exchangeBases = [...new Set([authBase, base].filter(Boolean).map((value) => String(value).replace(/\/+$/, '')))];
  let exchangeBase = '';
  let data = {};
  let message = 'ticket exchange failed';
  for (const candidateBase of exchangeBases) {
    const r = await httpJson(`${candidateBase}/api/v1/auth/sso/exchange`, {
      method: 'POST',
      body: { client: 'myreels-studio', code },
      apiKey: cfg.publicApiKey || '',
    });
    const candidateData = r.json?.data?.data || r.json?.data || {};
    if (candidateData.accessToken) {
      data = candidateData;
      exchangeBase = candidateBase;
      break;
    }
    message = r.json?.message || message;
  }
  if (!data.accessToken) return { ok: false, message, apiKey: cfg.publicApiKey || '' };
  return { ok: true, data, exchangeBase, apiKey: cfg.publicApiKey || '' };
}

/** 交换成功后的落地：补用户名 + 写入本地登录态。 */
async function persistStudioSession(exchanged) {
  const { data, exchangeBase, apiKey } = exchanged;
  let username = String(data.username || '');
  let userId = String(data.userId || '');
  // 交换返回的 userId 有时是父账号/占位值（例如切到个人账号后仍给 1），以 /users/me 的真实 id 为准。
  {
    const me = await withTimeout(httpJson(`${exchangeBase}/api/v1/users/me`, { token: data.accessToken, apiKey }).catch(() => null), 6000, null);
    const u = me?.json?.data || me?.json || {};
    if (!username) username = String(u.username || u.display_name || u.email || '');
    if (u?.id) userId = String(u.id);
  }
  saveOAuthSession({
    accessToken: data.accessToken,
    refreshToken: data.refreshToken || '',
    userId,
    username,
    provider: 'myreels',
    apiBaseUrl: exchangeBase,
    operatorType: data.operatorType || 'user',
    operatorSubaccountId: data.operatorSubaccountId ?? null,
    operatorLabel: data.operatorLabel || '',
    authenticatedUserId: data.authenticatedUserId ?? null,
  });
}

const AUTH_RESULT_COPY = {
  zh: { successTitle: '登录成功', successBody: '插件已获取 MyReels 登录态，可以关闭此窗口。', wechatBody: '微信授权已完成，可以直接关闭当前标签页。', close: '关闭窗口', failTitle: 'MyReels Studio 登录失败', retry: '重新发起登录' },
  en: { successTitle: 'Signed in', successBody: 'MyReels Studio is now connected. You can close this window.', wechatBody: 'WeChat sign-in is complete. You can close this tab.', close: 'Close window', failTitle: 'MyReels Studio sign-in failed', retry: 'Sign in again' },
  ja: { successTitle: 'ログイン成功', successBody: 'MyReels Studio との連携が完了しました。このウィンドウを閉じられます。', wechatBody: 'WeChat の認証が完了しました。このタブを閉じてください。', close: 'ウィンドウを閉じる', failTitle: 'MyReels Studio ログイン失敗', retry: 'もう一度ログイン' },
  ko: { successTitle: '로그인 성공', successBody: 'MyReels Studio 연결이 완료되었습니다. 이 창을 닫아도 됩니다.', wechatBody: 'WeChat 인증이 완료되었습니다. 이 탭을 닫아 주세요.', close: '창 닫기', failTitle: 'MyReels Studio 로그인 실패', retry: '다시 로그인' },
};

function pickAuthLang(value) {
  const text = String(value || '').toLowerCase();
  if (text.startsWith('zh')) return 'zh';
  if (text.startsWith('ja')) return 'ja';
  if (text.startsWith('ko')) return 'ko';
  return 'en';
}

/**
 * 登录结果页。微信授权是在微信内置浏览器里完成的，页面无法用脚本关闭标签页，
 * 因此 provider=wechat 时不显示「关闭窗口」按钮，只提示用户手动关闭。
 */
function authResultHtml({ ok, lang, provider, heading, message }) {
  const copy = AUTH_RESULT_COPY[pickAuthLang(lang)] || AUTH_RESULT_COPY.en;
  const isWechat = String(provider || '').toLowerCase() === 'wechat';
  const title = ok ? copy.successTitle : copy.failTitle;
  const text = message || (ok ? (isWechat ? copy.wechatBody : copy.successBody) : '');
  const extra = !ok
    ? `<p style="font-size:13px"><a href="/plugins/myreels-studio/auth/start">${htmlEscape(copy.retry)}</a></p>`
    : isWechat
      ? ''
      : `<button onclick="tryClose()">${htmlEscape(copy.close)}</button>`;
  return `<!doctype html><meta charset="utf-8"><title>${htmlEscape(title)}</title><style>html,body{height:100%;margin:0}body{display:flex;align-items:center;justify-content:center;background:#f7f8fa;color:#1f2937;font-family:system-ui,"Microsoft YaHei",sans-serif}.card{text-align:center;padding:32px 40px;border:1px solid #e5e7eb;border-radius:16px;background:#fff;box-shadow:0 12px 36px rgba(15,23,42,.08);min-width:320px;max-width:560px}h1{font-size:22px;margin:0 0 12px}p{color:#6b7280;line-height:1.8;margin:0 0 20px;word-break:break-word}button{border:1px solid #d1d5db;background:#fff;color:#374151;border-radius:8px;padding:8px 18px;font-size:14px;cursor:pointer}button:hover{background:#f9fafb}</style><div class="card"><h1>${htmlEscape(ok ? copy.successTitle : heading || copy.failTitle)}</h1><p>${htmlEscape(text)}</p>${extra}</div><script>function tryClose(){try{window.close();}catch(e){}}try{window.parent.postMessage({type:'myreels-auth-ok',ok:${ok ? 'true' : 'false'}},'*');}catch(e){}</script>`;
}

// DSH 0.3 的 webServer 会拒绝跨站请求（Sec-Fetch-Site: cross-site），
// 浏览器从 myreels.tv 跳回 DSH 端口必然跨站。这里为登录单独起一个只绑定
// 127.0.0.1 的回调监听（不受 webServer 栅栏影响），完成后立即关闭。
const LOOPBACK_TTL_MS = 10 * 60 * 1000;
let loopbackListener = null;

function closeLoopbackListener() {
  if (!loopbackListener) return;
  const { server, timer } = loopbackListener;
  loopbackListener = null;
  if (timer) clearTimeout(timer);
  try {
    server.close();
  } catch {
    /* already closed */
  }
}

async function openLoopbackListener(config) {
  closeLoopbackListener();
  const server = createServer((rq, rs) => {
    const reply = (status, body, contentType = 'text/html; charset=utf-8') => {
      rs.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
      rs.end(body);
    };
    const target = new URL(rq.url || '/', 'http://127.0.0.1');
    if (target.pathname !== '/plugins/myreels-studio/auth/callback') {
      reply(404, 'not found', 'text/plain; charset=utf-8');
      return;
    }
    (async () => {
      const code = String(target.searchParams.get('code') || '');
      const state = String(target.searchParams.get('state') || '');
      const errorText = String(target.searchParams.get('error') || '');
      const lang = target.searchParams.get('lang') || '';
      const provider = target.searchParams.get('loginProvider') || '';
      if (errorText) {
        reply(200, authResultHtml({ ok: false, lang, provider, heading: '授权被取消', message: errorText }));
        return;
      }
      if (!code) {
        reply(200, authResultHtml({ ok: false, lang, provider, heading: '登录失败', message: '缺少授权码' }));
        return;
      }
      if (!consumeOAuthState(state)) {
        reply(200, authResultHtml({ ok: false, lang, provider, heading: '登录失败', message: '登录状态已失效，请重新发起登录' }));
        return;
      }
      try {
        const exchanged = await exchangeStudioCode(config, code);
        if (!exchanged.ok) throw new Error(exchanged.message);
        await persistStudioSession(exchanged);
        closeLoopbackListener();
        reply(200, authResultHtml({ ok: true, lang, provider }));
      } catch (error) {
        reply(200, authResultHtml({ ok: false, lang, provider, heading: '登录失败', message: String(error?.message || error) }));
      }
    })().catch((error) => {
      reply(500, authResultHtml({ ok: false, heading: '登录失败', message: String(error?.message || error) }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const timer = setTimeout(() => closeLoopbackListener(), LOOPBACK_TTL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  const port = server.address()?.port;
  loopbackListener = { server, timer, port };
  return port;
}

function htmlEscape(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 找到插件自己那一行 Loader entry（config-editor 需要它来写回配置）。
 * 优先用 ctx.fiber.entry；拿不到时回退到 configEditor.configuration()。
 */
function resolveOwnEntry(ctx, editor) {
  const own = ctx?.fiber?.entry;
  if (own) return own;
  try {
    const rows = editor?.configuration?.() || [];
    const hit = rows.find((row) => {
      const id = String(row?.entry?.options?.id || '');
      const name = String(row?.entry?.options?.name || '');
      return id.includes(PLUGIN_ID) || name === '@myreels/myreels-studio' || name === '@local/myreels-studio' || name === PLUGIN_ID;
    });
    return hit?.entry;
  } catch {
    return undefined;
  }
}

function updatePayload() {
  const cached = readUpdateCache();
  return cached
    ? {
        available: Boolean(cached.updateAvailable),
        localVersion: cached.localVersion || '',
        localSha: cached.localSha || '',
        localBranch: cached.localBranch || '',
        latestVersion: cached.latestVersion || '',
        latestSha: cached.latestSha || '',
        behindBy: cached.behindBy || 0,
        checkedAt: cached.checkedAt || 0,
        repo: cached.repo || '',
        branch: cached.branch || '',
        notice: updateNoticeText(),
        error: cached.error || '',
      }
    : null;
}

function registerPanelRoutes(ctx, config) {
  ctx.inject(['webServer'], (sctx) => {
    const dispose = sctx.webServer.register({
      kind: 'prefix',
      path: '/plugins/myreels-studio',
      // DSH 0.3 的 webServer 默认要求浏览器会话（auth='required'）。
      // SSO 入口必须能在**系统浏览器**里打开（那里没有 DSH 的登录 cookie），
      // 所以只把 /auth/* 放行，其余面板数据接口仍要求登录态。
      auth: (request) => {
        let pathname = '';
        let searchParams = null;
        try {
          const parsed = new URL(String(request?.url || '/'), 'http://127.0.0.1');
          pathname = parsed.pathname;
          searchParams = parsed.searchParams;
        } catch {
          pathname = '';
        }
        // 预览页/本地媒体代理：DSH 预览 iframe 可能没有会话 cookie，
        // 但必须携带绑定 runId 的短时能力令牌，不再对整个前缀匿名放行。
        if (pathname.startsWith('/plugins/myreels-studio/preview/')) {
          const runId = pathname.slice('/plugins/myreels-studio/preview/'.length).split('/')[0];
          let decoded = runId;
          try { decoded = decodeURIComponent(runId); } catch { /* keep raw */ }
          return verifyPreviewCapability(searchParams?.get('cap') || '', decoded) ? 'anonymous' : 'required';
        }
        if (pathname === '/plugins/myreels-studio/preview-media') {
          return verifyPreviewMediaCapability(
            searchParams?.get('cap') || '', searchParams?.get('runId') || '', searchParams?.get('url') || '',
          ) ? 'anonymous' : 'required';
        }
        return MYREELS_PUBLIC_PATHS.has(pathname) ? 'anonymous' : 'required';
      },
      async handler(req, res) {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname === '/plugins/myreels-studio/logout' && req.method === 'POST') {
          logoutAuthSession();
          res.writeHead(302, { Location: '/plugins/myreels-studio/tasks?loggedOut=1' });
          res.end();
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/login' && req.method === 'POST') {
          resumeAuthSession();
          res.writeHead(302, { Location: '/plugins/myreels-studio/tasks?loggedIn=1' });
          res.end();
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/auth/open' && req.method === 'POST') {
          try {
            const host = String(req.headers.host || '127.0.0.1');
            const startUrl = `http://${host}/plugins/myreels-studio/auth/start?external=1&_t=${Date.now()}`;
            const child = process.platform === 'win32'
              ? spawn('cmd.exe', ['/c', 'start', '', startUrl], { detached: true, stdio: 'ignore', windowsHide: true })
              : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [startUrl], { detached: true, stdio: 'ignore' });
            child.unref();
            sendJson(res, 200, { ok: true });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message || error) });
          }
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/auth/start' && req.method === 'GET') {
          const state = beginOAuthLogin();
          const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
          const host = String(req.headers.host || '127.0.0.1');
          const webBase = String(configOf(config).webBaseUrl).replace(/\/+$/, '');
          // 优先用独立的 loopback 监听：DSH 0.3 的 webServer 会对跨站回调返回 403。
          let redirectUri = `${proto}://${host}/plugins/myreels-studio/auth/callback`;
          try {
            const loopbackPort = await openLoopbackListener(config);
            if (loopbackPort) redirectUri = `http://127.0.0.1:${loopbackPort}/plugins/myreels-studio/auth/callback`;
          } catch {
            /* 端口不可用时退回 webServer 回调（至少还能用粘贴兜底） */
          }
          const loginUrl = `${webBase}/login?client=myreels-studio&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}&_t=${Date.now()}`;
          res.writeHead(302, { Location: loginUrl, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/auth/consume' && req.method === 'POST') {
          // DSH 0.3 起 webServer 会拒绝跨站（Sec-Fetch-Site: cross-site）请求，
          // 浏览器从 myreels.tv 跳回 127.0.0.1 的回调会被拦成 403。
          // 面板里提供一个「粘贴回调地址」入口：同源 POST 到这里完成兑换。
          try {
            const form = await readFormBody(req);
            const rawUrl = String(form.get('url') || '').trim();
            let code = String(form.get('code') || '').trim();
            let state = String(form.get('state') || '').trim();
            if ((!code || !state) && rawUrl) {
              try {
                const parsed = new URL(rawUrl);
                code = code || String(parsed.searchParams.get('code') || '');
                state = state || String(parsed.searchParams.get('state') || '');
              } catch {
                /* 交给下面的校验报错 */
              }
            }
            if (!code) {
              sendJson(res, 400, { ok: false, error: '缺少 code：请粘贴浏览器地址栏里的完整回调链接' });
              return;
            }
            if (!consumeOAuthState(state)) {
              sendJson(res, 400, { ok: false, error: '登录状态已失效，请先点「登录」重新发起，再粘贴回调链接' });
              return;
            }
            const exchanged = await exchangeStudioCode(config, code);
            if (!exchanged.ok) {
              sendJson(res, 400, { ok: false, error: String(exchanged.message || '兑换失败') });
              return;
            }
            await persistStudioSession(exchanged);
            sendJson(res, 200, { ok: true });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message || error) });
          }
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/auth/callback' && req.method === 'GET') {
          const code = String(url.searchParams.get('code') || '');
          const state = String(url.searchParams.get('state') || '');
          const errorText = String(url.searchParams.get('error') || '');
          const webLabel = siteLabelFor(configOf(config).webBaseUrl);
          const fail = (message) => {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(`<!doctype html><meta charset="utf-8"><title>MyReels Studio 登录失败</title><style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f7f8fa;color:#1f2937;padding:80px 24px;max-width:720px}h1{font-size:22px}p{color:#6b7280;line-height:1.8}a{color:#2563eb}</style><h1>MyReels Studio 登录失败</h1><p>${message}</p><p><a href="/plugins/myreels-studio/auth/start">重新打开 ${webLabel} 登录</a></p><script>try{if(window.opener){setTimeout(function(){window.close();},1200);}}catch(e){}</script>`);
          };
          if (errorText) { fail(`授权被取消：${errorText}`); return; }
          if (!code) { fail('缺少授权码'); return; }
          if (!consumeOAuthState(state)) { fail('登录状态已失效，请重新发起登录'); return; }
          try {
            const exchanged = await exchangeStudioCode(config, code);
            if (!exchanged.ok) throw new Error(exchanged.message);
            const data = exchanged.data;
            const exchangeBase = exchanged.exchangeBase;
            await persistStudioSession(exchanged);
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            const requestedLang = String(url.searchParams.get('lang') || req.headers['accept-language'] || '').toLowerCase();
            const callbackLang = requestedLang.startsWith('zh') ? 'zh' : requestedLang.startsWith('ja') ? 'ja' : requestedLang.startsWith('ko') ? 'ko' : 'en';
            const callbackCopy = {
              zh: { title: 'MyReels Studio 登录成功', heading: '登录成功', message: '插件已获取 MyReels 登录态，可以关闭此窗口。', connected: '插件已获取 MyReels 登录态。', close: '关闭窗口', manualClose: '浏览器不允许自动关闭此窗口，请手动关闭标签页。' },
              ja: { title: 'MyReels Studio ログイン成功', heading: 'ログイン成功', message: 'MyReels Studio との連携が完了しました。このウィンドウを閉じられます。', connected: 'MyReels Studio との連携が完了しました。', close: 'ウィンドウを閉じる', manualClose: 'ブラウザが自動で閉じることを許可していません。タブを手動で閉じてください。' },
              ko: { title: 'MyReels Studio 로그인 성공', heading: '로그인 성공', message: 'MyReels Studio 연결이 완료되었습니다. 이 창을 닫아도 됩니다.', connected: 'MyReels Studio 연결이 완료되었습니다.', close: '창 닫기', manualClose: '브라우저가 자동 닫기를 허용하지 않습니다. 탭을 직접 닫아 주세요.' },
              en: { title: 'MyReels Studio sign-in successful', heading: 'Signed in', message: 'MyReels Studio is now connected. You can close this window.', connected: 'MyReels Studio is now connected.', close: 'Close window', manualClose: 'The browser did not allow this window to close automatically. Please close the tab manually.' },
            };
            const callbackText = callbackCopy[callbackLang] || callbackCopy.en;
            const loginProvider = String(url.searchParams.get('loginProvider') || '').toLowerCase();
            const hideCloseControls = loginProvider === 'wechat';
            const successMessage = hideCloseControls ? callbackText.connected : callbackText.message;
            const closeControls = hideCloseControls
              ? ''
              : `<button id="closeButton" onclick="closeStudioWindow()">${callbackText.close}</button><p id="closeHint" style="display:none;color:#b45309;line-height:1.7">${callbackText.manualClose}</p>`;
            res.end(`<!doctype html><meta charset="utf-8"><title>${callbackText.title}</title><style>html,body{height:100%;margin:0}body{display:flex;align-items:center;justify-content:center;background:#f7f8fa;color:#1f2937;font-family:system-ui,"Microsoft YaHei",sans-serif}.card{text-align:center;padding:32px 40px;border:1px solid #e5e7eb;border-radius:16px;background:#fff;box-shadow:0 12px 36px rgba(15,23,42,.08);min-width:320px}h1{font-size:22px;margin:0 0 12px}p{color:#6b7280;line-height:1.8;margin:0 0 20px}button{border:1px solid #d1d5db;background:#fff;color:#374151;border-radius:8px;padding:8px 18px;font-size:14px;cursor:pointer}button:hover{background:#f9fafb}</style><div class="card"><h1>${callbackText.heading}</h1><p>${successMessage}</p>${closeControls}</div><script>function closeStudioWindow(){try{window.close();}catch(e){}setTimeout(function(){var hint=document.getElementById('closeHint');var button=document.getElementById('closeButton');if(hint){hint.style.display='block';}if(button){button.style.display='none';}},350);}try{window.parent.postMessage({type:'myreels-auth-ok'},'*');if(window.opener){setTimeout(function(){window.close();},1000);}}catch(e){}</script>`);
          } catch (error) {
            fail(String(error?.message || error));
          }
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/site' && req.method === 'GET') {
          const cfg = configOf(config);
          const editor = ctx.get('configEditor');
          const entry = resolveOwnEntry(ctx, editor);
          sendJson(res, 200, {
            ok: true,
            site: cfg.site,
            apiBaseUrl: cfg.apiBaseUrl,
            webBaseUrl: cfg.webBaseUrl,
            mediaHost: cfg.mediaHost,
            canEdit: Boolean(entry && editor),
          });
          return;
        }
        // 站点切换：写回当前插件行的配置（config-editor → profile patch），
        // 普通字段会让插件重启一次，apply 重新解析 baseUrl，改动即时生效。
        if (url.pathname === '/plugins/myreels-studio/site' && req.method === 'POST') {
          try {
            const form = await readFormBody(req);
            const siteInput = String(form.get('site') || '').trim();
            const wantsBase = form.has('baseUrl');
            const baseInput = String(form.get('baseUrl') || '').trim();
            const next = {};
            if (siteInput !== '') {
              const site = normalizeSite(siteInput);
              if (!site) {
                sendJson(res, 400, { ok: false, error: `未知站点：${siteInput}（只支持 tv / ai）` });
                return;
              }
              next.site = site;
            }
            if (wantsBase) next.baseUrl = baseInput;
            if (!Object.keys(next).length) {
              sendJson(res, 400, { ok: false, error: '缺少 site 或 baseUrl' });
              return;
            }
            // 切站点时清掉遗留的自定义 baseUrl：否则它会覆盖 site，
            // 面板显示已切换、实际请求还留在旧域名。
            if (next.site && !wantsBase) next.baseUrl = '';
            const editor = ctx.get('configEditor');
            const entry = resolveOwnEntry(ctx, editor);
            if (!entry || !editor) {
              sendJson(res, 503, { ok: false, error: '当前 profile 没有 config-editor，无法保存配置' });
              return;
            }
            // 用「解析后的地址」判断有没有真的变化，而不是比对原始配置字段：
            // 行配置可能来自多层 patch，raw 相等不代表生效值相等（反之亦然）。
            const before = configOf(config);
            const candidate = { ...(entry.options?.config || {}), ...next };
            const after = configOf(candidate);
            const noEffect = after.site === before.site
              && after.apiBaseUrl === before.apiBaseUrl
              && after.webBaseUrl === before.webBaseUrl
              && after.mediaHost === before.mediaHost;
            if (noEffect) {
              // 配置没变就别重启插件（重启会断连、还会再触发一次加载守卫）。
              sendJson(res, 200, {
                ok: true,
                site: before.site,
                apiBaseUrl: before.apiBaseUrl,
                webBaseUrl: before.webBaseUrl,
                mediaHost: before.mediaHost,
                restarting: false,
                relogin: false,
              });
              return;
            }
            const domainChanged = before.apiBaseUrl !== after.apiBaseUrl;
            // 先回包再改配置：编辑会重启本插件，等它完成再响应会断连。
            sendJson(res, 200, {
              ok: true,
              site: after.site,
              apiBaseUrl: after.apiBaseUrl,
              webBaseUrl: after.webBaseUrl,
              mediaHost: after.mediaHost,
              restarting: true,
              relogin: domainChanged,
            });
            if (domainChanged) logoutAuthSession();
            setImmediate(() => {
              editor.edit(entry, (current) => ({ ...current, ...next }))
                .catch((error) => {
                  // 已经回包 200，这里必须留下可见痕迹，否则用户只会看到下拉框弹回原值。
                  const message = `myreels-studio: 保存站点配置失败：${String(error?.message || error)}`;
                  try { ctx.logger?.('error', message); } catch { /* logger 不可用 */ }
                  try { console.error(message); } catch { /* 忽略 */ }
                });
            });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message || error) });
          }
          return;
        }        if (url.pathname === '/plugins/myreels-studio/project-preview') {
          if (authStatus().loggedOut) {
            res.writeHead(302, { Location: '/plugins/myreels-studio/tasks?loggedOut=1' });
            res.end();
            return;
          }
          const projectId = String(url.searchParams.get('projectId') || '').trim();
          const embed = url.searchParams.get('embed') === '1';
          // 预览是单页双 tab：刷新时只重建当前 tab，并保持 tab 选中。
          const previewTab = url.searchParams.get('tab') === 'shots' ? 'shots' : 'assets';
          const tabHash = previewTab === 'shots' ? '#shots' : '';
          const previewRoot = join(runsRoot(), '.previews');
          if (!projectId) {
            sendJson(res, 400, { error: 'projectId required' });
            return;
          }
          const projectRuns = () => listRuns().filter((run) => run.projectId === projectId && localRunVisible(run, authStatus()));
          const previewHasFigures = (file) => {
            try {
              const html = readFileSync(file, 'utf8');
              return /<figure\b/.test(html) && html.includes('myreels-preview-version') && /name="myreels-preview-version" content="24"/.test(html);
            } catch {
              return false;
            }
          };
          // 预览页里的原图/视频地址带短时能力令牌（48h）。缓存页放了几天后令牌过期，
          // 点开就会「图片加载失败」，所以复用前先看令牌是否还有余量，过期就重建。
          const previewStillValid = (file, runId) => {
            try {
              const html = readFileSync(file, 'utf8');
              // 新版预览页媒体走本地代理：抽一条链接实际验一次，快过期或本机密钥已变都要重建。
              const link = html.match(/\/plugins\/myreels-studio\/preview-media\?([^"]+)/);
              if (link) {
                const params = new URLSearchParams(link[1].replace(/&amp;/g, '&'));
                const cap = params.get('cap') || '';
                return previewCapabilityExpiryMs(cap) > Date.now() + 10 * 60 * 1000
                  && verifyPreviewMediaCapability(cap, params.get('runId') || '', params.get('url') || '');
              }
              // 没有签名 URL（例如全部使用本地缩略图）：按构建时间判断，超过 6 小时重建。
              const stat = statSync(file);
              return Date.now() - stat.mtimeMs < 6 * 60 * 60 * 1000;
            } catch {
              return false;
            }
          };
          const findPreview = (runs) => runs.find((run) => (
            ['assets.html', 'index.html'].some((name) => {
              const file = join(previewRoot, run.runId, name);
              return existsSync(file) && previewHasFigures(file);
            })
          ));
          const runs = projectRuns();
          const latest = findPreview(runs);
          const regenerate = url.searchParams.get('generate') === '1';
          if (latest && !regenerate) {
            const page = existsSync(join(previewRoot, latest.runId, 'assets.html')) ? 'assets.html' : 'index.html';
            const cached = join(previewRoot, latest.runId, page);
            if (previewStillValid(cached, latest.runId)) {
              const q = new URLSearchParams();
              if (embed) q.set('embed', '1');
              q.set('cap', signPreviewCapability(latest.runId));
              res.writeHead(302, { Location: `/plugins/myreels-studio/preview/${encodeURIComponent(latest.runId)}/${page}?${q.toString()}${tabHash}` });
              res.end();
              return;
            }
            // 缓存过期：继续往下走「重建」分支，而不是把过期页面给浏览器。
          }
          const emptyPage = (text) => `<!doctype html><meta charset="utf-8"><title>MyReels Studio · 资产预览</title><style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f7f8fa;color:#1f2937;padding:70px 24px;max-width:760px;margin:0 auto}.backbtn{display:inline-block;margin-bottom:18px;color:#2563eb;text-decoration:none;font-size:13px}h1{font-size:22px}p{color:#6b7280;font-size:14px;line-height:1.7}button{padding:8px 16px;border:0;border-radius:7px;background:#2563eb;color:#fff;font-size:13px;cursor:pointer}</style><a class="backbtn" href="/plugins/myreels-studio/tasks">← 返回任务列表</a><h1>资产预览</h1><p>${text}</p><button onclick="location.reload()">重试</button>`;
          if (!runs.length) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(emptyPage('这个项目还没有 run，先生成资产后再预览。'));
            return;
          }
          const runId = String((latest || runs[0]).runId || '');
          if (url.searchParams.get('generate') !== '1') {
            const loading = `<!doctype html><meta charset="utf-8"><title>MyReels Studio · 资产预览</title><style>html,body{margin:0;height:100%;font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f7f8fa;color:#1f2937}.loading-overlay{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px;background:rgba(247,248,250,.96);z-index:9999;font-size:13px;color:#374151}.spinner{width:28px;height:28px;border:3px solid #dbeafe;border-top-color:#2563eb;border-radius:50%;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}</style><div class="loading-overlay"><div class="spinner"></div><div id="preview-label">正在生成资产预览，请稍候…</div></div><script>(async()=>{const label=document.getElementById('preview-label');try{const u=new URL(location.href);u.searchParams.set('generate','1');const r=await fetch(u,{cache:'no-store',credentials:'same-origin'});if(!r.redirected)throw new Error('预览尚未生成');location.reload()}catch(e){if(label){label.textContent='生成失败：'+(e.message||e);label.insertAdjacentHTML('afterend','<p style="margin-top:10px"><a href="#" onclick="location.reload()">重试</a></p>')}}})();</script>`;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(loading);
            return;
          }
          try {
            let job = PREVIEW_BUILD_JOBS.get(projectId);
            if (!job) {
              job = buildPreview(config, { runId, scope: previewTab }).finally(() => PREVIEW_BUILD_JOBS.delete(projectId));
              PREVIEW_BUILD_JOBS.set(projectId, job);
            }
            await job;
          } catch (error) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(emptyPage(`生成失败：${String(error?.message || error)}`));
            return;
          }
          const after = findPreview(projectRuns());
          if (!after) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(emptyPage('项目里还没有可预览的资产图；生成资产后会自动刷新。'));
            return;
          }
          const page = existsSync(join(previewRoot, after.runId, 'assets.html')) ? 'assets.html' : 'index.html';
          const query = new URLSearchParams();
          if (embed) query.set('embed', '1');
          query.set('cap', signPreviewCapability(after.runId));
          if (regenerate) query.set('v', String(Date.now()));
          const suffix = query.toString() ? `?${query.toString()}` : '';
          res.writeHead(302, { Location: `/plugins/myreels-studio/preview/${encodeURIComponent(after.runId)}/${page}${suffix}${tabHash}` });
          res.end();
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/previews' || url.pathname === '/plugins/myreels-studio/previews/') {
          // 预览索引页已废弃；保留旧链接跳转到任务列表。
          res.writeHead(302, { Location: '/plugins/myreels-studio/tasks' });
          res.end();
          return;
        }
        // 预览页的音色状态与绑定/解绑：必须登录插件才有数据，和预览页同源。
        if (url.pathname === '/plugins/myreels-studio/voice-state' && req.method === 'GET') {
          if (authStatus().loggedOut) { sendJson(res, 401, { ok: false, error: 'logged out' }); return; }
          try {
            const payload = await voiceStatePayload(config, String(url.searchParams.get('runId') || '').trim());
            sendJson(res, payload.ok ? 200 : (payload.status || 400), payload);
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message || error) });
          }
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/voice/generate' && req.method === 'POST') {
          if (authStatus().loggedOut) { sendJson(res, 401, { ok: false, error: 'logged out' }); return; }
          try {
            const body = await readJsonBody(req);
            if (!body) { sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' }); return; }
            const result = await generateVoiceForRun(config, body);
            sendJson(res, result.status || (result.ok ? 200 : 400), {
              ok: result.ok,
              taskId: result.taskId || '',
              fileId: result.fileId || 0,
              voiceName: result.voiceName || '',
              mainImageRestored: Boolean(result.mainImageRestored),
              warning: result.warning || '',
              error: result.ok ? '' : result.error,
            });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message || error) });
          }
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/voice/upload' && req.method === 'POST') {
          if (authStatus().loggedOut) { sendJson(res, 401, { ok: false, error: 'logged out' }); return; }
          try {
            const mimeType = String(req.headers['content-type'] || 'audio/mpeg').split(';')[0].trim();
            if (!/^audio\//i.test(mimeType)) { sendJson(res, 400, { ok: false, error: '只支持音频文件（audio/*）' }); return; }
            let filename = String(req.headers['x-file-name'] || 'voice.mp3');
            try { filename = decodeURIComponent(filename); } catch { /* 保留原名 */ }
            const bytes = await readRawBody(req, 20 * 1024 * 1024);
            if (!bytes) { sendJson(res, 413, { ok: false, error: '音频超过 20MB 上限' }); return; }
            const result = await uploadVoiceForRun(config, {
              runId: String(url.searchParams.get('runId') || ''),
              assetId: String(url.searchParams.get('assetId') || ''),
              bytes,
              filename,
              mimeType,
            });
            sendJson(res, result.status || (result.ok ? 200 : 400), { ok: result.ok, fileId: result.fileId || 0, voiceName: result.voiceName || '', error: result.ok ? '' : result.error });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message || error) });
          }
          return;
        }
        if ((url.pathname === '/plugins/myreels-studio/voice/bind' || url.pathname === '/plugins/myreels-studio/voice/unbind') && req.method === 'POST') {
          if (authStatus().loggedOut) { sendJson(res, 401, { ok: false, error: 'logged out' }); return; }
          try {
            const body = await readJsonBody(req);
            if (!body) { sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' }); return; }
            const result = url.pathname.endsWith('/unbind')
              ? await unbindVoiceForRun(config, body)
              : await bindVoiceForRun(config, body);
            sendJson(res, result.status || (result.ok ? 200 : 400), { ok: result.ok, voiceName: result.voiceName || '', error: result.ok ? '' : result.error });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message || error) });
          }
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/open-media') {
          const wantsJson = String(req.headers.accept || '').toLowerCase().includes('application/json');
          const escHtml = (value) => String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
          const openMediaRid = String(url.searchParams.get('rid') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
          const openMediaNotify = (ok, message) => `<script>try{parent.postMessage({type:'myreels-open-media',rid:${JSON.stringify(openMediaRid)},ok:${ok ? 'true' : 'false'},message:${JSON.stringify(String(message || '')).replace(/</g, '\\u003c')}},'*')}catch(e){}</script>`;
          const reply = (status, ok, message, extra = {}) => {
            if (wantsJson) {
              sendJson(res, status, { ok, ...(ok ? {} : { error: message }), ...extra });
              return;
            }
            res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(`<!doctype html><meta charset="utf-8"><title>${ok ? '已调用本地播放器' : '无法打开视频'}</title><style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f7f8fa;color:#1f2937;padding:60px 24px;max-width:760px;margin:0 auto}h1{font-size:20px}p{color:#4b5563;font-size:14px;line-height:1.8;word-break:break-all}</style><h1>${ok ? '已调用本地播放器' : '无法打开视频'}</h1><p>${escHtml(ok ? (extra.file || '') : message)}</p>${ok ? '<p>如果本地播放器没有弹出，请直接用播放器打开上面的文件路径。</p><p>可关闭此页返回预览。</p>' : ''}${openMediaNotify(ok, message)}`);
          };
          if (req.method !== 'GET' && req.method !== 'POST') { reply(405, false, '仅支持 GET/POST'); return; }
          if (authStatus().loggedOut) { reply(401, false, '未登录'); return; }
          let runId = String(url.searchParams.get('runId') || '').trim();
          let file = String(url.searchParams.get('file') || '').trim();
          const shotNoParam = String(url.searchParams.get('shotNo') || '').trim();
          if ((!runId || !file) && req.method === 'POST') {
            const body = await readJsonBody(req).catch(() => null);
            if (body) {
              runId = runId || String(body.runId || '').trim();
              file = file || String(body.file || '').trim();
            }
          }
          if (!runId || (!file && !shotNoParam)) { reply(400, false, '缺少 runId 或 file/shotNo'); return; }
          if (!/^[A-Za-z0-9_-]{8,80}$/.test(runId)) { reply(400, false, '无效的 runId'); return; }
          const viewer = authStatus();
          const targetState = readRunState(runId);
          if (!targetState || !localRunVisible(targetState, viewer)) { reply(404, false, '找不到该成片所属任务或无权访问'); return; }
          const pageRoot = previewRootOf(url.searchParams, runId);
          if (shotNoParam) {
            // 分镜预览的“用本地播放器播放”：本地没有就下载平台最新视频到该集 shots 目录，再交给系统播放器。
            const shotNo = Number(shotNoParam);
            const episodeNo = Number(url.searchParams.get('episodeNo') || 0) || Number(targetState.episodeNo) || 0;
            if (!Number.isInteger(shotNo) || shotNo <= 0) { reply(400, false, '无效的 shotNo'); return; }
            const shotsDir = shotsDirForEpisode(targetState, episodeNo, pageRoot);
            if (!shotsDir) { reply(400, false, '找不到分镜目录'); return; }
            const base = apiBaseOf(config);
            const token = await loginToken(base, credentialsOf(config));
            if (!token) { reply(401, false, '登录态无效'); return; }
            // 始终按项目 + 集号查当前集 id：state.episodeId 可能已陈旧（平台重建/恢复过该集）。
            const er = await httpJsonPaged(`${base}/api/v1/story-projects/${targetState.projectId}/episodes?page=1&limit=200`, { token });
            const hit = (er.json?.data?.items || []).find((e) => Number(e.episodeNo) === episodeNo);
            let episodeId = String(hit?.id || '');
            if (!episodeId && episodeNo && Number(targetState.episodeNo) === episodeNo) episodeId = String(targetState.episodeId || '');
            if (!episodeId) { reply(404, false, '找不到该集'); return; }
            const sr = await httpJsonPaged(`${base}/api/v1/story-episodes/${episodeId}/shots`, { token });
            const shot = (sr.json?.data?.items || []).find((x) => Number(x.shotNo) === shotNo);
            if (!shot) { reply(404, false, '找不到该分镜'); return; }
            const got = await ensureShotFile({ base, token, shotsDir, shot });
            if (!got.file) { reply(502, false, got.error || '下载分镜视频失败'); return; }
            try {
              const player = openWithSystemPlayer(got.file);
              reply(200, true, '', { file: got.file, player });
            } catch (error) {
              reply(500, false, `调用本地播放器失败：${String(error?.message || error)}`);
            }
            return;
          }
          if (!OPENABLE_MEDIA_EXTENSIONS.includes(extname(file).toLowerCase())) { reply(400, false, '只支持打开视频文件'); return; }
          const filePath = resolvePath(file);
          const allowedDirs = new Set();
          const addDir = (dir) => { if (dir) allowedDirs.add(resolvePath(dir)); };
          try {
            for (const name of readdirSync(stateDir())) {
              if (!name.endsWith('.json') || name.includes('.tmp-')) continue;
              let st = null;
              try { st = readRunState(name.slice(0, -5)); } catch { st = null; }
              if (!st) continue;
              const sameProject = targetState.projectId
                ? String(st.projectId || '') === String(targetState.projectId)
                : String(st.runId || '') === String(targetState.runId);
              if (!sameProject || !localRunVisible(st, viewer)) continue;
              const layout = layoutOfState(st);
              if (layout?.finalDir) addDir(layout.finalDir);
              if (pageRoot) addDir(layoutOfState(st, pageRoot)?.finalDir);
              if (st.renderPath) addDir(pathDirname(st.renderPath));
              if (st.projectTitle) addDir(join(runsRoot(), String(st.projectTitle), '成片'));
            }
          } catch { /* ignore scan failure */ }
          if (!isAllowedMediaPath(filePath, [...allowedDirs])) { reply(403, false, '只能打开本项目成片目录中的视频'); return; }
          if (!existsSync(filePath) || !statSync(filePath).isFile()) { reply(404, false, '视频文件不存在'); return; }
          try {
            const player = openWithSystemPlayer(filePath);
            reply(200, true, '', { file: filePath, player });
          } catch (error) {
            reply(500, false, `调用本地播放器失败：${String(error?.message || error)}`);
          }
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/preview-media') {
          if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method not allowed' }); return; }
          const runId = String(url.searchParams.get('runId') || '');
          const cap = String(url.searchParams.get('cap') || '');
          const requestedUrl = String(url.searchParams.get('url') || '');
          if (!verifyPreviewMediaCapability(cap, runId, requestedUrl)) { sendJson(res, 403, { error: 'invalid preview capability' }); return; }
          if (!isPlatformMediaUrl(requestedUrl)) { sendJson(res, 400, { error: 'media url not allowed' }); return; }
          const target = new URL(requestedUrl);
          const base = apiBaseOf(config);
          const token = await loginToken(base, credentialsOf(config));
          if (!token) { sendJson(res, 401, { error: 'not logged in' }); return; }
          // 图片按地址不可变：落到项目共享缓存，面板反复打开不再回源。
          const imageMime = req.method === 'GET' && !req.headers.range ? imageMimeOf(requestedUrl) : '';
          const state = imageMime ? readRunState(runId) : null;
          const imageDir = state?.projectId && localRunVisible(state, authStatus()) ? previewMediaDir(runsRoot(), state.projectId) : '';
          const sendImage = (image) => {
            res.writeHead(200, { 'Content-Type': imageMime, 'Content-Length': image.length, 'Cache-Control': 'private, max-age=3600' });
            res.end(image);
          };
          const cachedImage = imageDir ? readCacheFile(mediaCachePath(imageDir, requestedUrl)) : null;
          if (cachedImage) { sendImage(cachedImage); return; }
          const mediaToken = await reusableMediaToken(base, token);
          if (mediaToken) target.searchParams.set('token', mediaToken);
          if (imageDir) {
            const { status, buf } = await loadMedia(imageDir, target, { timeoutMs: 5 * 60 * 1000 });
            if (buf) { sendImage(buf); return; }
            if (status >= 400) { sendJson(res, status, { error: `media upstream HTTP ${status}` }); return; }
            // 本机连不上 CDN（例如只有浏览器走了系统代理）：和视频一样跳转，让浏览器自己取。
          }
          // 视频/音频交给浏览器直接向 CDN 取，不经本机转发正文：DSH 桌面端转发时会丢掉 Content-Length，
          // 播放器拿不到长度就不能拖动。签名地址只出现在这次跳转里，不写进 HTML。
          res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        if (url.pathname.startsWith('/plugins/myreels-studio/preview/')) {
          // 预览页是只读静态文件（HTML/图片）。能进到这里的请求要么带本机签发的能力令牌，
          // 要么有 DSH 会话（见上面的 auth），不会有匿名请求触发构建。
          const rel = decodeURIComponent(url.pathname.slice('/plugins/myreels-studio/preview/'.length)).replace(/\\/g, '/');
          if (!rel || rel.includes('..')) {
            sendJson(res, 400, { error: 'bad preview path' });
            return;
          }
          // 静态预览只允许页面与图片，避免 preview-data.json 等内部文件被匿名读取。
          if (!/\.(?:html?|jpe?g|png|webp|gif|avif)$/i.test(rel)) {
            sendJson(res, 404, { error: 'preview file type not allowed' });
            return;
          }
          let file = join(runsRoot(), '.previews', rel);
          // 页面可能还没生成过，或产物根目录随工作区切换而变了：
          // 现场构建一次再返回，避免用户点开/刷新是 404。
          if (!existsSync(file) && /^([0-9a-f-]{8,})\/(assets|shots|index)\.html$/i.test(rel)) {
            const runId = rel.split('/')[0];
            const previewState = readRunState(runId);
            if (previewState && localRunVisible(previewState, authStatus())) {
              const jobKey = `preview:${runId}`;
              try {
                let job = PREVIEW_BUILD_JOBS.get(jobKey);
                if (!job) {
                  // buildPreview 会同时写 assets.html 与 shots.html，这里统一按 all 构建，
                  // 避免「先点 shots.html 只建了分镜」导致后点资产页内容不全。
                  job = buildPreview(config, { runId, scope: 'all' }).finally(() => PREVIEW_BUILD_JOBS.delete(jobKey));
                  PREVIEW_BUILD_JOBS.set(jobKey, job);
                }
                await job;
              } catch {
                /* 构建失败按下面的 404 处理 */
              }
              file = join(runsRoot(), '.previews', rel);
            }
          }
          if (!existsSync(file) || !statSync(file).isFile()) {
            // 浏览器点开时给可读的 HTML，而不是 JSON 错误
            if (/\.html?$/i.test(rel)) {
              res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
              res.end(`<!doctype html><meta charset="utf-8"><title>MyReels Studio · 预览未生成</title>
<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f7f8fa;color:#1f2937;padding:60px 24px;max-width:720px;margin:0 auto}h1{font-size:20px}p{color:#6b7280;font-size:14px;line-height:1.8}code{background:#eef2f7;padding:2px 6px;border-radius:4px}</style>
<h1>预览还没生成</h1><p>找不到 <code>${rel.replace(/[<>&]/g, '')}</code>。</p>
<p>可能原因：这一集还没有资产图，或预览构建失败。可以回到 MyReels 面板点「资产预览」重新生成，或稍后重试。</p>
<p><a href="/plugins/myreels-studio/tasks">← 返回任务列表</a></p>`);
              return;
            }
            sendJson(res, 404, { error: 'preview not found', path: rel });
            return;
          }
          const mime = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.mp4': 'video/mp4', '.css': 'text/css', '.js': 'text/javascript' }[extname(file).toLowerCase()] || 'application/octet-stream';
          res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
          res.end(readFileSync(file));
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/update') {
          // 轻量端点：面板单独拉更新状态，不依赖 /runs 的大 payload
          const info = pluginInstallInfo();
          const payload = updatePayload() || { available: false };
          sendJson(res, 200, { ...payload, version: info.version || payload.localVersion || '' });
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/tasks') {
          if (authStatus().loggedOut) {
            const webLabel = siteLabelFor(configOf(config).webBaseUrl);
            const page = `<!doctype html><meta charset="utf-8"><title>MyReels Studio · 已退出登录</title><style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f7f8fa;color:#1f2937;margin:0;padding:90px 24px;max-width:720px} .backbtn{position:fixed;top:14px;left:14px;z-index:100;padding:8px 14px;border:1px solid #d1d5db;border-radius:8px;background:#fff;color:#2563eb;text-decoration:none;font-size:13px}h1{font-size:22px;margin:0 0 10px}p{color:#6b7280;font-size:14px;line-height:1.8}button{padding:9px 18px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-size:13px;cursor:pointer}</style><a class="backbtn" href="/">← 返回 Harness</a><h1>已退出 MyReels Studio 登录</h1><p>插件已清除本地登录态，项目文件未删除。请通过 ${webLabel} 重新授权。</p><form method="get" action="/plugins/myreels-studio/auth/start"><button type="submit">使用 ${webLabel} 登录</button></form>`;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(page);
            return;
          }
          const taskBase = configOf(config).apiBaseUrl;
          const projectsToken = await withTimeout(loginToken(taskBase, credentialsOf(config)), 3000, '');
          let taskViewer = { userId: String(authStatus().userId || ''), username: String(authStatus().username || '') };
          if (projectsToken) {
            const meRes = await withTimeout(httpJson(`${taskBase}/api/v1/users/me`, { token: projectsToken, apiKey: configOf(config).publicApiKey || '' }).catch(() => null), 3000, null);
            const me = meRes?.json?.data || meRes?.json || {};
            taskViewer = { userId: String(me.id ?? taskViewer.userId ?? ''), username: String(me.username || taskViewer.username || '') };
          }
          const taskSession = authStatus();
          const runs = taskViewer.userId
            ? listRuns().filter((run) => localRunVisible(run, taskSession))
            : [];
          const stageLabels = { CREATED: '已创建', ANALYZING: '分析中', ANALYSIS_DONE: '分析完成', ASSETS_DONE: '资产完成', SHOTS_DONE: '分镜完成', RENDERED: '已出片', FAILED: '失败' };
          const groups = [];
          const byProject = new Map();
          for (const run of runs) {
            const key = run.projectId || `run:${run.runId}`;
            if (!byProject.has(key)) {
              const group = { projectId: run.projectId || '', title: run.title || run.projectId || run.runId, runs: [] };
              byProject.set(key, group);
              groups.push(group);
            }
            byProject.get(key).runs.push(run);
          }
          const remoteProjects = projectsToken ? await withTimeout(listRemoteProjects(taskBase, projectsToken), 3000, []) : [];
          for (const project of remoteProjects) {
            if (!project.projectId || byProject.has(project.projectId)) continue;
            const group = { projectId: project.projectId, title: project.title || project.projectId, runs: [] };
            byProject.set(project.projectId, group);
            groups.push(group);
          }
          const currentProjectId = groups[0]?.projectId || '';
          const rows = groups.map((group, index) => {
            const current = Boolean(group.projectId) && group.projectId === currentProjectId;
            const groupKey = `g${index}`;
            const epRows = [...group.runs].sort((a, b) => (Number(a.episodeNo) || 0) - (Number(b.episodeNo) || 0)).map((run) => {
              return `<tr class="eprow" data-project="${groupKey}" style="${current ? '' : 'display:none'}"><td><div class="ep">${run.episodeNo ? `EP ${run.episodeNo}` : '--'}</div><div class="rid">${htmlEscape(run.runId)}</div></td><td><span class="badge">${htmlEscape(stageLabels[run.stage] || run.stage || '--')}</span></td><td class="time">${htmlEscape(run.updatedAt)}</td><td class="actions"><form method="post" action="/plugins/myreels-studio/runs/${encodeURIComponent(run.runId)}/delete" onsubmit="return confirm('删除这一集任务的全部本地内容？\\n不会删除 WebUI 故事台数据。');"><button class="danger" type="submit">删除本地</button></form></td></tr>`;
            }).join('');
            const head = `<tr class="grouphead ${current ? 'current open' : ''}" data-project="${groupKey}" onclick="if(event.target.closest('a'))return;toggleProject('${groupKey}')"><td colspan="4"><span class="arrow">${current ? '▾' : '▸'}</span><a class="title" href="/plugins/myreels-studio/project-settings?projectId=${encodeURIComponent(group.projectId)}">${htmlEscape(group.title)}</a><span class="curr" style="${current ? '' : 'display:none'}">当前项目</span><span class="meta">${group.runs.length} 集</span><a class="act setting" style="margin-right:10px" href="/plugins/myreels-studio/project-preview?projectId=${encodeURIComponent(group.projectId)}">资产预览</a><a class="act setting" href="/plugins/myreels-studio/project-settings?projectId=${encodeURIComponent(group.projectId)}">项目设置</a></td></tr>`;
            return head + epRows;
          }).join('');
          const updCache = readUpdateCache();
          const updBanner = updCache && updCache.updateAvailable
            ? `<div style="max-width:1100px;margin:0 auto 12px;padding:9px 12px;border:1px solid #fed7aa;border-radius:8px;background:#fff7ed;color:#9a3412;font-size:13px;line-height:1.5">${htmlEscape(updateNoticeText())}</div>`
            : '';
          const page = `<!doctype html><meta charset="utf-8"><title>MyReels Studio · 任务列表</title><style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f7f8fa;color:#1f2937;margin:0;padding:70px 24px 24px}header{max-width:1100px;margin:0 auto 18px}h1{margin:0 0 6px;font-size:22px}.sub{color:#6b7280;font-size:13px}.backbtn{position:fixed;top:14px;left:14px;z-index:100;padding:8px 14px;border:1px solid #d1d5db;border-radius:8px;background:#fff;color:#2563eb;text-decoration:none;font-size:13px;box-shadow:0 1px 3px rgba(0,0,0,.08)}table{width:100%;max-width:1100px;margin:0 auto;border-collapse:collapse;background:#fff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden}th,td{padding:11px 14px;border-bottom:1px solid #eef0f3;text-align:left;font-size:13px;vertical-align:middle}th{background:#f9fafb;color:#6b7280;font-weight:500}.grouphead td{background:#f8fafc;padding:10px 14px;cursor:pointer}.grouphead.current td{background:#eff6ff;box-shadow:inset 3px 0 0 #2563eb}.arrow{display:inline-block;width:14px;color:#6b7280;font-size:11px}.grouphead .title{font-size:14px}.meta{margin-left:8px;font-size:11px;color:#6b7280}.setting{margin-left:auto;float:right}.ep{font-weight:600;color:#111827}.rid{color:#9ca3af;font-family:monospace;font-size:11px;margin-top:3px}.curr{display:inline-block;margin-left:8px;font-size:10px;color:#1d4ed8;background:#dbeafe;border:1px solid #bfdbfe;border-radius:999px;padding:1px 7px;vertical-align:middle}.title{color:#111827;text-decoration:none;font-weight:600}.title:hover{color:#2563eb}.rid{color:#9ca3af;font-family:monospace;font-size:11px;margin-top:3px}.badge{display:inline-block;padding:2px 9px;border-radius:999px;border:1px solid #a7f3d0;background:#ecfdf5;color:#047857;font-size:12px}.time{color:#6b7280;white-space:nowrap}.actions{display:flex;align-items:center;gap:8px;white-space:nowrap}.act{color:#2563eb;text-decoration:none;font-size:12px}.act:hover{text-decoration:underline}.muted{color:#9ca3af;font-size:12px}.actions form{display:inline}.danger{border:1px solid #fecaca;background:#fff1f2;color:#b91c1c;border-radius:6px;padding:4px 8px;font-size:12px;cursor:pointer}.danger:hover{background:#ffe4e6}.empty{max-width:1100px;margin:40px auto;color:#9ca3af;text-align:center}.loading-overlay{position:fixed;inset:0;display:none;align-items:center;justify-content:center;flex-direction:column;gap:10px;background:rgba(247,248,250,.86);z-index:9999;font-size:13px;color:#374151}.loading-overlay.show{display:flex}.spinner{width:28px;height:28px;border:3px solid #dbeafe;border-top-color:#2563eb;border-radius:50%;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}</style><div id="page-loading" class="loading-overlay"><div class="spinner"></div><div>正在加载项目设置…</div></div><a class="backbtn" href="/">← 返回 Harness</a><header><h1>MyReels Studio</h1><div class="sub">本地 run 状态；删除只清理本机文件，不删除 WebUI 故事台。 · <form method="post" action="/plugins/myreels-studio/logout" style="display:inline"><button type="submit" style="padding:2px 9px;border:1px solid #fecaca;border-radius:999px;background:#fff1f2;color:#b91c1c;font-size:12px;cursor:pointer">退出登录</button></form></div></header>${updBanner}${groups.length ? `<table><thead><tr><th>集</th><th>阶段</th><th>更新时间</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="empty">还没有任务。</div>'}<script>(()=>{const ov=document.getElementById('page-loading');const show=()=>ov.classList.add('show');document.addEventListener('click',e=>{const a=e.target.closest('a');if(a&&String(a.getAttribute('href')||'').includes('project-settings'))show()});document.addEventListener('submit',()=>show())})();</script><script>function toggleProject(key){const heads=document.querySelectorAll('tr.grouphead');const target=document.querySelector('tr.grouphead[data-project="'+key+'"]');if(!target)return;const opening=!target.classList.contains('open');document.querySelectorAll('tr.eprow').forEach(r=>{r.style.display='none'});heads.forEach(h=>{h.classList.remove('open');const a=h.querySelector('.arrow');if(a)a.textContent='▸'});if(opening){target.classList.add('open');const a=target.querySelector('.arrow');if(a)a.textContent='▾';document.querySelectorAll('tr.eprow[data-project="'+key+'"]').forEach(r=>{r.style.display=''});heads.forEach(h=>{h.classList.remove('current');const c=h.querySelector('.curr');if(c)c.style.display='none'});target.classList.add('current');const bc=target.querySelector('.curr');if(bc)bc.style.display='inline-block'}}</script>`;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(page);
          return;
        }
        const localDelete = url.pathname.match(/^\/plugins\/myreels-studio\/runs\/([0-9a-f-]{8,})\/local$/i);
        if (localDelete && req.method === 'DELETE') {
          const allowed = await canAccessRunWithConfig(config, localDelete[1]);
          if (!allowed.ok) { sendJson(res, allowed.status || 404, { error: 'run not found' }); return; }
          sendJson(res, 200, deleteLocalRun(localDelete[1]));
          return;
        }
        const deleteTask = url.pathname.match(/^\/plugins\/myreels-studio\/runs\/([0-9a-f-]{8,})\/delete$/i);
        if (deleteTask && req.method === 'POST') {
          const allowed = await canAccessRunWithConfig(config, deleteTask[1]);
          if (!allowed.ok) { sendJson(res, allowed.status || 404, { error: 'run not found' }); return; }
          deleteLocalRun(deleteTask[1]);
          res.writeHead(302, { Location: '/plugins/myreels-studio/tasks' });
          res.end();
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/project-settings') {
          if (authStatus().loggedOut) {
            res.writeHead(302, { Location: '/plugins/myreels-studio/tasks?loggedOut=1' });
            res.end();
            return;
          }
          const base = configOf(config).apiBaseUrl;
          const projectId = String(url.searchParams.get('projectId') || '').trim();
          const embed = url.searchParams.get('embed') === '1';
          const fragment = url.searchParams.get('fragment') === '1';
          if (!projectId) {
            res.writeHead(302, { Location: '/plugins/myreels-studio/tasks' });
            res.end();
            return;
          }
          const ownsProject = listRuns().some((run) => run.projectId === projectId && localRunVisible(run, authStatus()));
          if (!ownsProject) {
            sendJson(res, 404, { error: 'project not found for current user' });
            return;
          }
          if (req.method === 'GET' && !fragment) {
            const shell = `<!doctype html><meta charset="utf-8"><title>MyReels Studio · 项目设置</title><style>html,body{margin:0;height:100%;font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f7f8fa;color:#1f2937}.loading-overlay{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px;background:rgba(247,248,250,.96);z-index:9999;font-size:13px;color:#374151}.spinner{width:28px;height:28px;border:3px solid #dbeafe;border-top-color:#2563eb;border-radius:50%;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}</style><div class="loading-overlay"><div class="spinner"></div><div id="shell-label">正在加载项目设置…</div></div><script>(async()=>{const label=document.getElementById('shell-label');try{const u=new URL(location.href);u.searchParams.set('fragment','1');const r=await fetch(u,{cache:'no-store',credentials:'same-origin'});if(!r.ok)throw new Error('HTTP '+r.status);const html=await r.text();document.open();document.write(html);document.close()}catch(e){if(label)label.textContent='加载失败：'+(e.message||e)}})();</script>`;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(shell);
            return;
          }
          const token = await loginToken(base, credentialsOf(config));
          if (!token) {
            sendJson(res, 401, { error: 'missing credentials' });
            return;
          }
          if (req.method === 'POST') {
            const form = await readFormBody(req);
            const projectRes = await httpJson(`${base}/api/v1/story-projects/${projectId}`, { token });
            if (projectRes.status !== 200) {
              sendJson(res, projectRes.status, { error: 'project not readable' });
              return;
            }
            const metadata = { ...(projectRes.json?.data?.metadata || {}) };
            const tools = await loadStoryTools(base, token);
            const stringKeys = [
              'defaultVideoRatio', 'defaultImageRatio',
              'defaultCharacterRatio', 'defaultSceneRatio', 'defaultItemRatio', 'defaultCreatureRatio',
              'defaultCharacterTemplateSlug', 'defaultSceneTemplateSlug', 'defaultItemTemplateSlug', 'defaultCreatureTemplateSlug',
              'defaultCharacterVariantTemplateSlug', 'defaultSceneVariantTemplateSlug',
              'imageModelSlug', 'videoModelSlug', 'assetReview',
              'analysisReview', 'scriptAnalysisModelKey', 'scriptAnalyzerLlmGroup', 'scriptAnalyzerOutputLanguage', 'scriptAnalyzerAspectRatio',
            ];
            for (const key of stringKeys) {
              if (form.has(key)) metadata[key] = String(form.get(key) || '').trim();
            }
            if (form.has('imageModelSlug')) {
              const imageTool = tools.find((t) => String(t.slug || '') === String(metadata.imageModelSlug || ''));
              metadata.defaultImageModel = imageTool?.id ? String(imageTool.id) : '';
            }
            if (form.has('videoModelSlug')) {
              const videoTool = tools.find((t) => String(t.slug || '') === String(metadata.videoModelSlug || ''));
              // WebUI 的选项值优先用 modelName，modelName 为 {{model}} 时回退 slug。
              const optionValue = videoToolOptionValue(videoTool);
              // WebUI 以 defaultMultiVideoModel 为优先字段，defaultVideoModel 只作兼容；
              // 两个字段必须一起写，否则 WebUI 会继续显示旧模型。
              metadata.defaultMultiVideoModel = optionValue;
              metadata.defaultVideoModel = optionValue;
            }
            if (form.has('runBudgetPoints')) metadata.runBudgetPoints = Math.max(0, Number(form.get('runBudgetPoints')) || 0);
            if (form.has('scriptAnalyzerShotDurationSeconds')) metadata.scriptAnalyzerShotDurationSeconds = Math.max(1, Math.min(60, Number(form.get('scriptAnalyzerShotDurationSeconds')) || 30));
            if (form.has('scriptAnalyzerMaxShotsPerSegment')) metadata.scriptAnalyzerMaxShotsPerSegment = Math.max(0, Math.min(20, Number(form.get('scriptAnalyzerMaxShotsPerSegment')) || 0));
            if (form.has('scriptAnalyzerSpeechRate')) metadata.scriptAnalyzerSpeechRate = Math.max(1, Math.min(20, Number(form.get('scriptAnalyzerSpeechRate')) || 6));
            if (form.has('scriptAnalyzerScriptMode')) {
              Object.assign(metadata, scriptAnalysisModeMetadataPatch(form.get('scriptAnalyzerScriptMode')));
            } else if (form.has('scriptAnalyzerIsDirectorScript')) {
              Object.assign(metadata, scriptAnalysisModeMetadataPatch(form.get('scriptAnalyzerIsDirectorScript')));
            }
            if (form.has('imageParallelism')) metadata.imageParallelism = clampParallelism('image', form.get('imageParallelism'));
            if (form.has('videoParallelism')) metadata.videoParallelism = clampParallelism('video', form.get('videoParallelism'));
if (form.has('analysisEpisodesPerBatch')) metadata.analysisEpisodesPerBatch = clampAnalysisEpisodesPerBatch(form.get('analysisEpisodesPerBatch'));
            if (form.has('assetReview')) {
              const mode = String(form.get('assetReview') || 'manual');
              metadata.assetReview = ['manual', 'auto', 'off'].includes(mode) ? mode : 'manual';
              for (const name of readdirSync(stateDir()).filter((n) => n.endsWith('.json') && !n.includes('.tmp-'))) {
                const state = readRunState(name.replace(/\.json$/, ''));
                if (!state || String(state.projectId || '') !== projectId) continue;
                writeRunState(state.runId, {
                  ...state,
                  settings: { ...(state.settings || {}), assetReview: metadata.assetReview },
                });
              }
            }
            if (form.has('stylePageId')) {
              const id = String(form.get('stylePageId') || '').trim();
              metadata.defaultStyleWikiPromptIds = id ? [id] : [];
              if (id) {
                const styles = await fetchStyleCandidates(base, token, 100).catch(() => []);
                const style = styles.find((s) => String(s.pageId) === id) || null;
                const currentStyle = metadata.defaultStyleWikiPrompt && typeof metadata.defaultStyleWikiPrompt === 'object'
                  ? metadata.defaultStyleWikiPrompt
                  : {};
                // WebUI 通过 pageId/title 还原画风；只写 promptTemplate 会识别不到。
                metadata.defaultStyleIgnored = false;
                metadata.defaultStyleWikiPrompt = {
                  ...currentStyle,
                  pageId: Number(id),
                  title: String(style?.title || currentStyle.title || `Wiki ${id}`),
                  category: String(currentStyle.category || ''),
                  promptTemplate: String(currentStyle.promptTemplate || ''),
                  variables: Array.isArray(currentStyle.variables) ? currentStyle.variables : [],
                };
              }
            }
            if (form.has('styleText')) {
              const styleText = String(form.get('styleText') || '');
              const currentStyle = metadata.defaultStyleWikiPrompt && typeof metadata.defaultStyleWikiPrompt === 'object'
                ? metadata.defaultStyleWikiPrompt
                : {};
              if (styleText.trim()) metadata.defaultStyleIgnored = false;
              metadata.defaultStyleWikiPrompt = {
                ...currentStyle,
                promptTemplate: styleText,
              };
            }
            metadata.harnessSettingsCompletedAt = new Date().toISOString();
            const saved = await putProjectMetadata(base, token, projectId, metadata);
            if (saved.status !== 200) {
              sendJson(res, saved.status, { error: 'save failed' });
              return;
            }
            res.writeHead(302, { Location: `/plugins/myreels-studio/project-settings?projectId=${encodeURIComponent(projectId)}&saved=1${embed ? '&embed=1' : ''}` });
            res.end();
            return;
          }
const [projectRes, templates, styles, tools, analyzerTool] = await Promise.all([
            httpJson(`${base}/api/v1/story-projects/${projectId}`, { token }),
            listAssetTemplates(base, token).catch(() => []),
            fetchStyleCandidates(base, token, 30).catch(() => []),
            loadStoryTools(base, token),
  fetchAnalyzerTool(base, token, req.headers['accept-language'] || 'zh-CN').catch(() => null),
          ]);
          if (projectRes.status !== 200) {
            sendJson(res, projectRes.status, { error: 'project not readable' });
            return;
          }
          const project = projectRes.json?.data || {};
          const meta = project.metadata && typeof project.metadata === 'object' ? project.metadata : {};
          const typeLabels = { character: '角色', scene: '场景', item: '物品', creature: '生物' };
          const ratioKeys = { character: 'defaultCharacterRatio', scene: 'defaultSceneRatio', item: 'defaultItemRatio', creature: 'defaultCreatureRatio' };
          const tplKeys = { character: 'defaultCharacterTemplateSlug', scene: 'defaultSceneTemplateSlug', item: 'defaultItemTemplateSlug', creature: 'defaultCreatureTemplateSlug' };
          const templateFields = (() => {
            const select = (type, key, label) => {
              const options = templates.filter((t) => t.assetType === type);
              const current = String(meta[key] || '');
              const valueOf = (t) => String(t.id || t.slug || '');
              const matches = (t) => valueOf(t) === current || String(t.slug || '') === current;
              const opts = options.map((t) => `<option value="${htmlEscape(valueOf(t))}" ${matches(t) ? 'selected' : ''}>${htmlEscape(t.title || t.slug)}</option>`).join('');
              const currentOnly = current && !options.some(matches)
                ? `<option value="${htmlEscape(current)}" selected>当前模板（${htmlEscape(current)}）</option>`
                : '';
              return `<label>${label}<select name="${key}"><option value="">（使用主体模板 / 不指定）</option>${currentOnly}${opts}</select></label>`;
            };
            return [
              `<h3>角色</h3><div class="grid">${select('character', 'defaultCharacterTemplateSlug', '角色主体模板')}${select('character', 'defaultCharacterVariantTemplateSlug', '角色变体模板')}</div>`,
              `<h3>场景</h3><div class="grid">${select('scene', 'defaultSceneTemplateSlug', '场景主体模板')}${select('scene', 'defaultSceneVariantTemplateSlug', '场景变体模板')}</div>`,
              `<h3>物品 / 生物</h3><div class="grid">${select('item', 'defaultItemTemplateSlug', '物品模板')}${select('creature', 'defaultCreatureTemplateSlug', '生物模板')}</div>`,
            ].join('');
          })();
          const analyzerFields = (() => {
            const duration = Number(meta.scriptAnalyzerShotDurationSeconds || 30);
            // 档位跟平台分析工具 schema 走（当前线上是 0/15/30/45）；已保存的旧值（如 60）也保留在下拉里可见
            const durationOptions = shotDurationChoices(analyzerTool, duration).map((value) => `<option value="${value}" ${Number(value) === duration ? 'selected' : ''}>${value}</option>`).join('');
            const language = String(meta.scriptAnalyzerOutputLanguage || 'zh');
            const languageOptions = [['ja', '日语'], ['zh', '中文'], ['en', '英文'], ['ko', '韩语']]
              .map(([value, label]) => `<option value="${value}" ${value === language ? 'selected' : ''}>${label}</option>`).join('');
            const aspect = String(meta.scriptAnalyzerAspectRatio || meta.defaultVideoRatio || '9:16');
            const aspectOptions = ['9:16', '16:9', '1:1'].map((value) => `<option value="${value}" ${value === aspect ? 'selected' : ''}>${value === '9:16' ? '竖屏 9:16' : value === '16:9' ? '横屏 16:9' : '方形 1:1'}</option>`).join('');
            const scriptMode = resolveScriptAnalysisMode(meta);
            const scriptModeValue = scriptMode.source === 'default'
              ? defaultScriptAnalysisModeFromTool(analyzerTool)
              : scriptMode.value;
            const scriptModeOptions = scriptModeOptionsFromTool(analyzerTool)
              .map((mode) => `<option value="${mode.value}" ${mode.value === scriptModeValue ? 'selected' : ''}>${htmlEscape(mode.label)}</option>`)
              .join('');
            const review = String(meta.analysisReview || 'manual') === 'auto' ? 'auto' : 'manual';
            const reviewOptions = [['manual', '人工确认（默认）'], ['auto', '自动提交']]
              .map(([value, label]) => `<option value="${value}" ${value === review ? 'selected' : ''}>${label}</option>`).join('');
// 与 WebUI 故事台一致：读取 Analyzer schema 的 llm_group；请求时透传浏览器 Accept-Language，
// 否则平台会返回默认语言下的另一套模型选项，和 WebUI 中文界面不一致。
const llmSchema = analyzerTool?.userInputSchema?.llm_group && typeof analyzerTool.userInputSchema.llm_group === 'object'
  ? analyzerTool.userInputSchema.llm_group
  : {};
const llmOptions = Array.isArray(llmSchema.options) ? llmSchema.options : [];
const savedLlmGroup = String(meta.scriptAnalyzerLlmGroup || '');
const currentLlmGroup = llmOptions.some((option) => String(option?.value ?? '') === savedLlmGroup)
  ? savedLlmGroup
  : String(llmSchema.default || llmOptions[0]?.value || savedLlmGroup);
const llmOptionHtml = llmOptions.map((option) => {
  const value = String(option?.value ?? '').trim();
  const label = String(option?.label ?? value);
  return value
    ? `<option value="${htmlEscape(value)}" ${value === currentLlmGroup ? 'selected' : ''}>${htmlEscape(label)}</option>`
    : '';
}).join('');
const llmCurrentOnly = !llmOptions.length && currentLlmGroup
  ? `<option value="${htmlEscape(currentLlmGroup)}" selected>当前模型：${htmlEscape(currentLlmGroup)}</option>`
  : '';
            return `<h2>剧本分析</h2><div class="hint">分析任务提交前默认需要人工确认；确认前只创建剧本，不扣分析任务。</div><div class="grid">`
              + `<label>每个分镜时长上限（秒）<select name="scriptAnalyzerShotDurationSeconds">${durationOptions}</select></label>`
              + `<label>每个分镜内最多镜头数<input type="number" name="scriptAnalyzerMaxShotsPerSegment" min="0" max="20" value="${Math.max(0, Number(meta.scriptAnalyzerMaxShotsPerSegment) || 0)}"></label>`
              + `<label>台词语速<input type="number" name="scriptAnalyzerSpeechRate" min="1" max="20" value="${Math.max(1, Number(meta.scriptAnalyzerSpeechRate) || 6)}"></label>`
              + `<label>剧本分析模式<select name="scriptAnalyzerScriptMode">${scriptModeOptions}</select></label>`
+ `<label>分析模型<select name="scriptAnalyzerLlmGroup">${llmCurrentOnly}${llmOptionHtml}</select></label>`
              + `<label>输出语言<select name="scriptAnalyzerOutputLanguage">${languageOptions}</select></label>`
              + `<label>成片画幅<select name="scriptAnalyzerAspectRatio">${aspectOptions}</select></label>`
              + `<label>分析确认<select name="analysisReview">${reviewOptions}</select></label>`
              + `</div>`;
          })();
          const ratioOptions = ['9:16', '16:9', '3:4', '1:1'];
          const reviewMode = ['manual', 'auto', 'off'].includes(String(meta.assetReview || '')) ? String(meta.assetReview) : 'manual';
          const reviewOptions = [['manual', '人工确认（默认）'], ['auto', '自动确认'], ['off', '不审查']]
            .map(([value, label]) => `<option value="${value}" ${value === reviewMode ? 'selected' : ''}>${label}</option>`).join('');
          const ratioFields = Object.keys(typeLabels).map((type) => {
            const current = String(meta[ratioKeys[type]] || '');
            const opts = ratioOptions.map((r) => `<option value="${r}" ${r === current ? 'selected' : ''}>${r}</option>`).join('');
            return `<label>${typeLabels[type]}比例<select name="${ratioKeys[type]}">${opts}</select></label>`;
          }).join('');
          const videoRatios = ratioOptions.map((r) => `<option value="${r}" ${r === String(meta.defaultVideoRatio || '') ? 'selected' : ''}>${r}</option>`).join('');
          const styleIgnored = meta.defaultStyleIgnored === true;
          const styleId = !styleIgnored && Array.isArray(meta.defaultStyleWikiPromptIds) ? (meta.defaultStyleWikiPromptIds[0] || '') : '';
          const styleOptions = styles.map((s) => `<option value="${htmlEscape(s.pageId)}" ${String(s.pageId) === String(styleId) ? 'selected' : ''}>${htmlEscape(s.title || s.pageId)}</option>`).join('');
          const styleSelected = styles.some((s) => String(s.pageId) === String(styleId));
          const styleFallback = styleId && !styleSelected ? `<option value="${htmlEscape(styleId)}" selected>${htmlEscape(styleId)}（当前）</option>` : '';
          const imageTools = tools.filter((tool) => Array.isArray(tool.tags) && tool.tags.includes('s2i'));
          const videoTools = tools.filter((tool) => (
            String(tool.displayConfig?.resourceType || '') === 'general'
            && String(tool.displayConfig?.subCategory || '') === 'video_tool'
            && Array.isArray(tool.tags)
            && tool.tags.some((tag) => ['t2v', 'i2v'].includes(String(tag)))
          ));
          const modelName = (model) => String(model?.name || model?.modelName || '');
          const modelSort = new Intl.Collator('zh-Hans', { numeric: true, sensitivity: 'base' });
          const imageModels = modelOptionsFromTools(imageTools, 'image').list
            .sort((a, b) => modelSort.compare(modelName(a), modelName(b)));
          const videoModels = modelOptionsFromTools(videoTools, 'video').list
            .sort((a, b) => modelSort.compare(modelName(a), modelName(b)));
          const webuiImageTool = findImageTool(tools, meta);
          const webuiVideoTool = findVideoTool(tools, meta);
          const currentImageSlug = String(webuiImageTool?.slug || meta.imageModelSlug || '');
          const currentVideoSlug = String(webuiVideoTool?.slug || meta.videoModelSlug || '');
          const modelSelect = (list, key, current, label) => {
            const opts = list.map((m) => {
              const value = String(m.slug || m.modelName || '');
              const selected = value === current || String(m.modelName || '') === current;
              return `<option value="${htmlEscape(value)}" ${selected ? 'selected' : ''}>${htmlEscape(m.name || m.modelName || value)}${m.cost ? `（${m.cost} 点）` : ''}</option>`;
            }).join('');
            return `<label>${label}<select name="${key}"><option value="">（默认）</option>${opts}</select></label>`;
          };
          const ratioSelect = (key, label, current) => {
            const opts = ratioOptions.map((r) => `<option value="${r}" ${r === String(current || '') ? 'selected' : ''}>${r}</option>`).join('');
            return `<label>${label}<select name="${key}"><option value="">（未设）</option>${opts}</select></label>`;
          };
          const savedFlag = url.searchParams.get('saved') === '1';
          const imageParallelism = clampParallelism('image', meta.imageParallelism);
          const videoParallelism = clampParallelism('video', meta.videoParallelism);
const analysisEpisodesPerBatch = clampAnalysisEpisodesPerBatch(meta.analysisEpisodesPerBatch);
          const page = `<!doctype html><meta charset="utf-8"><title>MyReels Studio · 项目设置</title><style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f7f8fa;color:#1f2937;padding:${embed ? '12px 16px 16px' : '62px 20px 20px'};max-width:1040px;margin:0 auto}.topbar{position:fixed;top:14px;left:14px;z-index:100;display:flex;gap:8px}.backbtn{display:inline-flex;align-items:center;gap:6px;padding:8px 14px;border:1px solid #d1d5db;border-radius:8px;background:#fff;color:#2563eb;text-decoration:none;font-size:13px;box-shadow:0 1px 3px rgba(0,0,0,.08)}.backbtn:hover{background:#eff6ff}h1{font-size:20px;margin:0 0 4px}h2{font-size:13px;margin:14px 0 8px;border-bottom:1px solid #e5e7eb;padding-bottom:5px}h3{font-size:12px;color:#374151;margin:10px 0 6px}.hint{font-size:11px;line-height:1.55;color:#6b7280;margin:12px 0 10px}.sub{color:#6b7280;font-size:12px;margin-bottom:12px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px}.ratio-grid{margin-top:16px;grid-template-columns:repeat(6,minmax(0,1fr))}.half{max-width:50%;min-width:160px}label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:#374151}input,select,textarea{padding:6px 8px;border:1px solid #d1d5db;border-radius:7px;background:#fff;color:#111827;font-size:12px}textarea{min-height:52px;resize:vertical}.save{margin-top:0;padding:8px 16px;border:0;border-radius:7px;background:#2563eb;color:#fff;font-size:13px;cursor:pointer}.form-actions{display:flex;justify-content:flex-end;margin-top:14px}.ok{background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;padding:8px;border-radius:7px;margin-bottom:10px}.loading-overlay{position:fixed;inset:0;display:none;align-items:center;justify-content:center;flex-direction:column;gap:10px;background:rgba(247,248,250,.88);z-index:9999;font-size:13px;color:#374151}.loading-overlay.show{display:flex}.spinner{width:28px;height:28px;border:3px solid #dbeafe;border-top-color:#2563eb;border-radius:50%;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}</style>${embed ? '' : '<div class="topbar"><a class="backbtn" href="/plugins/myreels-studio/tasks">← 返回任务列表</a><form method="post" action="/plugins/myreels-studio/logout" style="margin-left:auto"><button type="submit" style="padding:8px 14px;border:1px solid #fecaca;border-radius:8px;background:#fff1f2;color:#b91c1c;font-size:13px;cursor:pointer">退出登录</button></form></div>'}<h1>${htmlEscape(project.title || projectId)}</h1><div class="sub">项目设置 · ${htmlEscape(projectId)}</div>${savedFlag ? '<div class="ok">已保存</div>' : ''}<form method="post" action="/plugins/myreels-studio/project-settings?projectId=${encodeURIComponent(projectId)}${embed ? '&embed=1' : ''}"><input type="hidden" name="projectId" value="${htmlEscape(projectId)}"><h2>默认模型</h2><div class="grid">${modelSelect(imageModels, 'imageModelSlug', currentImageSlug, '默认图片模型')}${modelSelect(videoModels, 'videoModelSlug', currentVideoSlug, '默认视频模型')}</div><h2>并行数量</h2><div class="grid"><label>图片并行数<input type="number" name="imageParallelism" min="1" max="${PARALLELISM_MAX.image}" value="${imageParallelism}"></label><label>视频并行数<input type="number" name="videoParallelism" min="1" max="${PARALLELISM_MAX.video}" value="${videoParallelism}"></label><label>一次分析集数<input type="number" name="analysisEpisodesPerBatch" min="1" max="100" value="${analysisEpisodesPerBatch}"></label></div><div class="hint">控制同时在跑的任务数（滚动池并发）；默认图片 ${PARALLELISM_DEFAULTS.image}、视频 ${PARALLELISM_DEFAULTS.video}。一次分析集数默认 5（1 表示单集提交），多集会在一次分析请求中提交，由平台服务端分集处理；过高会增加排队和签名 URL 过期风险。</div><h2>画风与比例</h2><div class="grid"><label class="half">画风模板<select name="stylePageId"><option value="">（不指定）</option>${styleFallback}${styleOptions}</select></label></div><div class="grid ratio-grid">${ratioSelect('defaultCharacterRatio', '角色比例', meta.defaultCharacterRatio)}${ratioSelect('defaultSceneRatio', '场景比例', meta.defaultSceneRatio)}${ratioSelect('defaultItemRatio', '道具比例', meta.defaultItemRatio)}${ratioSelect('defaultCreatureRatio', '生物比例', meta.defaultCreatureRatio)}${ratioSelect('defaultImageRatio', '默认片段比例', meta.defaultImageRatio)}${ratioSelect('defaultVideoRatio', '默认视频比例', meta.defaultVideoRatio)}</div><h2>基础</h2><div class="grid"><label class="half">预算点数<input type="number" name="runBudgetPoints" min="0" value="${htmlEscape(meta.runBudgetPoints || 0)}"></label><label class="half">资产审查模式<select name="assetReview">${reviewOptions}</select></label></div><div class="hint">人工确认：生成资产图前必须先用 myreels_asset_audit 审查提示词/参考图并 confirm；自动确认会跳过人工等待。</div>${analyzerFields}<h2>默认资产模板</h2><div class="hint">主体图使用主体模板；变体图优先使用变体模板，留空则回退主体模板。</div>${templateFields}${embed ? '' : '<div class="form-actions"><button class="save" type="submit">保存设置</button></div>'}</form><div id="page-loading" class="${fragment ? 'loading-overlay' : 'loading-overlay show'}"><div class="spinner"></div><div id="loading-label">正在加载项目设置…</div></div><script>(()=>{const ov=document.getElementById('page-loading');const label=document.getElementById('loading-label');const form=document.querySelector('form');requestAnimationFrame(()=>setTimeout(()=>ov.classList.remove('show'),350));window.addEventListener('message',event=>{if(event&&event.data&&event.data.type==='myreels-save-project-settings'){const form=document.querySelector('form');if(form)form.requestSubmit()}});if(form)form.addEventListener('submit',()=>{if(label)label.textContent='正在保存设置…';ov.classList.add('show')})})();</script>`;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(page);
          return;
        }
        if (url.pathname === '/plugins/myreels-studio/autonomy') {
          if (authStatus().loggedOut) { sendJson(res, 401, { error: 'logged out' }); return; }
          if (req.method === 'GET') { sendJson(res, 200, autonomyStatus()); return; }
          if (req.method === 'POST') {
            try {
              const body = await readJsonBody(req);
              sendJson(res, 200, setAutonomy(body));
            } catch (error) {
              sendJson(res, 400, { error: String(error?.message || error), ...autonomyStatus() });
            }
            return;
          }
        }
        if (url.pathname === '/plugins/myreels-studio/runs') {
          let auth = authStatus();
          const loginBaseUrl = String(configOf(config).webBaseUrl || '').replace(/\/+$/, '');
          let authProblem = null;
          const allLocalRuns = (() => { try { return listRuns(); } catch { return []; } })();
          if (auth.loggedOut) {
            sendJson(res, 200, { runs: [], projects: [], auth, webBaseUrl: loginBaseUrl, authProblem, autonomy: autonomyStatus(), update: updatePayload() });
            return;
          }
          const base = configOf(config).apiBaseUrl;
          const profileBase = (authStatus().apiBaseUrl || configOf(config).authBaseUrl || base).replace(/\/+$/, '');
          const token = await withTimeout(loginToken(base, credentialsOf(config)), 3000, '');
          let profile = null;
          let pointsBalance = null;
          let remoteProjects = [];
          // 登录/账号异常要如实报出来，不要用「用户1 / 0 点」这种兜底值糊过去（authProblem 已在上方声明）。
          const tokenPayload = readJwtPayload(token);
          const isSubaccount = auth.isSubaccount
            || String(tokenPayload?.provider || '') === 'subaccount'
            || String(tokenPayload?.operatorType || '') === 'subaccount';
          if (token && isSubaccount) {
            const [projectsRes, subRes] = await Promise.all([
              withTimeout(listRemoteProjects(base, token), 20000, []),
              withTimeout(httpJson(`${profileBase}/api/v1/subaccounts/me`, { token, apiKey: configOf(config).publicApiKey || '' }).catch(() => null), 8000, null),
            ]);
            remoteProjects = Array.isArray(projectsRes) ? projectsRes : [];
            const subList = Array.isArray(subRes?.json?.data?.items)
              ? subRes.json.data.items
              : (Array.isArray(subRes?.json?.data) ? subRes.json.data : []);
            const wantedSubaccountId = String(auth.operatorSubaccountId ?? '');
            const sub = subList.find((item) => String(item?.id ?? '') === wantedSubaccountId)
              || subRes?.json?.data?.subaccount
              || (subList.length === 1 ? subList[0] : {});
            const subError = String(subRes?.json?.error?.code || subRes?.json?.message || '');

            if (subRes?.status === 401 && /oauth|session|token/i.test(subError)) {
              logoutAuthSession();
              auth = authStatus();
              sendJson(res, 200, { runs: [], projects: [], auth, profile: null, pointsBalance: null, webBaseUrl: loginBaseUrl, authProblem, autonomy: autonomyStatus(), update: updatePayload() });
              return;
            }
            if (subRes && subRes.status === 403) {
              authProblem = describeAuthProblem({ subaccountStatus: 403, subaccountError: subError, tenantUserId: String(auth.userId || '') });
            }
            if (!subRes) {
              // 子账号信息接口不可达：说清楚，而不是后面按"看不到项目"去猜。
              authProblem = describeAuthProblem({ profileFetched: false, tenantUserId: String(auth.userId || '') });
            } else if (/USER_NOT_FOUND|user not found/i.test(subError)) {
              // 只有平台明确"查无此人"才判定登错账号；路由 404 之类不误报。
              authProblem = describeAuthProblem({
                profileStatus: Number(subRes.status || 0),
                profileError: subError,
                tenantUserId: String(auth.userId || tokenPayload?.tenantUserId || ''),
              });
            } else if (!authProblem && (subRes.status < 200 || subRes.status >= 300) && !(sub && sub.id)) {
              authProblem = describeAuthProblem({ profileFetched: false, tenantUserId: String(auth.userId || '') });
            }
            if (sub && (sub.id || sub.loginName || sub.displayName)) {
              const quota = Number(sub.monthlyQuotaPoints ?? sub.monthly_quota_points ?? 0);
              const used = Number(sub.usedPointsCurrentMonth ?? sub.used_points_current_month ?? 0);
              const weeklyQuota = Number(sub.weeklyQuotaPoints ?? sub.weekly_quota_points ?? 0);
              const weeklyUsed = Number(sub.usedPointsCurrentWeek ?? sub.used_points_current_week ?? 0);
              const monthlyRemaining = quota > 0 ? Math.max(0, quota - used) : null;
              const weeklyRemaining = weeklyQuota > 0 ? Math.max(0, weeklyQuota - weeklyUsed) : null;
              profile = {
                userId: String(sub.parentUserId ?? sub.parent_user_id ?? tokenPayload?.tenantUserId ?? auth.userId ?? ''),
                username: String(sub.loginName ?? sub.login_name ?? sub.username ?? ''),
                displayName: String(sub.displayName ?? sub.display_name ?? sub.username ?? ''),
                avatarUrl: String(sub.avatarUrl ?? sub.avatar_url ?? ''),
                isSubaccount: true,
                operatorSubaccountId: sub.id ?? null,
                subaccountPublicCode: String(sub.subaccountPublicCode ?? sub.subaccount_public_code ?? ''),
                quota: {
                  monthlyQuota: quota,
                  monthlyUsed: used,
                  monthlyRemaining,
                  weeklyQuota,
                  weeklyUsed,
                  weeklyRemaining,
                },
              };
              pointsBalance = monthlyRemaining;
            }
          } else if (token) {
            const [projectsRes, profileRes, balanceRes] = await Promise.all([
              withTimeout(listRemoteProjects(base, token), 20000, []),
              withTimeout(httpJson(`${profileBase}/api/v1/users/me`, { token, apiKey: configOf(config).publicApiKey || '' }).catch(() => null), 8000, null),
              withTimeout(httpJson(`${profileBase}/api/v1/users/balance`, { token, apiKey: configOf(config).publicApiKey || '' }).catch(() => null), 8000, null),
            ]);
            remoteProjects = Array.isArray(projectsRes) ? projectsRes : [];
            const u = profileRes?.json?.data;
            if (u) {
              profile = {
                userId: u.id ?? null,
                username: String(u.username || ''),
                displayName: String(u.display_name || u.displayName || ''),
                avatarUrl: u.avatar_url || u.avatarUrl || '',
              };
              // 账号切换后本地 userId 可能还是旧号（例如 1），会导致本地 run 被判成"别人的"。这里自愈。
              if (u.id && String(u.id) !== String(auth.userId || '')) {
                try {
                  updateAuthIdentity({ userId: String(u.id), username: String(u.username || '') || undefined });
                  auth = authStatus();
                } catch { /* 修不了就按原样继续 */ }
              }
            }
            const profileError = String(profileRes?.json?.error?.code || profileRes?.json?.message || '');
            authProblem = describeAuthProblem({
              profileStatus: Number(profileRes?.status || 0),
              profileError,
              tenantUserId: String(tokenPayload?.tenantUserId || auth.userId || ''),
            });
            if (!authProblem && !profileRes) {
              authProblem = describeAuthProblem({ profileFetched: false, tenantUserId: String(tokenPayload?.tenantUserId || auth.userId || '') });
            }
            if (profileRes?.status === 401 && /oauth|session|token/i.test(profileError)) {
              logoutAuthSession();
              auth = authStatus();
              sendJson(res, 200, { runs: [], projects: [], auth, profile: null, pointsBalance: null, webBaseUrl: loginBaseUrl, authProblem, autonomy: autonomyStatus(), update: updatePayload() });
              return;
            }
            const b = balanceRes?.json?.data;
            if (b) {
              const raw = b.total_points ?? b.totalPoints ?? b.points_balance ?? b.pointsBalance;
              const parsed = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
              pointsBalance = Number.isFinite(parsed) ? parsed : null;
            }
          }
          if (!profile && auth.userId) {
            const fallbackName = auth.isSubaccount
              ? (auth.operatorLabel || auth.username)
              : auth.username;
            profile = {
              userId: auth.userId,
              username: fallbackName,
              displayName: auth.isSubaccount ? (auth.operatorLabel || '') : '',
              avatarUrl: '',
              ...(auth.isSubaccount ? { isSubaccount: true, operatorSubaccountId: auth.operatorSubaccountId } : {}),
            };
          }
          // Local run ownership is keyed by the authenticated tenant user, not
          // by the parent user of a subaccount profile.
          const viewer = { userId: String(auth.userId || profile?.userId || ''), username: String(profile?.username || auth.username || '') };
          let visibleRuns = viewer.userId
            ? allLocalRuns.filter((run) => localRunVisible(run, auth))
            : [];
          const includeDeleted = url.searchParams.get('includeDeleted') === '1'
            || url.searchParams.get('includeDeleted') === 'true';
          if (!includeDeleted && token) {
            visibleRuns = await filterRunsByBackendProject(base, token, visibleRuns);
          }
          const visibleProjectIds = new Set(visibleRuns.map((run) => String(run.projectId || '')).filter(Boolean));
          const visibleProjects = visibleProjectsFor({
            isSubaccount: Boolean(auth.isSubaccount),
            ownerKey: String(auth.ownerKey || ''),
            tenantUserId: String(auth.userId || ''),
            projects: remoteProjects,
            visibleProjectIds,
          });
          // 「账号下有没有项目」以平台故事项目总数为准：面板只认插件管理的组，
          // 用 WebUI 建的项目不在其中，拿它当全集会把"能用"误报成"看不到任何项目"。
          const platformProjectRaw = await withTimeout(fetchStoryProjectTotal(base, token), 4000, null);
          const platformProjectTotal = Number.isFinite(Number(platformProjectRaw)) ? Number(platformProjectRaw) : null;
          let hiddenRuns = 0;
          try { hiddenRuns = allLocalRuns.filter((run) => !localRunVisible(run, auth)).length; } catch { hiddenRuns = 0; }
          if (!authProblem) {
            authProblem = describeAuthProblem({
              tenantUserId: String(auth.userId || tokenPayload?.tenantUserId || ''),
              // 用「插件管理的组」判定归属冲突：平台项目总数里含大量未接入的 WebUI 项目，
              // 拿它比可见数会把"只是没接入"误判成"都归属别人"。
              remoteProjectCount: remoteProjects.length,
              visibleProjectCount: visibleProjects.length,
              localRunCount: visibleRuns.length,
              hiddenRunCount: hiddenRuns,
              pointsBalance,
            });
          }
          let notice = null;
          if (!authProblem) {
            const unmanaged = platformProjectTotal === null ? 0 : Math.max(0, platformProjectTotal - remoteProjects.length);
            const parts = [];
            if (platformProjectTotal === 0 && visibleRuns.length > 0) {
              parts.push(`故事台里没有可管理的项目，只能操作已接入的 ${visibleRuns.length} 个集（确认站点/账号无误的话，可用 myreels_run_start 新建）`);
            } else if (platformProjectTotal === 0 && visibleRuns.length === 0) {
              parts.push('还没有故事项目：可用 myreels_run_start 新建，或在 MyReels 网页建好后用 myreels_project_open 接入');
            } else if (platformProjectTotal === null && remoteProjects.length === 0 && visibleRuns.length === 0) {
              parts.push('读取故事台项目列表失败（网络或接口不可达），稍后刷新面板重试');
            }
            if (unmanaged > 0) parts.push(`故事台里还有 ${unmanaged} 个项目没接入插件（用 myreels_project_open 接入后才能在这里管理）`);
            if (hiddenRuns > 0) parts.push(`本地还有 ${hiddenRuns} 个 run 属于其他登录账号，已隐藏；切回原账号才能操作它们`);
            if (parts.length) notice = `${parts.join('；')}。`;
          }
          sendJson(res, 200, { runs: visibleRuns, projects: visibleProjects, auth, profile, pointsBalance, webBaseUrl: loginBaseUrl, authProblem, notice, autonomy: autonomyStatus(), update: updatePayload() });
          return;
        }
        const match = url.pathname.match(/^\/plugins\/myreels-studio\/runs\/([A-Za-z0-9-]+)$/);
        if (match) {
          if (authStatus().loggedOut) { sendJson(res, 401, { error: 'logged out' }); return; }
          try {
            const detailBase = configOf(config).apiBaseUrl;
            const detailToken = await loginToken(detailBase, credentialsOf(config));
            let detailViewer = { userId: String(authStatus().userId || ''), username: String(authStatus().username || '') };
            if (detailToken) {
              const meRes = await httpJson(`${detailBase}/api/v1/users/me`, { token: detailToken, apiKey: configOf(config).publicApiKey || '' }).catch(() => null);
              const me = meRes?.json?.data || meRes?.json || {};
              // Keep the authenticated tenant identity for local run ownership;
              // a subaccount profile points at its parent user and must not
              // replace the local owner id used by run states.
              detailViewer = {
                userId: detailViewer.userId || String(me.id ?? ''),
                username: String(me.username || detailViewer.username || ''),
              };
            }
            const allowed = await canViewRun(detailBase, detailToken, detailViewer, match[1]);
            if (!allowed.ok) { sendJson(res, allowed.status || 404, { error: 'run not found' }); return; }
            const detail = await runDetail(config, match[1]);
            if (!detail) sendJson(res, 404, { error: 'run not found' });
            else sendJson(res, 200, detail);
          } catch (error) {
            sendJson(res, 500, { error: String(error?.message || error) });
          }
          return;
        }
        const reportMatch = url.pathname.match(/^\/plugins\/myreels-studio\/report\/([A-Za-z0-9-]+)$/);
        if (reportMatch) {
          if (authStatus().loggedOut) { sendJson(res, 401, { error: 'logged out' }); return; }
          const reportAccess = await checkRunAccess(config, reportMatch[1]);
          if (!reportAccess.ok) { sendJson(res, reportAccess.status || 404, { error: 'run not found' }); return; }
          const file = reportPathOf(reportMatch[1]);
          if (!existsSync(file)) {
            sendJson(res, 404, { error: 'report not generated', hint: 'run myreels_report first' });
            return;
          }
          sendJson(res, 200, { path: file, content: readFileSync(file, 'utf8') });
          return;
        }
        const mediaMatch = url.pathname.match(/^\/plugins\/myreels-studio\/media\/([A-Za-z0-9-]+)\.mp4$/);
        if (mediaMatch) {
          if (authStatus().loggedOut) { sendJson(res, 401, { error: 'logged out' }); return; }
          const mediaAccess = await checkRunAccess(config, mediaMatch[1]);
          if (!mediaAccess.ok) { sendJson(res, mediaAccess.status || 404, { error: 'run not found' }); return; }
          const state = readRunState(mediaMatch[1]);
          const file = state?.renderPath;
          if (!file || !existsSync(file)) {
            sendJson(res, 404, { error: 'render not found', hint: 'run myreels_render first' });
            return;
          }
          const size = statSync(file).size;
          res.setHeader('Content-Type', 'video/mp4');
          res.setHeader('Accept-Ranges', 'bytes');
          const range = String(req.headers.range || '');
          if (range.startsWith('bytes=')) {
            const [rawStart, rawEnd] = range.replace('bytes=', '').split('-');
            const start = Number(rawStart) || 0;
            const end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1;
            if (start >= size || end < start) {
              res.statusCode = 416;
              res.setHeader('Content-Range', `bytes */${size}`);
              res.end();
              return;
            }
            res.statusCode = 206;
            res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
            res.setHeader('Content-Length', end - start + 1);
            res.end(readFileSync(file).subarray(start, end + 1));
            return;
          }
          res.statusCode = 200;
          res.setHeader('Content-Length', size);
          res.end(readFileSync(file));
          return;
        }
        sendJson(res, 404, { error: 'not found' });
      },
    });
    return () => {
      closeLoopbackListener();
      dispose();
    };
  });
}

export function apply(ctx, config) {

  // 登录态与域名绑定：改了 site/baseUrl（面板或手工改 patch）之后，旧 token 属于别的站点，
  // 直接清掉，避免之后每个接口都 401。
  try {
    const cfg = configOf(config);
    const session = authStatus();
    const sessionBase = String(session.apiBaseUrl || '').replace(/\/+$/, '').toLowerCase();
    if (!session.loggedOut && session.hasToken && sessionBase && sessionBase !== String(cfg.apiBaseUrl).toLowerCase()) {
      logoutAuthSession();
    }
  } catch {
    /* 登录态读取失败不影响插件加载 */
  }
  let workingDirectoryService = null;
  ctx.inject(['workingDirectory'], (sctx) => {
    workingDirectoryService = sctx.workingDirectory;
    return () => { workingDirectoryService = null; };
  });
  ctx.inject(['workspaceRegistry'], (sctx) => {
    try {
      const workspace = sctx.workspaceRegistry?.list?.()[0];
      if (workspace?.path) setRuntimeWorkspaceDir(workspace.path);
    } catch { /* registry is optional */ }
    return () => {};
  });
  setRuntimeWorkspaceResolver(() => {
    const agent = toolExecutionStorage.getStore()?.agent;
    try {
      if (agent?.session && workingDirectoryService?.get) return workingDirectoryService.get(agent.session);
    } catch { /* use registry below */ }
    return '';
  });

  // 自升级运行时能力（DSH HMR / plugin_manager），不可用时工具降级返回重启或手动步骤
  const upgradeRuntime = { hmr: null, pluginManager: null };
  ctx.inject(['hmr'], (sctx) => {
    upgradeRuntime.hmr = sctx.hmr;
    return () => { if (upgradeRuntime.hmr === sctx.hmr) upgradeRuntime.hmr = null; };
  });
  ctx.inject(['pluginManager'], (sctx) => {
    upgradeRuntime.pluginManager = sctx.pluginManager;
    return () => { if (upgradeRuntime.pluginManager === sctx.pluginManager) upgradeRuntime.pluginManager = null; };
  });

  for (const factory of TOOL_FACTORIES) {
    ctx.inject(['tools'], (sctx) => {
      const tool = factory(config, upgradeRuntime);
      const originalExecute = tool.execute.bind(tool);
      const wrapped = {
        ...tool,
        execute(args, exec) {
          const requestedRunId = String(args?.runId || '').trim();
          if (requestedRunId) {
            const requestedState = readRunState(requestedRunId);
            if (requestedState && !localRunVisible(requestedState, authStatus())) {
              throw new Error('该 run 不属于当前操作者，已拒绝访问');
            }
          }
          return toolExecutionStorage.run({ agent: exec?.agent }, () => originalExecute(args, exec));
        },
      };
      const dispose = sctx.tools.register(wrapped);
      return () => dispose();
    });
  }

  // Canvas is an independent module: register its tool separately from the main tool factories.
  ctx.inject(['tools'], (sctx) => {
    try {
      const handle = registerCanvas({
        sctx,
        config,
        hooks: createCanvasHostHooks({ readRunState, authStatus, localRunVisible, toolExecutionStorage, pluginTaskTitle }),
      });
      return () => { try { handle?.dispose?.(); } catch { /* ignore dispose errors */ } };
    } catch {
      return () => {};
    }
  });

  registerPanelRoutes(ctx, config);

  // 版本检查：启动时后台刷新一次，之后每小时一次（失败静默；结果写缓存供面板与 systemPrompt 读取）
  try {
    void refreshUpdateCheck({ cfg: configOf(config), force: true }).catch(() => {});
    const timer = setInterval(() => { void refreshUpdateCheck({ cfg: configOf(config) }).catch(() => {}); }, 3600 * 1000);
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch { /* 版本检查失败不影响插件 */ }

  ctx.inject(['systemPrompt'], (sctx) => {
    const disposeEditingWorkflow = sctx.systemPrompt.section({
      name: EDITING_WORKFLOW_SECTION_NAME,
      order: 490,
      text: EDITING_WORKFLOW_PROMPT,
    });
    const disposeSection = sctx.systemPrompt.section({
      name: PLUGIN_ID,
      order: 500,
      text: [
        '[MyReels Studio] 插件已加载。',
        '工具：myreels_env_check / myreels_plan / myreels_settings / myreels_templates / myreels_run_start / myreels_run_status / myreels_run_confirm / myreels_run_advance / myreels_review_mode / myreels_review_items / myreels_script_split / myreels_script_check / myreels_script_fidelity / myreels_episode_add / myreels_episode_batch / myreels_wait / myreels_analysis_retry / myreels_analysis_confirm / myreels_runs / myreels_runs_claim / myreels_snapshot / myreels_preflight / myreels_segments / myreels_shot_audit / myreels_shot_split / myreels_dialogue_fit / myreels_asset_add / myreels_asset_main / myreels_asset_apply / myreels_draw_status / myreels_asset_audit / myreels_asset_detail / myreels_coverage / myreels_auto / myreels_render / myreels_report / myreels_finish / myreels_subtitles / myreels_subtitle / myreels_refcheck / myreels_assetcheck / myreels_assetfix / myreels_voice / myreels_shotfix / myreels_prompt_export / myreels_prompt_import / myreels_video_check / myreels_preview / myreels_logout / myreels_autonomy / myreels_rules / myreels_storage / myreels_project_open / myreels_upgrade。',
        '约束：未确认画风/画幅/预算前不得提交分析；不要直连生成服务。',
        '升级插件：用户说「升级/更新 myreels studio 插件」时，调用 myreels_upgrade（自动 git pull 并触发 DSH HMR 热重载；版本升级后仍建议提醒用户重启 DSH 以确保完全生效）。若返回 needsPluginManager=true，必须立即按返回的 steps 依次调用 DSH plugin_manager（remove_bundle → install_bundle），不要让用户手动操作；完成后告知用户已生效并建议重启 DSH 确认。',
        '多集：script_split 拆集 → run_start(首集) → wait → 本集资产/分镜/成片 → episode_add(下一集，自动继承设置) → wait；前集分析未完成时 episode_add 会拒绝。批量分析：Agent 根据剧本长度、场次密度、人物复杂度、平台承载与费用自行决定每任务覆盖集数（5 集只是建议默认值，不是固定规则）；同一项目同时只允许一个 StoryAnalysisRun，多集必须放入一次 analyze 请求的原始多集文本，由平台服务端分集；不要拆成多个同项目 analyze 请求并发提交；**在提交任何分析任务前，必须先给用户一份综合意见并取得明确确认**：剧本来源、总集数、本次一次提交覆盖哪些集、包含集数及理由、使用的分析模型/模板/画风/画幅、预计费用与耗时、风险；用户确认后同一方案内直接并行提交，不再逐任务重复确认；失败重试/补提交按方案执行并汇报。多集任务直接提交原始多集文本，不合并改写剧情；batch 只负责提交，不等待，之后按任务/集独立等待、失败只重试该批、完成一批即可先推进该批剧集。',
        '剧本格式：script_check classify 判导演本/普通本，validate 的 maxDurationSec 要传项目设置的分镜时长上限（15/30/45，默认 30）；WebUI「剧本分析模式」是三选一 scriptAnalyzerScriptMode（0 普通本 / 1 导演本（直通）/ 2 导演本（编译）），设置页与 run_start 都用这套值，旧布尔 scriptAnalyzerIsDirectorScript 仍兼容。识别为导演本（含草稿）时默认用 2（导演本（编译））；只有用户明确选择 1（导演本（直通））时才用直通。导演本一个分镜N=一个视频（默认按原始分镜时长一次生成，不默认拆段；只有模型单段上限不足且用户明确要求时才用 shot_split）；普通本不写分镜/时间码，用 第N集+【场】+人物+△动作+角色台词。转换规则文档随插件提供：docs/普通本转换规则.md、docs/导演本转换规则.md。**凡是与剧本相关的处理（格式识别、剧本转换、剧本优化、保真校验、拆集、分析、分镜生成依据等）都必须先参考对应的这两份规则文档；普通本按《普通本转换规则》，导演本按《导演本转换规则》，不得脱离规则或偏离原剧本。**',
        '生成前：script_fidelity 验剧情/台词/场景未变；myreels_asset_audit 输出完整资产/变体提示词、描述、参考图、分镜引用，Harness 必须结合剧本逐项判断准确性、参考素材是否足够，不要依赖固定字数/关键词规则；审查以剧本为准：没问题就原样确认放行（confirm=true + reviewNotes），**不要顺手改提示词**；只有发现硬冲突或用户要求时才用 assetfix 修，并说明理由；manual 模式确认后才能生成资产（以上提示词审查与确认只针对首次生成/补缺资产图；已有图资产的抽卡重做按下方抽卡规则直接生成，不走审查、不需要确认）。',
        '视频模型：默认使用项目设置视频模型；myreels_run_advance 可通过 videoModelSlug 显式指定其他可用模型，显式切换是允许的，但不会自动切换；H3 的提示词优化参数固定选自动（h3_video）；图片/视频并行数读取项目设置 imageParallelism（默认50，上限50）、videoParallelism（默认20，上限50），run_advance 用滚动池并发补位（完成一个立即补下一个，不整批等齐）；分镜视频只负责生成：run_advance(stage="shots") 完成后直接按生成结果收尾并进入下一步/成片；**生成后抽帧检查默认关闭**——不自动抽帧、不看图/视频验收、不询问是否重抽、不自动重抽/抽卡，现有视频保留，问题留剪映后期；**只有用户明确要求「出视频后抽帧检查/验收视频」时，才调用 myreels_video_check 按用户指定范围抽帧，再用 read_image 看联系表并回报问题**，检查后默认也只报告，不自动重抽；只有用户明确点名要求重做某个已有视频的分镜时才可用 force+shotNos，Agent 不得主动建议或触发；**资产提示词（角色/场景/物品/生物，含变体）与分镜提示词同一口径：默认直接使用分析产出原样生成，不要主动改写（不做“从头写一套提示词”；myreels_asset_add 只补漏、shotfix 只修个别硬冲突）**；只有用户明确要求优化，或审查发现提示词与剧本/资产硬冲突（人物、道具、场景、关键事实对不上）时才改，改前说明理由、改后报告改动并重新审查；优化/改写提示词时只重述剧本已有事实（人物、道具、数字、台词），不得新增剧本没有的事实、不得改台词与人物关系；生成分镜之前先用 myreels_shot_audit、myreels_refcheck、myreels_preflight 检查提示词与参考图（角色、道具、场景引用、关键事实）；检查结果只是事实，**不构成改写理由**——只有判断提示词确实有问题（与剧本/资产硬冲突、参考图引用错、超模型上限、或明确会导致生成失败）才修改，改前说明理由、改后报告改动并重新审查；措辞偏好（否定句多、句式啰嗦等）不算问题，照原样生成；插件只回报生成任务状态与失败数；分镜超过模型单段上限时阻止下单并提示拆短。',
      '状态与渲染：分镜完成只认 latestVideo 且有 url/userFileId；缺失分镜的渲染只输出 *.partial.mp4，不得覆盖正式成片；某镜重做后直接出片即可，render/finish/subtitles 会先把本地旧视频换成平台最新的（旧文件归档到 shots/history/），若提示某镜“没有自动替换”，必须转告用户由其决定，不得自行删除或移动用户文件；同一分镜的 H3 任务在跑时不要重复提交，插件会记录 shotTasks 并阻止重复扣点。同一会话负责多集时：资产生成/分镜生成可传 run_advance(..., submitOnly=true) 非阻塞提交：填满当前可用槽位后立即返回，先继续推进本剧其它集的分析/预审/资产，再用同一 runId 调用 run_advance 续查/补位；默认阻塞模式与 wait=true 完全保留。跨会话全局并发默认图片100/视频40（可在配置 globalImageParallelism/globalVideoParallelism 调整，<=0关闭；只做公平排队，不改变项目自身设置）；返回全局排队提示时稍后续查即可。run_advance(stage="shots") 默认每次最多等约 3 分钟，返回 stage=SHOTS_RUNNING（ok=true）表示仍在生成——不要停工，继续调用 myreels_run_advance(stage="shots", runId=…) 续查即可，已提交任务不会重复提交/扣点，直到返回 SHOTS_DONE 或 BLOCKED；想一次等到底可传 wait=true（最长 40 分钟）。',
      '音色：分镜视频的声音由视频模型当场生成，角色没有绑定音色时同一角色跨镜头的嗓音会不一致，因此**强烈建议本集分镜出场的角色先绑定音色**：未绑定不会阻止生成，但该角色不会注入参考音频，跨镜头嗓音可能不一致（run_advance / preflight 会以警告列出未绑定角色）。流程：myreels_voice(action="plan") 会给出每个角色的性别、年龄、身份、职业、剧情身份、性格与"特质"推断（如怯懦→温柔、阴狠→阴险、干练→职场、憨厚→暖男、贵气→宫廷），并按性别/年龄档/特质/版本新旧排序给候选（同族优先新版本）→ 你要综合**所有影响音色的属性**（不只性别年龄：身份、职业、剧情身份、性格、背景、年龄跨度）挑最贴合的，必要时忽略插件的特质推断。**绑定前先让用户选**：预览一律以**本地文件**交付：myreels_preview 返回 previewFilePath（绝对路径），用 markdown 链接或 present 文件卡片给用户——DSH 右侧「文档预览」可直接打开本地 HTML 并显示图片，不依赖端口、不依赖登录、重启不失效。**不要给 http://127.0.0.1:<端口> 的预览链接**：DSH 内置浏览器禁止打开应用自身源（error.application-origin），file:// 也被拒绝（只支持文档预览），系统浏览器里打开也没有授权。历史对话里出现过的带端口链接一律不要再转发（早就失效）；工具返回值里不会再出现任何预览 URL（只有本地绝对路径），不要自己补成链接；预览页（myreels_preview 生成的本地 HTML）的角色音色区只对已绑定音色的角色显示试听（已绑定角色的音色样本已内嵌为 data: URI，右栏文档预览静态沙箱里也能直接点播放）；未绑定角色只提示前往资产预览页绑定，不显示也不试听推荐音色；不含绑定/生成/上传按钮（页面顶部已用醒目文案注明进入路径）；绑定音色、生成音色、上传自定义音色、试听推荐音色都在面板「资产预览」入口里做：请他自己点击 DSH 左栏【MyReels Studio】→ 在任务列表找到项目 → 点击项目行右侧的【资产预览】，在「角色音色（试听）」卡片里试听候选、点「生成音色」（调音频模型生成样本后自动绑定，会计少量点数；生成的样本限制在 5~10 秒：朗读文本约 30 个有效字避免过短，超过 10 秒自动裁成 10 秒；若模型仍读出不足 5 秒会返回 warning 提示可重新生成或换模型）、上传自定义音色或直接点「绑定这个音色」，绑定完成你再继续；用户明确说"你帮我绑"时才用 myreels_voice(action="bind", confirm=true) 写入。用户在故事台/预览绑过的音色（含生成的、上传的）都算已绑定（preflight 会认，不用重复绑）。→ run_advance。run_advance 会按分镜台词把发声角色音色作为参考音频注入（模型 schema 有 audios 时，上限按 maxFiles），并回报超上限/提示词放不下等事实。音色由你判断，插件只给候选与事实，也不会自动改台词。',
      '分析重试：myreels_wait 遇到 R2/SSL 等传输失败会自动重提最多 2 次；空壳“生物”占位资产在审查中按提醒跳过，不再阻断。', 
'分析完成后：myreels_wait 会返回 earlyWarnings，提前指出“分镜时长超过当前模型单段上限”和“台词在分镜时长内说不完”；有警告时先换模型/拆镜/shotfix，再进入资产和分镜生成。myreels_auto 在生成前也会自动 preflight（preflight_gate 开启时）。',
        '台词时长：myreels_dialogue_fit 只提供事实（字数/估算秒数/超出），语速默认来自插件 config.speechRates，可用参数 charsPerSecond 覆盖；是否向用户提问、怎么问、给哪些选项由你按上下文决定；但只要打算改台词，必须先获得用户明确同意，并按用户确认的具体文案改，不同意只能延长/换长模型/拆镜/保持，禁止自动改台词。',
      '登录态：myreels_logout 只清除插件本地登录态，不会退出 MyReels 网页登录，也不删除项目或成片。重新登录通过 MyReels SSO 完成。',
      '链接与入口（重要，必须遵守）：回复里绝对不要给出任何本机地址、端口或插件路由链接——http://127.0.0.1:<端口>/…、http://localhost:…、/plugins/myreels-studio/… 一律禁止（包括 Markdown 链接、纯文本 URL、代码块里的地址），也不要提供任何替代说法（如“如果打不开，请用系统浏览器打开这个地址”“复制到浏览器访问”“也可以点这里”）；DSH 内置浏览器会拦截，系统浏览器同样有授权问题，用户只会无所适从。需要用户操作时只用纯文字按界面路径告诉用户，照抄以下口径：① 项目设置：「请点击 DSH 左栏的【MyReels Studio】，在任务列表找到项目「X」，点击该项目行右侧的【项目设置】，改好后点页面底部【保存】，然后告诉我」；② 登录/重新登录：「请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权」；③ 资产预览/成片/音色绑定：「点击 DSH 左栏的【MyReels Studio】，找到项目「X」，点击右侧的【资产预览】」，或直接用 myreels_preview 返回的本地文件路径/预览卡片交付。工具返回的任何相对路径（如 /plugins/…）只当内部标识，绝不能转述、拼接或作为备选地址给用户。myreels_preview 生成的本地预览 HTML 已内嵌平台缩略图（data: URI），DSH 文档预览静态模式可直接显示、点击缩略图可原生放大；单资产/单分镜/小页面还会内嵌原图（点击可看原图），全量页在文档预览里点击只放大缩略图，原图和分镜视频要到资产预览面板里看（本地 HTML 不含媒体签名，直接打开文件播不了分镜视频）；成片显示原视频首帧，点击由系统默认播放器打开原文件——预览页角色音色区仅已绑定角色可试听；未绑定只提示去资产预览，推荐音色不在预览页显示或试听；看原图或分镜视频、以及绑定/生成/上传音色请按上面第③条走左栏【MyReels Studio】→ 项目【资产预览】（预览页顶部已用醒目文案写明进入路径）。',
      '产物目录：myreels_storage get 查看当前产物根目录（默认 <workspace>/myreels-runs），set 可改（workspaceDir / runsRoot）；结构为 <root>/<剧名>/成片/epNN.mp4（正式成片）与 <root>/<剧名>/素材/epNN/（shots、edit-package、epNN.srt、epNN.subtitle-plan.json、epNN.review.md、epNN.repair.json、history/）；state 注册表仍在 ~/.dsh/storages/myreels-studio。',
      '接入既有项目：myreels_project_open list=true 列当前登录用户的故事项目，按 projectId 或剧名（如「示例短剧」）接入某一集，得到 runId 后 snapshot / asset_audit / run_advance / render / report / preview 照常使用；同项目同集默认复用已有 run，不重复建。',
'自主优化：全局开关由 myreels_autonomy 管理。默认开启：script_format_detect（识别导演本/普通本）、director_script_convert（导演本转换与校验）、normal_script_convert（普通本转换与校验）、script_fidelity_guard（剧本优化保真校验）、analysis_blockers（修复分析阻断项）、shot_prompt_optimize（优化分镜提示词）、shot_duration_fit（分镜时长与台词匹配）、asset_reference_audit（审查资产素材引用）、asset_reference_repair（补齐资产参考图）、asset_prompt_repair（资产提示词冲突建议，不自动改写）、preflight_gate（生成前预检）、transient_retry（传输失败重试）、auto_generation_retry（生成失败重试）、auto_render（完成后自动渲染）、auto_report（自动生成报告）、auto_preview（自动刷新预览）；默认关闭：duplicate_cleanup（重复 run 归档）、visual_asset_check（视觉一致性检查）。budget_fixed 固定开启不可关闭。用户说“关闭/开启某个自主优化”时调用 myreels_autonomy set；执行任何自主修复前先 list，关闭项不要自动执行，只提示用户可手动处理。',
        '字幕与成片：myreels_finish(runId, final=true) 出正式成片到 <root>/<剧名>/成片/epNN.mp4（带字幕）并同时额外生成无字幕成片 <root>/<剧名>/成片/epNN.nosub.mp4；写 素材/epNN/ 的 srt、subtitle-plan.json、review.md、repair.json；默认 final=false 只出 preview。字幕文字必须与台词完全一致（不许 ASR 取字），ASR 仅用于对时；横屏/竖屏/方屏档位按项目 settings.aspect 自动选（9:16 字号10/每行13/最多2行/距底约31%；16:9 字号12/每行20/距底约10%）；字幕为白色粗体、无描边无阴影。**字幕最多 2 行；断句必须由 Agent 判断：正式调用 finish(final=true) 前先看 myreels_subtitles 回报的超限事实，由 Agent 按语义/整句/词边界决定怎么断句，并通过 myreels_subtitles 的 planJson 或 epNN.subtitle-plan.json 写回；Agent 不让一句话被截断、不拆词，禁止依赖代码自动语义断句；代码只做 2 行硬限制和极端溢出保护。**一行一组是 Agent 的选择。',
        '成片交付优先级：默认的“生成→成片”流程不变，myreels_finish(final=true) 仍用于默认生成正式成片（FFmpeg 直出）。只有当用户明确说出剪剧、剪辑、精剪、接入剪映或明确要求在剪映里做后期时，才启用上方《剪剧/剪辑默认流程》：此时正式成片必须由剪映原生导出，myreels_finish(final=true) 不得当作剪映原生成片交付；只有用户当次明确要求插件直接出片或接受非剪映成片时，才可将它作为交付成片。此时 myreels_finish(final=false) 的预览、检查单、字幕与素材包仍按需生成。',
        '交付告知：无论使用 myreels_finish(final=true) 的默认 FFmpeg 出片，还是剪映剪辑流程，成片生成/剪辑完成后最终回复必须明确写出成片文件保存位置（完整绝对路径和文件名，例如 E:\\...\\成片\\epNN.mp4），不能只说“已完成/已导出/已保存”；剪映流程还需附草稿名与草稿路径、未解决时间码。',
      '审阅优化：myreels_review_items 读取某集 deliveryReview 的 review_items / quality_suggestions；按 shotNo/blockNo 判断问题类型：先看是提示词问题还是生成质量问题——生成质量问题（构图/光线/口型等）不改提示词；分镜视频只生成不重抽，问题留剪映后期；只有提示词与剧本/资产硬冲突时才用 shotfix 修个别硬冲突，涉及剧情/事实的再回剧本重分析；不要只读摘要，要逐项处理 blocking 项。',
        '原则：尽量由 Harness 决策并执行；**除必须由用户确认的特殊情况外，一般场景一律尽量自动完成，减少不必要的询问**——能自行判断的常规选项、常规修复（补图、接引用、改词、重试）、导出/预检/导入、继续推进、等待、收尾等直接做完并汇报，不要把选择或确认抛回给用户（缺参考图会自动补齐，不需人工确认，myreels_report 会列出补图明细）；默认保留原始分镜长度，不主动拆段。仅在以下必须确认的特殊情况才询问用户：①超预算/大额生成 ②改剧情/台词/人物关系 ③对外发布 ④删除/清空/解绑等破坏性操作 ⑤平台/插件明确要求用户本人确认的环节（如项目名称与分析参数确认、manual 资产图确认、新建/默认画布目标确认、绑定音色前由用户选）。可自主：跨集批量、多剧并行（操作前留痕、可回滚，完成后报告）。**已生成的资产与分镜一律不删除重建**：资产重做一律按抽卡处理（旧图自动进候选，可切回）；分镜视频只生成、默认不重抽、不删镜重建（仅用户明确点名要求重做某镜时才用 force+shotNos）。**删除/清空类操作**（删除资产、变体、分镜，清空主图，解绑音色，删除本机 run）只有用户明确说出「删除/清空/解绑」才执行：插件没有资产/分镜删除工具，不得以“删除重建”替代“重做”，也不要引导用户去 WebUI 删除；myreels_asset_main(action="clear") 必须用户明确要求才传 confirm=true。',
        '执行边界：代码只保留平台硬约束（模型存在性、数量/时长上限、预算闸门、资产模板），不固化创作流程；出错时优先自动修复并留痕。',
'提示词优化边界：允许优化运镜/镜头语言/构图/光影/节奏/画质，修正参考图标签与绑定、服装道具描述（不改变事实）；**禁止改台词、旁白、剧情顺序、人物关系、场景与道具事实、时间与因果**。**分镜提示词正文与参考图必须同步匹配：任何优化/导入/shotfix 只要正文新增或提到了画内角色、场景、关键物品/生物，就必须同时写入对应有图变体标签 (@变体名 | 资产名)；不能只改文字漏掉参考图，也不能只换图不改文字；多造型不确定时先核对剧本和参考图目录，禁止随意猜绑或让模型缺参考图生成。** 分镜提示词里的台词必须与剧本逐字一致；myreels_shotfix 会对比台词并校验正文与参考图绑定，台词有变化默认拒绝写入（只有用户明确同意改台词时才传 allowDialogueChange=true）。发现剧本本身有问题 → 报告用户，不擅自改剧本或剧情。',
        '批量提示词优化：用户想一次优化多集提示词、或嫌逐镜生成前优化慢时，用 myreels_prompt_export 导出多集 TXT+同名清单（只读故事台，免费；TXT 头部自带视频模型硬限制、可用参考图目录和逐镜诊断：无效/缺绑标签、超长提示词等）→ 严格按 TXT 内说明逐镜完整优化正文：**参考图绑定是重中之重**——逐一核对画内角色/场景/关键物品/生物是否都绑定目录中准确的有图变体，造型、时段、物品必须与剧本和画面一致，不能漏绑或张冠李戴；同时保留台词与剧情事实，只优化运镜/构图/光影/动作可拍性/画质/参考图绑定，并把每条提示词精简/控制到模型上限以内（诊断标出的超长镜头必须实际优化到上限内）→ 用 myreels_prompt_import 先 dryRun=true 预检，无阻断后由 Agent 直接 dryRun=false 写入故事台并汇报（无需再次询问用户；若预检有“多变体提及待选型”的警告，必须先按目录和剧本在优化稿中写准标签，不能留着候选就生成）。导入会规范参考图标签、补回旧提示词/变体缺失的绑定，并按画面描述保守补绑唯一可确定的有图资产（台词/音效/画外音不触发）；未解析/缺图/歧义标签、提示词超过模型上限、参考图超过模型上限都会按分镜拦截，改台词与导出后被并发改过的分镜也默认拦截；阻断/忽略/警告要逐条处理或报告。导入成功不等于通过检查：生成前仍必须保留并执行 myreels_refcheck、myreels_preflight、myreels_shot_audit、myreels_dialogue_fit，有问题照常修好再生成（目标是回写后无需人工二次调整即可直接生成）。',
        '资产模板+比例：生成角色/场景/物品/生物前，必须已选模板并写入比例；myreels_templates set 会按模板名自动推荐比例，缺任一不得生成；生成时按类型各用各的比例；模板布局默认不自动追加，需要四视图时显式 layout=template。',
        '资产详情：随时查看/修改单个资产用 myreels_asset_detail(runId, assetName/variantName/variantId)，默认返回该变体完整提示词、负向、描述、图与分镜引用；带 prompt/negativePrompt/description 参数直接写回平台（只改词不重生成，重新生成一律走抽卡（myreels_run_advance draw=true；myreels_assetfix 的 regenerate 也走抽卡，不再原地覆盖）；批量审查用 myreels_asset_audit 并按 assetName 过滤）。该变体 prompt 为空时文本在 description，写 prompt 会自动写 description；prompt 传空字符串=清空；默认只看当前在用变体，历史候选快照需 includeCandidates=true。资产重抽（抽卡）：某个资产/变体效果不好时，用 myreels_run_advance(stage="assets", draw=true, assetName) 抽卡，**默认只抽这个资产的主图一张**，不连带它的变体（要连带必须用户明确说“所有变体一起抽”，再传 drawVariants=true；单个变体用 variantName 点名）；默认每个目标只抽 1 张（不传 candidates 就是 1 张），完成后自动把最新一张设为当前图（默认 autoApply=true；想自己挑就传 autoApply=false）；只有用户明确说「抽 N 张」时才传 candidates=N（1~10，每张按图片单价计费）。**只要资产/变体已经出过图，再次生成（用户说「重做/重新生成/从新生成/再生成/补一张/换一张/再来一张」等，含错别字）一律按抽卡处理：新图先成为候选→设为当前图，旧图保留为候选；myreels_assetfix 的 regenerate 同样走抽卡；myreels_asset_add 只用于补缺的新资产，同名已存在会被拒绝；禁止删除重建、禁止原地覆盖、没有任何例外。**抽卡默认异步（wait=false）：立即返回 taskId，不阻塞对话；之后每约 30 秒调用 myreels_draw_status(runId) 查一次，查到 completed 会自动设为当前图。只有确实要一次拿到结果时才传 wait=true（同步等，最多 10 分钟）。任何会覆盖当前图的操作（asset_apply、asset_main 改主图、assetfix 抽卡、抽卡自动设图）都会先把被替换的旧图登记成候选「旧图快照·…」；旧图归档失败时直接中止覆盖，旧图保持当前，绝不丢图。回报里带候选 id 与签名图地址，用户挑好后用 myreels_asset_apply(runId, candidateId, assetName, variantName) 应用选中那张（variantName 为空则写回资产主图）。只给 assetName 时只抽该资产主图；要连带变体需显式 drawVariants=true。下单前先回报目标与预估费用。**用户已明确说重新生成/重做/再生成/换一张/补一张等且目标明确时：直接调用 myreels_run_advance(stage="assets", draw=true, …) 下单，不要做 snapshot / asset_detail / asset_audit / run_confirm / preflight / ask_user_question 等额外步骤，也不要等用户确认；只需在同一回合说明目标与预估费用（不阻塞下单）。只有目标不明确、需要跨多个资产选择、预算超限或用户要求先看方案时才询问。**',
      ].join('\n'),
    });
    const disposeCanvasSection = sctx.systemPrompt.section({
      name: 'myreels-canvas',
      order: 510,
      text: CANVAS_PROMPT_LINES.join('\n'),
    });
    const disposeUpdate = sctx.systemPrompt.context({
      name: 'myreels-update-notice',
      order: 550,
      text: () => updateNoticeText(),
    });
    const disposeContext = sctx.systemPrompt.context({
      name: 'myreels-active-runs',
      order: 600,
      text: () => activeRunsText(),
    });
    return () => {
      if (disposeUpdate) disposeUpdate();
      disposeEditingWorkflow();
      disposeSection();
      disposeContext();
      if (disposeCanvasSection) disposeCanvasSection();
    };
  });
}
