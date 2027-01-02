import { defineTool } from '@deepseek-ai/dsh-tools';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { analysisSiblings, readRunState, replaceAnalysisTask, stopAutoRetryIfUnclear } from '../core/state.js';
import { reconcileAnalysisCost } from '../core/spend.js';
import { compactNulls } from '../core/util.js';
import { httpJson } from '../core/http.js';
import { submitAnalyze, analyzeFailure } from '../story/client.js';
import { loadSubmittableScript } from '../story/script-limits.js';
import { analysisSettingsFromMetadata } from '../story/analysis.js';
import { resolveScriptProcessingMode } from '../story/script-mode.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_analysis_retry',
    description: '重新提交某一集的分析（用于 failed / completed_with_errors / 长时间无进展），复用原剧本，使用项目最新分析设置，返回新 taskId。',
    parameters: {
      runId: { type: 'string', description: 'run_start / episode_add 返回的 runId' },
      confirm: { type: 'boolean', description: '必须由用户明确确认重提分析后传入 true' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          taskId: { type: 'string' },
          analyzeStatus: { type: 'string' },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const lines = [`analysis_retry ${value.runId}: ${value.ok ? '已重新提交' : '失败'}`];
        if (value.taskId) lines.push(`- taskId: ${value.taskId}（${value.analyzeStatus}）`);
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
      if (args?.confirm !== true) blockers.push('需要用户明确确认后传入 confirm=true，才能重新提交分析');
      const scriptId = String(state?.scriptId || '');
      const text = String(state?.scriptText || '');
      if (!scriptId) blockers.push('state 里没有 scriptId');
      if (!text.trim()) blockers.push('state 里没有 scriptText，无法重提');

      const token = await loginToken(base, credentialsOf(cfg));
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');

      let projectMeta = null;
      if (token && state?.projectId) {
        const projectRes = await httpJson(`${base}/api/v1/story-projects/${state.projectId}`, { token }).catch(() => null);
        projectMeta = projectRes?.json?.data?.metadata && typeof projectRes.json.data.metadata === 'object'
          ? projectRes.json.data.metadata
          : null;
        if (state.requiresSettingsConfirmation || state.stage === 'SETTINGS_PENDING') {
          if (!projectMeta || !String(projectMeta.harnessSettingsCompletedAt || '')) {
            blockers.push('请先在任务列表完成项目设置并保存，再提交分析');
          }
        }
      }

      let taskId = '';
      let analyzeStatus = '';
      let an = null;
      // 提交前核对剧本字数和内容摘要；存稿不完整时从平台恢复原文。
      const script = blockers.length ? null : await loadSubmittableScript(base, token, state);
      if (script?.issue) blockers.push(script.issue);
      if (!blockers.length) {
        // 一起提交的集都会换成新任务：先把它们各自旧任务的花费记下来，换掉之后就查不到了。
        for (const run of [state, ...analysisSiblings(state)]) await reconcileAnalysisCost(base, token, run);
        const settings = projectMeta
          ? analysisSettingsFromMetadata(projectMeta)
          : analysisSettingsFromMetadata(state.settings || {});
        const stylePrompt = projectMeta
          ? String(projectMeta.defaultStyleWikiPrompt?.promptTemplate || state.settings?.styleText || '')
          : String(state.settings?.styleText || '');
        const mode = projectMeta
          ? resolveScriptProcessingMode(projectMeta)
          : resolveScriptProcessingMode(state.settings || {});
        an = await submitAnalyze(base, token, scriptId, {
          text: script.text,
          stylePrompt,
          mode,
          episodeNo: Number(state.episodeNo) || 1,
          episodeRange: Array.isArray(state.episodeRange) && state.episodeRange.length === 2 ? state.episodeRange.map(Number) : undefined,
          analysis: settings,
        });
        taskId = an.taskId;
        analyzeStatus = an.statusText || String(an.status);
        if (!taskId || (an.status !== 200 && an.status !== 201)) blockers.push(analyzeFailure(an));
        if (!taskId) stopAutoRetryIfUnclear(state, an);
      }
      if (taskId && !blockers.length) {
        taskId = replaceAnalysisTask(state, an, { analysisRetryAt: new Date().toISOString() });
      }
      return compactNulls({ ok: blockers.length === 0, runId, taskId, analyzeStatus, blockers });
    },
  });
}
