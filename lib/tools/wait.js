import { defineTool } from '@deepseek-ai/dsh-tools';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState, writeRunState } from '../core/state.js';
import { recordAnalysisCost } from '../core/spend.js';
import { submitAnalyze, resolveEpisodeId } from '../story/client.js';
import { compactNulls } from '../core/util.js';
import { isAutonomyEnabled } from '../core/autonomy.js';
import { auditDialogueFit } from '../story/dialogue-fit.js';
import { findVideoTool } from '../story/video-model.js';
import { resolveScriptProcessingMode } from '../story/script-mode.js';
import { analysisSettingsFromMetadata } from '../story/analysis.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default function createTool(config) {
  return defineTool({
    name: 'myreels_wait',
    description: '轮询分析任务直到完成/失败或超时（免费）：适合 60 分钟级分析，多次调用即可，不必手动循环。',
    parameters: {
      runId: { type: 'string', description: 'run_start / episode_add 返回的 runId' },
      timeoutSec: { type: 'number', description: '本次最多等待秒数（默认 60，上限 600）' },
      intervalSec: { type: 'number', description: '轮询间隔秒（默认 15）' },
      autoRetry: { type: 'boolean', description: '分析因 R2/SSL 等传输错误失败时自动重提（默认 true，最多 2 次）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          status: { type: 'string' },
          done: { type: 'boolean' },
          waitedSec: { type: 'number' },
          taskId: { type: 'string' },
          retries: { type: 'number' },
          earlyWarnings: { type: 'array', items: { type: 'string' } },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const lines = [`wait ${value.runId}: ${value.status}${value.done ? '（完成）' : `（等待 ${value.waitedSec}s）`}`];
        for (const w of value.earlyWarnings || []) lines.push(`  ⚠ ${w}`);
        if (value.done) lines.push('  · 资产提示词：myreels_asset_audit(runId) 看整集（可 assetName 过滤），myreels_asset_detail 看/改单个变体（默认不含历史候选快照）');
        for (const b of value.blockers || []) lines.push(`  · ${b}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const runId = String(args?.runId || '');
      const timeoutSec = Math.min(600, Math.max(5, Number(args?.timeoutSec || 60)));
      const intervalSec = Math.max(3, Number(args?.intervalSec || 15));
      const blockers = [];
      const state = readRunState(runId);
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
      let taskId = String(state?.taskId || '');
      if (!taskId && !state?.episodeId) blockers.push('该 run 没有分析 taskId');
      const token = await loginToken(base, credentialsOf(cfg));
      let projectMeta = null;
      const projectMetadata = async () => {
        if (projectMeta) return projectMeta;
        if (!state?.projectId) return {};
        const res = await httpJson(`${base}/api/v1/story-projects/${state.projectId}`, { token }).catch(() => null);
        const meta = res?.json?.data?.metadata;
        projectMeta = meta && typeof meta === 'object' ? meta : {};
        return projectMeta;
      };
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
      if (token && !taskId && state?.episodeId) {
        const epsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/episodes?page=1&limit=200`, { token });
        const ep = (epsRes.json?.data?.items || []).find((x) => String(x.id) === String(state.episodeId)) || null;
        const epStatus = String(ep?.scriptAnalysisStatus || ep?.status || 'unknown');
        const finished = ['completed', 'completed_with_errors', 'failed'].includes(epStatus);
        return compactNulls({
          ok: true,
          runId,
          status: epStatus,
          done: finished,
          waitedSec: 0,
          retries: 0,
          earlyWarnings: ['该 run 接自 WebUI 既有项目，没有本地分析任务，按集状态判定，不会重提分析'],
          blockers,
        });
      }
      const autoRetry = args?.autoRetry !== false && isAutonomyEnabled('transient_retry');
      let retries = 0;

      let status = String(state?.stage || 'UNKNOWN');
      let done = false;
      const started = Date.now();
      const deadline = started + timeoutSec * 1000;
      while (!blockers.length && Date.now() < deadline) {
        const r = await httpJson(`${base}/api/v1/tasks/${taskId}`, { token });
        const data = r.json?.data || {};
        status = String(data.status || data.task?.status || 'unknown');
        if (['completed', 'failed', 'cancelled', 'completed_with_errors'].includes(status)) {
          recordAnalysisCost(state, taskId, { status, actualCost: data.actualCost });
          const err = String(data.errorMessage || data.error || '');
          const retryable = autoRetry && retries < 2 && /SSL|R2|cloudflarestorage|Unexpected|timeout|ECONN/i.test(err);
          if (status === 'failed' && retryable && state?.scriptText) {
            const meta = await projectMetadata();
            const an = await submitAnalyze(base, token, String(state.scriptId || ''), {
              text: String(state.scriptText || ''),
              stylePrompt: String(
                meta.defaultStyleIgnored === true
                  ? ''
                  : (meta.defaultStyleWikiPrompt?.promptTemplate || state.settings?.styleText || ''),
              ),
              mode: resolveScriptProcessingMode(meta),
              episodeNo: Number(state.episodeNo) || 1,
              analysis: analysisSettingsFromMetadata(meta),
            });
            if (an.taskId) {
              taskId = an.taskId;
              retries += 1;
              writeRunState(runId, { ...readRunState(runId), taskId, stage: 'ANALYSIS_SUBMITTED', analysisAutoRetryAt: new Date().toISOString() });
              if (Date.now() + intervalSec * 1000 > deadline) break;
              await sleep(intervalSec * 1000);
              continue;
            }
          }
          done = true;
          break;
        }
        if (Date.now() + intervalSec * 1000 > deadline) break;
        await sleep(intervalSec * 1000);
      }
      if (done) {
        const latest = readRunState(runId);
        const terminalStage = status === 'completed' || status === 'completed_with_errors'
          ? 'ANALYSIS_DONE'
          : 'ANALYSIS_FAILED';
        if (latest && latest.stage !== terminalStage) {
          writeRunState(runId, {
            ...latest,
            stage: terminalStage,
            analysisStatus: status,
            analysisFinishedAt: new Date().toISOString(),
          });
        }
      }
      const earlyWarnings = [];
      if (done && status === 'completed' && state?.episodeId && isAutonomyEnabled('preflight_gate')) {
        try {
          const [shotsRes, toolsRes] = await Promise.all([
            httpJsonPaged(`${base}/api/v1/story-episodes/${await resolveEpisodeId(base, token, state)}/shots`, { token }),
            httpJson(`${base}/api/v1/tools?limit=400`, { token }),
          ]);
          const shots = shotsRes.json?.data?.items || [];
          const toolItems = toolsRes.json?.data?.items || [];
          const meta = await projectMetadata();
          const requested = String(state.settings?.videoModelSlug || cfg.videoModelSlug || '');
          const videoTool = findVideoTool(toolItems, meta, requested)
            || toolItems.find((x) => String(x.slug) === requested)
            || toolItems.find((x) => String(x.modelName) === requested)
            || null;
          const durations = (videoTool?.userInputSchema?.duration?.options || [])
            .map((x) => Number(x?.value ?? x))
            .filter((n) => n > 0);
          const maxDuration = durations.length ? Math.max(...durations) : 0;
          for (const shot of shots) {
            const target = Number(shot.durationSeconds) || 0;
            if (maxDuration && target > maxDuration) {
              earlyWarnings.push(`分镜 ${shot.shotNo}: 计划 ${target}s > 模型单段上限 ${maxDuration}s；请先选支持该时长的模型，或明确要求拆镜`);
            }
            if (isAutonomyEnabled('shot_duration_fit')) {
              const fit = auditDialogueFit(shot, { rates: cfg.speechRates });
              if (!fit.fits) {
                earlyWarnings.push(`分镜 ${shot.shotNo}: 台词约 ${fit.units} 字 ≈ ${fit.seconds}s > ${fit.duration}s（超出 ${fit.overflowSec}s）；改台词前需先征得用户同意，是否/如何调整由你决定`);
              }
            }
          }
        } catch {
          /* 预检失败不阻断分析结果 */
        }
      }
      return compactNulls({
        ok: blockers.length === 0,
        runId,
        status,
        done,
        waitedSec: Math.round((Date.now() - started) / 1000),
        taskId,
        retries,
        earlyWarnings,
        blockers,
      });
    },
  });
}
