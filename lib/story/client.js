import { mayBeAccepted } from '../core/state.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { mapConcurrent } from '../core/util.js';
import { pluginTaskTitle, withPluginTaskTitle } from './task-title.js';
import { hubFor } from './task-hub.js';

const toolsListCache = new Map();
const TOOLS_LIST_CACHE_TTL_MS = 120 * 1000;

/**
 * 工具/模型目录短缓存：目录变化很慢，但不少检查与推进步骤每次都会拉一次。
 * 默认缓存 2 分钟，避免每次工具调用都等一次目录接口（约 2~3 秒）。
 */
export async function fetchToolsListCached(base, token, limit = 400) {
  const key = `${base}|${limit}|${String(token || '').slice(-12)}`;
  const hit = toolsListCache.get(key);
  if (hit && Date.now() - hit.at < TOOLS_LIST_CACHE_TTL_MS) return hit.res;
  const res = await httpJson(`${base}/api/v1/tools?limit=${limit}`, { token });
  if (res?.status === 200 && Array.isArray(res.json?.data?.items)) toolsListCache.set(key, { at: Date.now(), res });
  return res;
}

/**
 * 并发拉取多个资产的变体列表（有界并发），返回 Map<assetId, variants>。
 * 结果口径与逐个请求完全一致，只是把网络往返并行化。
 */
export async function fetchVariantsByAsset(base, token, assets, options = {}) {
  const list = Array.isArray(assets) ? assets : [];
  const entries = await mapConcurrent(list, Number(options?.concurrency) || 8, async (asset) => {
    const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${asset.id}/variants`, { token });
    return [asset.id, vs.json?.data?.items || []];
  });
  const map = new Map();
  for (const [id, variants] of entries) map.set(id, variants);
  return map;
}

export async function fetchStyleCandidates(base, token, pageSize = 8) {
  if (!token) return [];
  const paths = ['/api/v1/story-workbench/wiki-prompts/query', '/story-workbench/wiki-prompts/query'];
  for (const path of paths) {
    const r = await httpJson(base + path, {
      method: 'POST',
      token,
      body: { scope: 'public', taxonomyGroup: 'comic_prompt', taxonomySlug: 'art-style', pageSize },
    });
    if (r.status !== 200) continue;
    const data = r.json?.data ?? {};
    const items = Array.isArray(data.items) ? data.items : Array.isArray(data.pages) ? data.pages : Array.isArray(data) ? data : [];
    return items
      .map((x) => ({ pageId: String(x.pageId ?? x.id ?? ''), title: String(x.translation?.title || x.title || ''), summary: String(x.translation?.summary || x.summary || '') }))
      .filter((x) => x.pageId)
      .slice(0, pageSize);
  }
  return [];
}

export async function ensureGroup(base, token, name, storyProjectId) {
  const body = { name };
  if (storyProjectId) body.storyProjectId = storyProjectId;
  const r = await httpJson(`${base}/api/v1/canvas/project-groups`, { method: 'POST', token, body });
  return { status: r.status, id: Number(r.json?.data?.id ?? r.json?.id ?? 0), json: r.json };
}

export async function ensureStoryProjectForGroup(base, token, groupId, title) {
  const r = await httpJson(`${base}/api/v1/story-projects`, {
    method: 'POST',
    token,
    body: { ensureForProjectGroup: true, projectGroupId: groupId, title, projectType: 'drama', metadata: { source: 'dsh-agent' } },
  });
  const data = r.json?.data || r.json || {};
  return { status: r.status, projectId: String(data.storyProjectId || data.project?.id || data.id || ''), json: r.json };
}

export async function putProjectMetadata(base, token, projectId, metadata) {
  return httpJson(`${base}/api/v1/story-projects/${projectId}`, { method: 'PUT', token, body: { metadata } });
}

export async function ensureCanvas(base, token, projectId, groupId, name) {
  const p = await httpJson(`${base}/api/v1/story-projects/${projectId}`, { token });
  const meta = p.json?.data?.metadata && typeof p.json.data.metadata === 'object' ? p.json.data.metadata : {};
  if (Number(meta.canvasProjectId) > 0) return Number(meta.canvasProjectId);

  const canvasName = String(name || p.json?.data?.title || 'MyReels 画布');
  const c = await httpJson(`${base}/api/v1/canvas/projects`, {
    method: 'POST',
    token,
    body: {
      name: canvasName,
      canvas_data: { version: 1, elements: [], zoom: 25, panOffset: { x: 0, y: 0 }, canvasName, generators: [], videoGenerators: [], audioGenerators: [] },
      contentRevision: 1,
      content_revision: 1,
      allow_empty_overwrite: true,
      allowEmptyOverwrite: true,
    },
  });
  const canvasProjectId = Number(c.json?.data?.id || 0);
  if (!canvasProjectId) return 0;
  if (groupId) {
    await httpJson(`${base}/api/v1/canvas/project-group-bindings`, {
      method: 'POST',
      token,
      body: { canvasProjectGroupId: Number(groupId), canvasProjectId, bindingRole: 'project_canvas' },
    });
  }
  await putProjectMetadata(base, token, projectId, {
    ...meta,
    canvasProjectId,
    ...(groupId ? { canvasProjectGroupId: Number(groupId), projectGroupId: Number(groupId) } : {}),
  });
  return canvasProjectId;
}

/** 从媒体 URL 取完整 objectKey（含 private/ 之后的目录），用于精确匹配文件。 */
export function objectKeyOfMediaUrl(url) {
  const raw = String(url || '').split('?')[0].split('#')[0];
  if (!raw) return '';
  if (raw.startsWith('private/')) return raw;
  const idx = raw.indexOf('/private/');
  if (idx >= 0) return raw.slice(idx + 1);
  const parts = raw.split('/').filter(Boolean);
  if (!parts.length) return '';
  // 没有 private/ 前缀时至少保留「目录/文件名」，避免只按文件名跨项目匹配。
  return parts.length >= 2 ? parts.slice(-2).join('/') : parts[0];
}

/**
 * 由媒体 URL 反查 user_files.id。
 * 关键约束：只接受能唯一确定的文件。生成产物的文件名经常是通用的
 * （如 story_asset_variants_generate.png），按文件名后缀匹配会把别的项目/别人的文件
 * 绑到本项目的变体上，因此同名文件超过一个时宁可返回空。
 */
export async function resolveUserFileIdByUrl(base, token, url, taskId, scope = {}) {
  const key = objectKeyOfMediaUrl(url);
  const baseName = key.split('/').pop();
  if (!baseName) return '';
  const projectId = String(scope?.storyProjectId || scope?.projectId || '').trim();
  const probes = [];
  if (taskId) probes.push(`${base}/api/v1/user-files?taskId=${encodeURIComponent(taskId)}&limit=20`);
  if (projectId) probes.push(`${base}/api/v1/user-files?storyProjectId=${encodeURIComponent(projectId)}&limit=1000`);
  probes.push(`${base}/api/v1/user-files?limit=1000`);
  for (const probe of probes) {
    const r = await httpJson(probe, { token });
    const list = Array.isArray(r.json?.data) ? r.json.data : r.json?.data?.items || [];
    const exact = list.find((x) => String(x.r2_object_key || '') === key);
    if (exact?.id) return String(exact.id);
    const sameName = list.filter((x) => String(x.r2_object_key || '').endsWith(baseName));
    if (sameName.length === 1 && sameName[0]?.id) return String(sameName[0].id);
  }
  return '';
}

export async function resolveUserFileIdByTask(base, token, taskId, resultUrl, scope = {}) {
  return resolveUserFileIdByUrl(base, token, resultUrl, taskId, scope);
}

export async function syncGeneratedResult(base, token, body) {
  return httpJson(`${base}/api/v1/story-workbench/generated-results/sync`, { method: 'POST', token, body });
}

/** 抽卡：一次批量创建候选并生成（与 WebUI 同一接口）。 */
export async function createAssetCandidatesBatch(base, token, projectId, body) {
  const safeBody = withPluginTaskTitle(body, { fallbackTitle: 'Story asset generation' });
  return httpJson(`${base}/api/v1/story-projects/${projectId}/assets/candidates/generate-batch`, { method: 'POST', token, body: safeBody });
}

export async function submitAssetGenerateBatch(base, token, projectId, body) {
  const safeBody = withPluginTaskTitle(body, { fallbackTitle: 'Story asset generation' });
  return httpJson(`${base}/api/v1/story-projects/${projectId}/assets/generate-batch`, { method: 'POST', token, body: safeBody });
}

export async function submitShotVideoBatch(base, token, episodeId, body) {
  const safeBody = withPluginTaskTitle(body, { fallbackTitle: 'Story shot_video generation' });
  return httpJson(`${base}/api/v1/story-episodes/${episodeId}/shots/generate-video-batch`, { method: 'POST', token, body: safeBody });
}

export async function getAssetVariant(base, token, variantId) {
  // 平台公开 API 没有单变体 GET（404），保留导出只为兼容旧调用；实际读取请用资产变体列表。
  return httpJson(`${base}/api/v1/story-asset-variants/${variantId}`, { token });
}

export async function updateAssetVariant(base, token, variantId, body) {
  return httpJson(`${base}/api/v1/story-asset-variants/${variantId}`, { method: 'POST', token, body });
}

export async function updateStoryAsset(base, token, assetId, body) {
  // 资产更新走 PUT（POST 会 404 API_NOT_FOUND）。
  return httpJson(`${base}/api/v1/story-assets/${assetId}`, { method: 'PUT', token, body });
}

export async function createEpisode(base, token, projectId, episodeNo) {
  const r = await httpJson(`${base}/api/v1/story-projects/${projectId}/episodes`, {
    method: 'POST',
    token,
    body: { episodeNo, title: `第${episodeNo}集` },
  });
  return { status: r.status, id: String(r.json?.data?.id || ''), json: r.json };
}

export async function createScript(base, token, episodeId, text) {
  const r = await httpJson(`${base}/api/v1/story-episodes/${episodeId}/scripts`, { method: 'POST', token, body: { rawText: text } });
  // 平台返回了保存的原文时顺便核对：保存不完整就不再往下提交分析。
  const saved = r.json?.data?.rawText;
  if (typeof saved === 'string' && saved.trim() !== text.trim()) {
    return { status: `平台保存的剧本与原文不一致：原文 ${text.length} 字，平台 ${saved.length} 字`, id: '', json: r.json };
  }
  return { status: r.status, id: String(r.json?.data?.id || ''), json: r.json };
}

export function buildAnalyzeRequest({ text, stylePrompt, mode, episodeNo, analysis, episodeRange }) {
  const episode = Number(episodeNo);
  const range = Array.isArray(episodeRange) && episodeRange.length === 2 ? episodeRange.map(Number) : null;
  const rangeValid = range && range.every((n) => Number.isInteger(n) && n > 0) && range[0] <= range[1];
  if (!rangeValid && (!Number.isInteger(episode) || episode <= 0)) {
    throw new Error('剧本分析必须指定单个集号（episodeNo > 0），不允许分析集范围');
  }
  const body = {
    prompt_resource_slug: 'story-analyzer-analysis',
    title: pluginTaskTitle('剧本分析服务'),
    script_text: text,
    style_prompt: stylePrompt,
    script_processing_mode: mode,
    // 平台 Analyzer 的开放参数集合会透传顶层字段；finalParameters 会被平台脚本过滤。
    ...(rangeValid ? { episode_range: range } : {}),
    // 默认单集 [N,N]；显式 episodeRange 时把连续多集作为一个 Analyzer 任务提交。
    finalParameters: { episode_range: rangeValid ? range : [episode, episode] },
  };
  if (mode === 'director_storyboard') body.is_director_script = true;
  if (analysis && typeof analysis === 'object') {
    if (Number.isFinite(Number(analysis.shotDurationSeconds))) body.shot_duration_seconds = Number(analysis.shotDurationSeconds);
    if (Number.isFinite(Number(analysis.maxShotsPerSegment))) body.max_shots_per_segment = Number(analysis.maxShotsPerSegment);
    if (Number.isFinite(Number(analysis.speechRate))) body.speech_rate = Number(analysis.speechRate);
    // script_mode 是分析工具 schema 的正式字段（0 普通本 / 1 导演本（直通）/ 2 导演本（编译））。
    if (analysis.scriptMode !== undefined && analysis.scriptMode !== null) body.script_mode = Number(analysis.scriptMode);
    // 旧字段保留一份，兼容尚未升级的分析工作流。
    if (analysis.isDirectorScript !== undefined) body.is_director_script = analysis.isDirectorScript !== false;
    if (analysis.modelKey) body.analysis_model_key = String(analysis.modelKey);
    if (analysis.llmGroup) body.llm_group = String(analysis.llmGroup);
    if (analysis.outputLanguage) body.output_language = String(analysis.outputLanguage);
  }
  return body;
}

export async function submitAnalyze(base, token, scriptId, { text, stylePrompt, mode, episodeNo, analysis, episodeRange }) {
  let effectiveAnalysis = analysis;
  if (analysis && typeof analysis === 'object') {
    const saved = String(analysis.llmGroup || '').trim();
    // 未保存模型时不额外请求 schema，继续由平台使用默认值；仅校正已保存但已失效的值。
    if (saved) {
      const tool = await fetchAnalyzerTool(base, token, 'zh-CN').catch(() => null);
      const llmSchema = tool?.userInputSchema?.llm_group && typeof tool.userInputSchema.llm_group === 'object'
        ? tool.userInputSchema.llm_group
        : null;
      const options = Array.isArray(llmSchema?.options) ? llmSchema.options : [];
      if (options.length) {
        const valid = options.some((option) => String(option?.value ?? '').trim() === saved);
        if (!valid) {
          const fallback = String(llmSchema.default || options[0]?.value || '').trim();
          effectiveAnalysis = { ...analysis, llmGroup: fallback };
        }
      }
    }
  }
  const body = withPluginTaskTitle(
    buildAnalyzeRequest({ text, stylePrompt, mode, episodeNo, analysis: effectiveAnalysis, episodeRange }),
    { fallbackTitle: '剧本分析服务' },
  );
  const r = await httpJson(`${base}/api/v1/story-scripts/${scriptId}/analyze`, { method: 'POST', token, body });
  const data = r.json?.data || {};
  const episodes = Array.isArray(data.episodes) ? data.episodes : [];
  const firstTaskId = String(data.task?.id || data.run?.taskId || episodes.find((e) => e.episodeTaskId || e.episode_task_id)?.episodeTaskId || episodes.find((e) => e.episodeTaskId || e.episode_task_id)?.episode_task_id || '');
  return { status: r.status, taskId: firstTaskId, statusText: String(data.progress || data.run?.status || ''), episodes, run: data.run || null, json: r.json };
}

/** 提交分析没拿到任务时的说明：带上平台给的原因（例如单集超长、余额不足）；可能已受理时提醒别急着再提交。 */
export function analyzeFailure(submitted) {
  const reason = String(submitted.json?.message || submitted.json?.error?.message || '').trim();
  const head = [200, 201].includes(submitted.status) ? '提交分析后没有拿到任务编号' : `提交分析失败（${submitted.status}）${reason ? `：${reason.slice(0, 300)}` : ''}`;
  return mayBeAccepted(submitted)
    ? `${head}；平台可能已经受理，或该项目已有分析在跑，请先等几分钟，查看本集是否已有分析结果，再决定要不要重新提交，以免重复扣点`
    : head;
}

export async function fetchAnalysisModels(base, token) {
  const r = await httpJson(`${base}/api/v1/story-analysis-models`, { token });
  const data = r.json?.data;
  return Array.isArray(data) ? data : [];
}

export async function fetchAnalyzerTool(base, token, acceptLanguage = '') {
  const raw = String(acceptLanguage || '').trim();
  // Node/代理可能传入 "*" 或空值；平台会把它们当成默认语言，返回与 WebUI 中文界面不同的模型 schema。
  const language = !raw || raw.startsWith('*') ? 'zh-CN' : raw;
  const headers = { 'Accept-Language': language };
  const r = await httpJson(`${base}/api/v1/tools/story-analyzer-analysis`, { token, headers });
  return r.json?.data || null;
}

export async function findImageTool(base, token, modelName) {
  const t = await httpJson(`${base}/api/v1/tools?limit=300`, { token });
  const items = t.json?.data?.items || [];
  return items.find((x) => String(x.modelName) === modelName) || null;
}

export async function findToolBySlug(base, token, slug) {
  const t = await httpJson(`${base}/api/v1/tools?limit=400`, { token });
  const items = t.json?.data?.items || [];
  return items.find((x) => String(x.slug) === String(slug || '')) || null;
}

export async function submitVariantGenerate(base, token, variantId, body) {
  const safeBody = withPluginTaskTitle(body, { fallbackTitle: 'Story asset_variant generation' });
  const r = await httpJson(`${base}/api/v1/story-asset-variants/${variantId}/generate`, { method: 'POST', token, body: safeBody });
  const data = r.json?.data || {};
  return { status: r.status, taskId: String(data.task?.id || data.variant?.taskId || ''), json: r.json };
}

export async function waitTaskStatuses(base, token, taskIds, { intervalMs = 15000, maxRounds = 60 } = {}) {
  const ids = [...new Set((taskIds || []).map((id) => String(id || '')).filter(Boolean))];
  const results = new Map(ids.map((id) => [id, 'pending']));
  if (!ids.length) return results;
  const streamed = await hubFor(base, token).wait(ids, { timeoutMs: Math.max(1000, intervalMs * maxRounds) }).catch(() => null);
  if (streamed && ids.some((id) => streamed.get(id) && streamed.get(id) !== 'unknown')) return streamed;
  // 连续查不到状态（token 过期、网络抖动、接口变更）时提前结束，别把调用方按在 10 分钟上限上。
  let blindRounds = 0;
  for (let round = 0; round < maxRounds; round += 1) {
    const responses = await Promise.all(ids.map((id) => (
      httpJson(`${base}/api/v1/tasks/${id}`, { token }).catch(() => null)
    )));
    const authFailed = responses.some((r) => r && (r.status === 401 || r.status === 403));
    if (authFailed) {
      const error = new Error('登录态失效（401/403），任务状态无法查询');
      error.code = 'AUTH_EXPIRED';
      throw error;
    }
    let done = true;
    let sawStatus = false;
    for (let index = 0; index < ids.length; index += 1) {
      const id = ids[index];
      const s = String(responses[index]?.json?.data?.status || '');
      if (s) { results.set(id, s); sawStatus = true; }
      if (s !== 'completed' && s !== 'failed') done = false;
    }
    if (done) break;
    blindRounds = sawStatus ? 0 : blindRounds + 1;
    if (blindRounds >= 3) {
      const error = new Error('连续 3 次查不到任务状态，已停止等待');
      error.code = 'STATUS_UNKNOWN';
      throw error;
    }
    if (round < maxRounds - 1) await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return results;
}

export async function lookupRunStatus(base, token, state, options = {}) {  const out = { stage: 'UNKNOWN', analysisStatus: '', progress: 0, episodeStatus: '', assetsCount: 0, assetsWithImage: 0, assetsGeneratable: 0, shotsCount: 0, videoCount: 0 };
  // 分析任务状态与集列表互不依赖，并行请求；资产与分镜也并行，减少状态查询的串行往返。
  const [t, eps] = await Promise.all([
    state.taskId ? httpJson(`${base}/api/v1/tasks/${state.taskId}`, { token }) : Promise.resolve(null),
    state.projectId ? httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/episodes?page=1&limit=200`, { token }) : Promise.resolve(null),
  ]);
  if (state.taskId && t) {
    const d = t.json?.data || {};
    out.analysisStatus = String(d.status || '');
    out.progress = typeof d.progress === 'number' ? d.progress : 0;
    if (out.analysisStatus === 'completed') out.stage = 'ANALYSIS_DONE';
    else if (out.analysisStatus === 'failed') out.stage = 'ANALYSIS_FAILED';
    else if (out.analysisStatus === 'processing' || out.analysisStatus === 'running') out.stage = 'ANALYSIS_RUNNING';
    else out.stage = 'ANALYSIS_QUEUED';
  }
  if (state.projectId) {
    const items = eps?.json?.data?.items || [];
    const ep = items.find((x) => Number(x.episodeNo) === Number(state.episodeNo)) || items.find((x) => x.analysisRunId) || items[0] || null;
    if (ep) {
      out.episodeStatus = String(ep.scriptAnalysisStatus || '');
      if (out.stage === 'ANALYSIS_QUEUED' && out.episodeStatus === 'completed') out.stage = 'ANALYSIS_DONE';
      const [assets, shots] = await Promise.all([
        httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token }),
        httpJsonPaged(`${base}/api/v1/story-episodes/${ep.id}/shots`, { token }),
      ]);
      const assetItems = assets.json?.data?.items || [];
      out.assetsCount = assetItems.length;
      let withImg = 0;
      let withVariants = 0;
      if (options.skipVariantScan) {
        withImg = assetItems.filter((asset) => Boolean(asset.referenceImageUrl || asset.referenceUserFileId)).length;
        withVariants = assetItems.length;
      } else {
        // 与旧实现相同的一次最多 60 个并行，只是不再分批串行等待。
        const variantLists = await mapConcurrent(assetItems, 60, async (asset) => {
          const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${asset.id}/variants`, { token });
          return vs.json?.data?.items || [];
        });
        for (const list of variantLists) {
          if (list.length) withVariants += 1;
          if (list.some((x) => x.imageUrl)) withImg += 1;
        }
      }
      out.assetsWithImage = withImg;
      out.assetsGeneratable = withVariants;
      const shotItems = shots.json?.data?.items || [];
      out.shotsCount = shotItems.length;
      out.videoCount = shotItems.filter((s) => {
        const v = s.outputs?.latestVideo;
        return v?.status === 'completed' && Boolean(v?.url || v?.userFileId);
      }).length;
    }
  }
  if (state.renderPath) out.stage = state.renderPartial ? 'RENDER_PARTIAL' : 'RENDERED';
  return out;
}
const episodeIdCache = new Map();

/**
 * 解析本 run 对应的 story episode id。
 * WebUI 接入的旧 run 里 state.episodeId 可能是画布 id（已失效）→ 探一次 shots，
 * 404 就按 projectId + episodeNo 回查故事台的真实集，并在进程内缓存。
 */
export async function resolveEpisodeId(base, token, state) {
  const key = `${state?.projectId || ''}:${state?.episodeNo || ''}`;
  if (episodeIdCache.has(key)) return episodeIdCache.get(key);
  const stored = String(state?.episodeId || '');
  if (stored) {
    const probe = await httpJsonPaged(`${base}/api/v1/story-episodes/${stored}/shots`, { token }).catch(() => null);
    if (probe && probe.status === 200) {
      episodeIdCache.set(key, stored);
      return stored;
    }
  }
  const eps = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/episodes?page=1&limit=200`, { token }).catch(() => null);
  const items = eps?.json?.data?.items || [];
  const hit = items.find((x) => Number(x.episodeNo) === Number(state?.episodeNo)) || (items.length === 1 ? items[0] : null);
  const id = String(hit?.id || stored || '');
  if (id) episodeIdCache.set(key, id);
  return id;
}



export async function getStoryAsset(base, token, assetId) {
  return httpJson(`${base}/api/v1/story-assets/${assetId}`, { token });
}

/** 新建资产变体（用于把旧图存成候选快照，与 WebUI 同一条接口）。 */
export async function createStoryVariant(base, token, assetId, body) {
  return httpJson(`${base}/api/v1/story-assets/${assetId}/variants`, { method: 'POST', token, body });
}
