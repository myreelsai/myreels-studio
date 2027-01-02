import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { DEFAULT_API, configOf, ANALYSIS_EPISODES_PER_BATCH_DEFAULT, clampAnalysisEpisodesPerBatch } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { resolveOwner, ownerFields, localProjectVisible } from '../core/owner.js';
import { writeRunState, projectSpentPoints, stateDir } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { createEpisode, createScript, submitAnalyze, analyzeFailure } from '../story/client.js';
import { checkScriptLength, normalizeScript, scriptRecord } from '../story/script-limits.js';
import { classifyScript, validateNormalScript } from '../story/script-format.js';
import { analysisSettingsFromMetadata, needsAnalysisConfirmation, projectSettingsReady } from '../story/analysis.js';
import { resolveScriptProcessingMode, resolveScriptAnalysisMode, recommendedScriptAnalysisMode, scriptProcessingModeFor } from '../story/script-mode.js';

function inferEpisodeNo(entry, text) {
  const explicit = Number(entry?.episodeNo);
  if (explicit > 0) return explicit;
  const name = String(entry?.scriptPath || entry?.path || '');
  const fromName = name.match(/(?:^|[\\/])EP?\s*(\d+)(?:\D|$)/i) || name.match(/第\s*(\d+)\s*集/);
  if (fromName) return Number(fromName[1]);
  const fromText = String(text || '').match(/^\s*第\s*(\d+)\s*集/m);
  return fromText ? Number(fromText[1]) : 0;
}

function readEntryText(entry) {
  if (entry?.script) return normalizeScript(entry.script);
  const p = String(entry?.scriptPath || entry?.path || '');
  if (!p) return '';
  return normalizeScript(readFileSync(p, 'utf8'));
}

/** 平台回复已有分析在跑：可能是别的分析，也可能这次已受理但响应丢了。提醒先看结果，别马上续提。 */
function noteConflicts(submitted, blockers) {
  const waiting = submitted.filter((run) => run.analyzeStatus === 'conflict-pending').map((run) => run.episodeNo);
  if (waiting.length) blockers.push(`第 ${waiting.join('、')} 集没有提交成功：平台回复该项目已有分析在跑（也可能这次已经受理）。请等那个分析结束，先查看是否已有分析结果，仍然没有再重新提交，以免重复扣点`);
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function submitAnalyzeRetry(base, token, scriptId, opts) {
  let last = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    last = await submitAnalyze(base, token, scriptId, opts);
    if (last?.status !== 409) return last;
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, [250, 500, 1000][attempt]));
  }
  return last;
}

export default function createTool(config) {
  return defineTool({
    name: 'myreels_episode_batch',
    description: '批量创建多集/剧本并提交分析：提交前 Agent 必须先给用户综合方案并获明确确认（每任务集数由 Agent 按剧本情况决策，5 集仅建议默认值）；多集原文一次请求提交，由平台服务端分集处理；提交前统一确认，之后按任务/集独立等待与失败重试。',
    parameters: {
      projectId: { type: 'string', description: '已有故事项目 id' },
      episodes: {
        type: 'array',
        description: '要提交的集列表；每项 {episodeNo, scriptPath} 或 {episodeNo, script}',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            episodeNo: { type: 'number' },
            script: { type: 'string' },
            scriptPath: { type: 'string' },
          },
        },
      },
      scriptPaths: { type: 'array', items: { type: 'string' }, description: '可选的脚本路径数组；集号从文件名/首行推断' },
      batches: {
        type: 'array',
        description: 'Agent 决策后的多集分析方案（推荐）：每项 {fromEpisode,toEpisode,scriptPath|script}，script/scriptPath 为包含该集范围的原始多集文本，不合并改写剧情；各批并行提交、独立失败重试',
        items: { type: 'object', additionalProperties: false, properties: { fromEpisode: { type: 'number' }, toEpisode: { type: 'number' }, episodeNos: { type: 'array', items: { type: 'number' } }, script: { type: 'string' }, scriptPath: { type: 'string' } } },
      },
      episodesPerBatch: { type: 'number', description: '兼容参数：建议一次提交包含的集数（默认 5）；因平台同项目单 StoryAnalysisRun，一次调用内的多集原文会统一提交，由平台服务端分集' },
      parallelism: { type: 'number', description: '已废弃：平台同一项目只允许一个 StoryAnalysisRun，此参数仅为旧调用兼容并忽略' },
      analysisReview: { type: 'string', description: 'manual / auto（默认继承项目）' },
      confirmAnalysis: { type: 'boolean', description: '用户已确认分析参数时传 true' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          projectId: { type: 'string' },
          parallelism: { type: 'number' },
          submitted: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                runId: { type: 'string' },
                episodeNo: { type: 'number' },
                taskId: { type: 'string' },
                analyzeStatus: { type: 'string' },
                analysisPending: { type: 'boolean' },
              },
            },
          },
          failed: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                episodeNo: { type: 'number' },
                error: { type: 'string' },
              },
            },
          },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const lines = [`episode_batch ${value.projectId}: 已提交 ${value.submitted.length} 集（并发 ${value.parallelism}）`];
        for (const x of value.submitted) lines.push(`- EP${x.episodeNo}: run ${x.runId.slice(0, 8)} / task ${x.taskId || '-'} / ${x.analyzeStatus || '-'}${x.analysisPending ? ' / 待确认' : ''}`);
        for (const x of value.failed || []) lines.push(`- EP${x.episodeNo || '?'}: 失败 ${x.error}`);
        for (const b of value.blockers || []) lines.push(`  · ${b}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const projectId = String(args?.projectId || '');
      const blockers = [];
      const token = await loginToken(base, credentialsOf(cfg));
      const owner = await resolveOwner(base, token);
      if (!projectId) blockers.push('缺少 projectId');
      if (!token) blockers.push('缺少有效的登录态');
      if (blockers.length) return { ok: false, projectId, parallelism: 1, submitted: [], failed: [], blockers };

      const projectRes = await httpJson(`${base}/api/v1/story-projects/${projectId}`, { token });
      if (projectRes.status !== 200) blockers.push(`项目不可读（${projectRes.status}）`);
      const project = projectRes.json?.data || null;
      const meta = project?.metadata && typeof project.metadata === 'object' ? project.metadata : {};
      if (!localProjectVisible(projectId, meta)) {
        return { ok: false, projectId, parallelism: 1, submitted: [], failed: [], blockers: ['当前操作者无权访问该项目'] };
      }
      if (!projectSettingsReady(meta)) {
        return { ok: false, projectId, parallelism: 1, submitted: [], failed: [], blockers: ['请先到任务列表打开项目设置并保存，完成项目设置后再批量创建/分析'] };
      }
      // 分析提交由平台 StoryAnalysisRun 项目级互斥控制，插件不再暴露/使用分析并行数。
      const parallelism = 1;
      const projectBudget = Number(meta.runBudgetPoints || 0);
      const spent = projectSpentPoints(projectId);
      if (projectBudget > 0 && spent >= projectBudget) blockers.push(`项目预算已满（${spent}/${projectBudget}）`);

      const raw = Array.isArray(args?.episodes)
        ? args.episodes
        : Array.isArray(args?.scriptPaths)
          ? args.scriptPaths.map((scriptPath) => ({ scriptPath }))
          : [];
      const hasExplicitBatches = Array.isArray(args?.batches) && args.batches.length > 0;
      if (!raw.length && !hasExplicitBatches) blockers.push('没有提供要分析的集');
      if (blockers.length) return { ok: false, projectId, parallelism, submitted: [], failed: [], blockers };

      const existingRes = await httpJsonPaged(`${base}/api/v1/story-projects/${projectId}/episodes?page=1&limit=200`, { token });
      const existing = existingRes.json?.data?.items || [];
      const byNo = new Map(existing.map((x) => [Number(x.episodeNo), x]));
      let groupId = Number(args?.groupId || meta.canvasProjectGroupId || meta.projectGroupId || 0);
      let canvasProjectId = Number(meta.canvasProjectId || 0);
      try {
        for (const name of readdirSync(stateDir())) {
          if (!name.endsWith('.json') || name.includes('.tmp-')) continue;
          const s = JSON.parse(readFileSync(join(stateDir(), name), 'utf8'));
          if (String(s?.projectId || '') !== projectId) continue;
          if (!groupId && s.groupId) groupId = Number(s.groupId);
          if (!canvasProjectId && s.canvasProjectId) canvasProjectId = Number(s.canvasProjectId);
        }
      } catch {
        /* 继承失败不阻断 */
      }

      // 项目未显式设置模式时：按本集剧本鉴定结果默认（导演本 → 编译）
      const metaMode = resolveScriptAnalysisMode(meta);
      const defaultModeFor = (scriptText) => {
        if (metaMode.source !== 'default') return metaMode.value;
        try { return recommendedScriptAnalysisMode(classifyScript(String(scriptText || '')).format); } catch { return 0; }
      };

      const settingsFor = (episodeNo, scriptText = '') => {
        const mode = defaultModeFor(scriptText);
        return {
          aspect: String(meta.defaultVideoRatio || '9:16'),
          styleText: String(meta.defaultStyleWikiPrompt?.promptTemplate || ''),
          stylePageId: String((meta.defaultStyleWikiPromptIds || [])[0] || ''),
          budgetPoints: projectBudget,
          assetReview: String(meta.assetReview || 'manual'),
          scriptProcessingMode: metaMode.source === 'default' ? scriptProcessingModeFor(mode) : resolveScriptProcessingMode(meta),
          scriptAnalyzerScriptMode: mode,
          imageModelSlug: String(meta.imageModelSlug || cfg.imageModelSlug),
          videoModelSlug: String(meta.defaultMultiVideoModel || meta.defaultVideoModel || meta.videoModelSlug || cfg.videoModelSlug),
          batchEpisodeNo: episodeNo,
          analysisReview: String(args?.analysisReview || meta.analysisReview || 'manual'),
          analysisSettings: analysisSettingsFromMetadata(meta),
        };
      };
      const explicitBatches = Array.isArray(args?.batches) ? args.batches : [];
      const perBatch = clampAnalysisEpisodesPerBatch(args?.episodesPerBatch || meta.analysisEpisodesPerBatch || ANALYSIS_EPISODES_PER_BATCH_DEFAULT);
      let grouped = [];
      if (explicitBatches.length) {
        grouped = explicitBatches.map((b) => {
          const fromEpisode = Number(b?.fromEpisode || b?.from || (Array.isArray(b?.episodeNos) ? Math.min(...b.episodeNos.map(Number)) : 0));
          const toEpisode = Number(b?.toEpisode || b?.to || (Array.isArray(b?.episodeNos) ? Math.max(...b.episodeNos.map(Number)) : fromEpisode));
          return { fromEpisode, toEpisode, text: readEntryText(b) };
        });
      } else if (perBatch > 1) {
        const prepared = raw.map((entry) => ({ entry, text: readEntryText(entry) })).map((x) => ({ ...x, episodeNo: inferEpisodeNo(x.entry, x.text) })).sort((a, b) => a.episodeNo - b.episodeNo);
        // 只在连续集之间分组；遇到缺集/重复集号立即断开，避免把 [6,8] 误当连续范围吞掉第7集。
        let chunk = [];
        const flush = () => {
          if (!chunk.length) return;
          grouped.push({ fromEpisode: chunk[0].episodeNo, toEpisode: chunk[chunk.length - 1].episodeNo, text: chunk.map((x) => x.text.trim()).join('\n\n') });
          chunk = [];
        };
        for (const item of prepared) {
          if (chunk.length && (item.episodeNo !== chunk[chunk.length - 1].episodeNo + 1 || chunk.length >= perBatch)) flush();
          chunk.push(item);
        }
        flush();
      }
      // 平台同一项目同时只允许一个 StoryAnalysisRun；不能把多集拆成多个独立 analyze 请求并发提交。
      // 多集一次调用统一合并原始文本（保留每集标题），由平台在一个 Run 内分集并按服务端 batchSize 并行分析。
      if (raw.length > 1 || explicitBatches.length > 1) {
        const sourceTexts = raw.length > 1
          ? raw.map((entry) => readEntryText(entry))
          : explicitBatches.map((entry) => readEntryText(entry));
        const episodeNos = raw.length > 1
          ? raw.map((entry) => inferEpisodeNo(entry, readEntryText(entry))).filter((n) => n > 0)
          : explicitBatches.flatMap((entry) => {
            const from = Number(entry?.fromEpisode || entry?.from || 0);
            const to = Number(entry?.toEpisode || entry?.to || from) || from;
            return [from, to].filter((n) => n > 0);
          });
        const fromEpisode = episodeNos.length ? Math.min(...episodeNos) : 1;
        const toEpisode = episodeNos.length ? Math.max(...episodeNos) : fromEpisode;
        grouped = [{ fromEpisode, toEpisode, text: sourceTexts.map((t) => String(t || '').trim()).join('\n\n') }];
      }
      if (grouped.length) {
        const analysisReview = String(args?.analysisReview || meta.analysisReview || 'manual');
        const pending = needsAnalysisConfirmation({ ...meta, analysisReview }, args);
        // 多集分析必须经用户确认方案后才可提交；即使项目 analysisReview=auto 也不能绕过。
        if (pending || args?.confirmAnalysis !== true) return { ok: false, projectId, parallelism, submitted: [], failed: [], blockers: ['分组分析尚未确认：请先向用户提出综合方案并取得确认后传 confirmAnalysis=true'] };
      // 提交 HTTP 请求串行化，避免同项目多个 analyze POST 同时到达触发 409；
      // 平台接受后各任务仍在后台并行运行，结果等待/并发由工作流负责。
      const groupResults = await mapLimit(grouped, 1, async (group) => {
        const outSubmitted = [];
        let createdEpisodeId = '';
        let createdScriptId = '';
        try {
            if (!(group.fromEpisode > 0) || group.toEpisode < group.fromEpisode) throw new Error('集范围无效（需要 fromEpisode <= toEpisode 且 > 0）');
            if (!group.text.trim()) throw new Error('缺少多集剧本文本');
            const lengthIssue = await checkScriptLength(base, token, group.text, group.toEpisode - group.fromEpisode + 1);
            if (lengthIssue) throw new Error(lengthIssue);
            const format = classifyScript(group.text).format;
            if (format === 'normal') {
              const validation = validateNormalScript(group.text);
              if (!validation.ok) throw new Error(`普通本校验失败：${(validation.issues || []).filter((x) => x.level === 'error').map((x) => x.message).join('；')}`);
            }
            let episode = byNo.get(group.fromEpisode);
            if (!episode?.id) {
              const ep = await createEpisode(base, token, projectId, group.fromEpisode);
              if (!ep.id) throw new Error(`建集失败（${ep.status}）`);
              episode = { id: ep.id, episodeNo: group.fromEpisode };
              byNo.set(group.fromEpisode, episode);
            }
          const sc = await createScript(base, token, episode.id, group.text);
          if (!sc.id) throw new Error(`建剧本失败（${sc.status}）`);
          createdEpisodeId = String(episode.id || '');
          createdScriptId = String(sc.id || '');
            const st = settingsFor(group.fromEpisode, group.text);
            const an = await submitAnalyzeRetry(base, token, sc.id, {
              text: group.text, stylePrompt: st.styleText, mode: st.scriptProcessingMode,
              episodeNo: group.fromEpisode,
              episodeRange: group.fromEpisode !== group.toEpisode ? [group.fromEpisode, group.toEpisode] : undefined,
              analysis: analysisSettingsFromMetadata(meta),
            });
            if (an.status === 409) {
              const runId = randomUUID();
              writeRunState(runId, { runId, projectId, projectTitle: String(project?.title || ''), groupId, canvasProjectId, episodeId: episode.id, scriptId: sc.id, episodeNo: group.fromEpisode, episodeRange: [group.fromEpisode, group.toEpisode], ...scriptRecord(group.text), taskId: '', stage: 'ANALYSIS_CONFLICT', settings: st, ...ownerFields(owner), createdAt: new Date().toISOString() });
              outSubmitted.push({ runId, episodeNo: group.fromEpisode, taskId: '', analyzeStatus: 'conflict-pending', analysisPending: false });
              return outSubmitted;
            }
            if (an.status !== 200 && an.status !== 201) throw new Error(analyzeFailure(an));
            const returned = Array.isArray(an.episodes) ? an.episodes : [];
            const existingAll = an.episodes?.length ? existing : (await httpJsonPaged(`${base}/api/v1/story-projects/${projectId}/episodes?page=1&limit=200`, { token })).json?.data?.items || existing;
            const byNoFresh = new Map(existingAll.map((x) => [Number(x.episodeNo ?? x.episode_no), x]));
            for (let epNo = group.fromEpisode; epNo <= group.toEpisode; epNo += 1) {
              const rv = returned.find((x) => Number(x.episodeNo ?? x.episode_no) === epNo) || {};
              const known = byNoFresh.get(epNo) || {};
              const episodeId = String(rv.episodeId || rv.episode_id || rv.id || known.id || (epNo === group.fromEpisode ? episode.id : ''));
              if (!episodeId) continue;
              const taskId = String(rv.episodeTaskId || rv.episode_task_id || an.taskId || '');
              const runId = randomUUID();
              const stEp = settingsFor(epNo, group.text);
              writeRunState(runId, { runId, projectId, projectTitle: String(project?.title || ''), groupId, canvasProjectId, episodeId, scriptId: String(rv.scriptId || rv.script_id || sc.id), episodeNo: epNo, episodeRange: [group.fromEpisode, group.toEpisode], ...scriptRecord(group.text), taskId, stage: 'ANALYSIS_SUBMITTED', settings: stEp, ...ownerFields(owner), createdAt: new Date().toISOString() });
              outSubmitted.push({ runId, episodeNo: epNo, taskId, analyzeStatus: an.statusText || String(an.status), analysisPending: false });
            }
            return outSubmitted;
        } catch (error) {
          if (createdScriptId) {
            const runId = randomUUID();
            writeRunState(runId, { runId, projectId, projectTitle: String(project?.title || ''), groupId, canvasProjectId, episodeId: createdEpisodeId, scriptId: createdScriptId, episodeNo: group.fromEpisode, episodeRange: [group.fromEpisode, group.toEpisode], ...scriptRecord(group.text), taskId: '', stage: 'ANALYSIS_FAILED', settings: settingsFor(group.fromEpisode, group.text), analysisError: String(error?.message || error), ...ownerFields(owner), createdAt: new Date().toISOString() });
          }
          return { error: String(error?.message || error), episodeNo: group.fromEpisode };
          }
        });
        const submitted = groupResults.flatMap((r) => Array.isArray(r) ? r : []);
        const failed = groupResults.filter((r) => r && !Array.isArray(r) && r.error);
        noteConflicts(submitted, blockers);
        return compactNulls({ ok: failed.length === 0, projectId, parallelism, submitted, failed, blockers });
      }
      // 同理：逐集分析提交串行化，平台任务本身仍并行运行。
      const results = await mapLimit(raw, 1, async (entry) => {
        try {
          const text = readEntryText(entry);
          if (!text.trim()) throw new Error('缺少剧本');
          const lengthIssue = await checkScriptLength(base, token, text);
          if (lengthIssue) throw new Error(lengthIssue);
          const episodeNo = inferEpisodeNo(entry, text);
          if (!episodeNo) throw new Error('无法推断集号');
          const format = classifyScript(text).format;
          if (format === 'normal') {
            const validation = validateNormalScript(text);
            if (!validation.ok) throw new Error(`普通本校验失败：${(validation.issues || []).filter((x) => x.level === 'error').map((x) => x.message).join('；')}`);
          }
          let episode = byNo.get(episodeNo);
          if (!episode?.id) {
            const ep = await createEpisode(base, token, projectId, episodeNo);
            if (!ep.id) throw new Error(`建集失败（${ep.status}）`);
            episode = { id: ep.id, episodeNo };
            byNo.set(episodeNo, episode);
          }
          const sc = await createScript(base, token, episode.id, text);
          if (!sc.id) throw new Error(`建剧本失败（${sc.status}）`);
          const analysisReview = String(args?.analysisReview || meta.analysisReview || 'manual');
          const pending = needsAnalysisConfirmation({ ...meta, analysisReview }, args);
          let an = { taskId: '', statusText: 'pending-confirmation', status: 200 };
          let conflict = false;
          if (!pending) {
          an = await submitAnalyzeRetry(base, token, sc.id, {
              text,
          stylePrompt: settingsFor(episodeNo, text).styleText,
          mode: settingsFor(episodeNo, text).scriptProcessingMode,
              episodeNo,
              analysis: analysisSettingsFromMetadata(meta),
            });
            if (an.status === 409) {
              // 平台同一项目同时只允许一个分析任务：保留本集已创建的剧本与 run state，
              // 返回 conflict-pending，待前序分析完成后可用 analysis_retry 续提，避免丢集/重复建剧本。
              conflict = true;
              an = { taskId: '', statusText: 'conflict-pending', status: 409 };
            } else if (an.status !== 200 && an.status !== 201) {
              throw new Error(analyzeFailure(an));
            }
          }
          const runId = randomUUID();
          writeRunState(runId, {
            runId,
            projectId,
            projectTitle: String(project?.title || ''),
            groupId,
            canvasProjectId,
            episodeId: episode.id,
            scriptId: sc.id,
            episodeNo,
            ...scriptRecord(text),
            taskId: an.taskId,
            stage: pending ? 'ANALYSIS_PENDING' : conflict ? 'ANALYSIS_CONFLICT' : 'ANALYSIS_SUBMITTED',
          settings: settingsFor(episodeNo, text),
            ...ownerFields(owner),
          createdAt: new Date().toISOString(),
          });
          return { runId, episodeNo, taskId: an.taskId, analyzeStatus: an.statusText || String(an.status), analysisPending: pending };
        } catch (error) {
          return { episodeNo: Number(entry?.episodeNo) || 0, error: String(error?.message || error) };
        }
      });

      const submitted = results.filter((x) => x.runId);
      const failed = results.filter((x) => x.error);
      noteConflicts(submitted, blockers);
      return compactNulls({ ok: failed.length === 0, projectId, parallelism, submitted, failed, blockers });
    },
  });
}
