import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analysisReviewMode,
  analysisSettingsFromMetadata,
  analysisSettingsText,
  needsAnalysisConfirmation,
  projectSettingsReady,
  shotDurationChoices,
} from '../lib/story/analysis.js';
import { buildAnalyzeRequest, fetchAnalyzerTool, submitAnalyze } from '../lib/story/client.js';

test('剧本分析默认人工确认，auto 或显式 confirm 才直接提交', () => {
  assert.equal(analysisReviewMode({}), 'manual');
  assert.equal(needsAnalysisConfirmation({}), true);
  assert.equal(needsAnalysisConfirmation({}, { confirmAnalysis: true }), false);
  assert.equal(needsAnalysisConfirmation({ analysisReview: 'auto' }), false);
  assert.equal(needsAnalysisConfirmation({ analysisReview: 'auto' }, { confirmAnalysis: false }), false);
});

test('分析请求强制单集范围，不允许 1-x 批量范围', () => {
  const body = buildAnalyzeRequest({
    text: '剧本',
    stylePrompt: '',
    mode: 'director_storyboard',
    episodeNo: 7,
    analysis: { shotDurationSeconds: 30, llmGroup: 'group2' },
  });
  assert.deepEqual(body.finalParameters.episode_range, [7, 7]);
  assert.equal(body.shot_duration_seconds, 30);
  assert.equal(body.llm_group, 'group2');
  assert.throws(
    () => buildAnalyzeRequest({ text: '剧本', mode: 'director_storyboard', episodeNo: 0 }),
    /单个集号/
  );
});

test('新项目必须先保存项目设置，旧项目无需该标记', () => {
  assert.equal(projectSettingsReady({}), true);
  assert.equal(projectSettingsReady({ harnessSettingsRequired: true }), false);
  assert.equal(projectSettingsReady({ harnessSettingsRequired: true, harnessSettingsCompletedAt: 'now' }), true);
});

test('项目分析参数映射到提交字段', () => {
  const settings = analysisSettingsFromMetadata({
    scriptAnalyzerShotDurationSeconds: 30,
    scriptAnalyzerMaxShotsPerSegment: 0,
    scriptAnalyzerSpeechRate: 6,
    scriptAnalyzerIsDirectorScript: true,
    scriptAnalysisModelKey: 'deepseek-v4.1',
    scriptAnalyzerLlmGroup: 'group2',
    scriptAnalyzerOutputLanguage: 'ja',
    scriptAnalyzerAspectRatio: '9:16',
    analysisReview: 'manual',
  });
  assert.equal(settings.shotDurationSeconds, 30);
  assert.equal(settings.maxShotsPerSegment, 0);
  assert.equal(settings.speechRate, 6);
  assert.equal(settings.isDirectorScript, true);
  assert.equal(settings.modelKey, 'deepseek-v4.1');
  assert.equal(settings.llmGroup, 'group2');
  assert.equal(settings.outputLanguage, 'ja');
  assert.equal(settings.aspectRatio, '9:16');
  assert.match(analysisSettingsText(settings), /人工/);
  assert.match(analysisSettingsText(settings), /分析模型=group2/);
});

test('分镜时长上限档位跟平台分析工具 schema 走（含 45 档）', () => {
  const tool = { userInputSchema: { shot_duration_seconds: { options: [{ value: 0 }, { value: 15 }, { value: 30 }, { value: 45 }] } } };
  assert.deepEqual(shotDurationChoices(tool, 30), [15, 30, 45]);
  // 已保存的旧值（如 60）不丢，仍在选项里可见
  assert.deepEqual(shotDurationChoices(tool, 60), [15, 30, 45, 60]);
  // 拿不到 schema 时退回兜底档位（含 45）
  assert.deepEqual(shotDurationChoices(null, 30), [15, 30, 45]);
});

test('Analyzer 工具 schema 请求透传浏览器语言，和 WebUI 列表保持一致', async () => {
  const originalFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, options) => {
    captured = { url: String(url), headers: options?.headers };
    return new Response(JSON.stringify({
      success: true,
      data: {
        userInputSchema: {
          llm_group: {
            default: 'group2',
            options: [{ label: 'Stable Version v202612', value: 'group2' }],
          },
        },
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const tool = await fetchAnalyzerTool('https://api.example.test', 'token-1', 'zh-CN,zh;q=0.9');
    assert.equal(captured.headers['Accept-Language'], 'zh-CN,zh;q=0.9');
    assert.equal(captured.headers.Authorization, 'Bearer token-1');
    assert.equal(tool.userInputSchema.llm_group.options[0].label, 'Stable Version v202612');
    await fetchAnalyzerTool('https://api.example.test', 'token-1', '*');
    assert.equal(captured.headers['Accept-Language'], 'zh-CN');
    await fetchAnalyzerTool('https://api.example.test', 'token-1', '');
    assert.equal(captured.headers['Accept-Language'], 'zh-CN');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('提交分析前校正失效的 llm_group，避免界面显示默认模型但请求仍发旧值', async () => {
  const originalFetch = globalThis.fetch;
  let submittedBody = null;
  globalThis.fetch = async (url, options) => {
    const target = String(url);
    if (target.includes('/api/v1/tools/story-analyzer-analysis')) {
      return new Response(JSON.stringify({
        success: true,
        data: {
          userInputSchema: {
            llm_group: {
              default: 'group2',
              options: [{ label: 'Stable Version v202612', value: 'group2' }],
            },
          },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (target.includes('/api/v1/story-scripts/script-1/analyze')) {
      submittedBody = JSON.parse(String(options?.body || '{}'));
      return new Response(JSON.stringify({
        success: true,
        data: { task: { id: 'task-1' }, run: { status: 'queued' }, episodes: [] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
  try {
    await submitAnalyze('https://api.example.test', 'token-1', 'script-1', {
      text: '第1集\n【1-1 日 内 房间】\n人物：甲\n甲：你好',
      mode: 'script_standard',
      episodeNo: 1,
      analysis: { llmGroup: 'group4' },
    });
    assert.equal(submittedBody.llm_group, 'group2');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
