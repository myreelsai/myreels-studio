import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCRIPT_ANALYSIS_MODES,
  normalizeScriptAnalysisMode,
  resolveScriptAnalysisMode,
  resolveScriptProcessingMode,
  isDirectorScriptMode,
  scriptAnalysisModeMetadataPatch,
  scriptProcessingModeFor,
  recommendedScriptAnalysisMode,
  scriptAnalysisModeLabel,
} from '../lib/story/script-mode.js';
import { analysisSettingsFromMetadata, analysisSettingsText } from '../lib/story/analysis.js';
import { classifyScript } from '../lib/story/script-format.js';
import { scriptModeOptions, defaultScriptAnalysisMode } from '../lib/story/script-mode.js';
import { buildAnalyzeRequest } from '../lib/story/client.js';

test('剧本分析模式三选一：普通本 / 导演本（直通）/ 导演本（编译）', () => {
  assert.deepEqual(
    SCRIPT_ANALYSIS_MODES.map((mode) => [mode.value, mode.label]),
    [
      [0, '普通本'],
      [1, '导演本（直通）'],
      [2, '导演本（编译）'],
    ],
  );
  assert.equal(scriptAnalysisModeLabel(0), '普通本');
  assert.equal(scriptAnalysisModeLabel('1'), '导演本（直通）');
  assert.equal(scriptAnalysisModeLabel(2), '导演本（编译）');
});

test('模式值兼容数字、字符串、别名与旧布尔', () => {
  assert.equal(normalizeScriptAnalysisMode(0), 0);
  assert.equal(normalizeScriptAnalysisMode('2'), 2);
  assert.equal(normalizeScriptAnalysisMode('director_direct'), 1);
  assert.equal(normalizeScriptAnalysisMode('director_compiled'), 2);
  assert.equal(normalizeScriptAnalysisMode('director_storyboard'), 2);
  assert.equal(normalizeScriptAnalysisMode('script_standard'), 0);
  assert.equal(normalizeScriptAnalysisMode(true), 1);
  assert.equal(normalizeScriptAnalysisMode(false), 0);
  assert.equal(normalizeScriptAnalysisMode(''), null);
  assert.equal(normalizeScriptAnalysisMode('nonsense'), null);
});

test('解析优先级：新字段 > 旧布尔 > 默认普通本', () => {
  const fromNew = resolveScriptAnalysisMode({ scriptAnalyzerScriptMode: 2, scriptAnalyzerIsDirectorScript: false });
  assert.equal(fromNew.value, 2);
  assert.equal(fromNew.source, 'scriptAnalyzerScriptMode');

  const fromLegacy = resolveScriptAnalysisMode({ scriptAnalyzerIsDirectorScript: true });
  assert.equal(fromLegacy.value, 1);
  assert.equal(fromLegacy.source, 'scriptAnalyzerIsDirectorScript');

  const fallback = resolveScriptAnalysisMode({});
  assert.equal(fallback.value, 0);
  assert.equal(fallback.source, 'default');
});

test('写回 metadata 同时保留新字段与旧布尔字段', () => {
  assert.deepEqual(scriptAnalysisModeMetadataPatch(2), {
    scriptAnalyzerScriptMode: 2,
    scriptAnalyzerIsDirectorScript: true,
  });
  assert.deepEqual(scriptAnalysisModeMetadataPatch('0'), {
    scriptAnalyzerScriptMode: 0,
    scriptAnalyzerIsDirectorScript: false,
  });
  assert.deepEqual(scriptAnalysisModeMetadataPatch('bad'), {});
});

test('模式映射到后端 script_processing_mode', () => {
  assert.equal(isDirectorScriptMode(0), false);
  assert.equal(isDirectorScriptMode(1), true);
  assert.equal(isDirectorScriptMode(2), true);
  assert.equal(scriptProcessingModeFor(0), 'script_standard');
  assert.equal(scriptProcessingModeFor(1), 'director_storyboard');
  assert.equal(scriptProcessingModeFor(2), 'director_storyboard');
  assert.equal(resolveScriptProcessingMode({ scriptAnalyzerScriptMode: 1 }), 'director_storyboard');
  assert.equal(resolveScriptProcessingMode({ scriptAnalyzerScriptMode: 0 }), 'script_standard');
  // 只有旧字符串字段时保持原值
  assert.equal(resolveScriptProcessingMode({ scriptProcessingMode: 'novel_faithful' }), 'novel_faithful');
  assert.equal(resolveScriptProcessingMode({}), 'script_standard');
});

test('分析设置与描述文案带上三选一模式', () => {
  const settings = analysisSettingsFromMetadata({ scriptAnalyzerScriptMode: 2 });
  assert.equal(settings.scriptMode, 2);
  assert.equal(settings.scriptModeKey, 'director_compiled');
  assert.equal(settings.scriptModeLabel, '导演本（编译）');
  assert.equal(settings.isDirectorScript, true);
  const text = analysisSettingsText(settings);
  assert.match(text, /剧本分析模式=导演本（编译）/);

  const normal = analysisSettingsFromMetadata({});
  assert.equal(normal.scriptMode, 0);
  assert.equal(normal.isDirectorScript, false);
});

test('剧本鉴定推荐模式：规范导演本直通、草稿编译、其余普通本', () => {
  assert.equal(recommendedScriptAnalysisMode('director'), 1);
  assert.equal(recommendedScriptAnalysisMode('director-draft'), 2);
  assert.equal(recommendedScriptAnalysisMode('normal'), 0);
  assert.equal(recommendedScriptAnalysisMode('unknown'), 0);

  const director = classifyScript('## 分镜1｜00:00—00:30（30 秒）\n**场景**：室内\n**出场角色**：A\n**画面**：x\n**动作与表演**：y\n**对白/旁白**：z\n**结尾状态**：w');
  assert.equal(director.recommendedScriptMode, 1);
  assert.equal(director.recommendedScriptModeLabel, '导演本（直通）');

  const draft = classifyScript('分镜1｜开场\n场景：室内\n动作：走路');
  assert.equal(draft.recommendedScriptMode, 2);
  assert.equal(draft.recommendedScriptModeLabel, '导演本（编译）');

  const normal = classifyScript('第1集\n【客厅】\n人物：甲\n△甲坐下');
  assert.equal(normal.recommendedScriptMode, 0);
});
test('从分析工具 schema 读取下拉选项，缺失时回退内置表', () => {
  // 与 /api/v1/tools/story-analyzer-analysis 线上 schema 一致
  const tool = {
    userInputSchema: {
      script_mode: {
        type: 'select',
        label: '剧本分析模式',
        default: 0,
        options: [
          { label: '普通本', value: 0 },
          { label: '导演本（直通）', value: 1 },
          { label: '导演本（编译）', value: 2 },
        ],
      },
    },
  };
  const options = scriptModeOptions(tool);
  assert.deepEqual(options.map((o) => [o.value, o.label]), [
    [0, '普通本'],
    [1, '导演本（直通）'],
    [2, '导演本（编译）'],
  ]);
  assert.equal(options[1].key, 'director_direct');
  assert.equal(defaultScriptAnalysisMode(tool), 0);

  // 没有 schema 时用内置表
  assert.equal(scriptModeOptions(null).length, 3);
  assert.equal(defaultScriptAnalysisMode(null), 0);

  // schema 换成别的取值也能跟上
  const custom = { userInputSchema: { script_mode: { default: 1, options: [{ label: '甲', value: 1 }] } } };
  assert.deepEqual(scriptModeOptions(custom).map((o) => [o.value, o.label]), [[1, '甲']]);
  assert.equal(defaultScriptAnalysisMode(custom), 1);
});

test('分析请求带 script_mode（数字）并保留旧 is_director_script', () => {
  const body = buildAnalyzeRequest({
    text: '第1集\n【客厅】\n人物：甲\n△甲坐下',
    stylePrompt: '',
    mode: 'director_storyboard',
    episodeNo: 1,
    analysis: { scriptMode: 2, isDirectorScript: true },
  });
  assert.equal(body.script_mode, 2);
  assert.equal(body.is_director_script, true);
  assert.equal(body.script_processing_mode, 'director_storyboard');

  const normal = buildAnalyzeRequest({
    text: 'x',
    stylePrompt: '',
    mode: 'script_standard',
    episodeNo: 1,
    analysis: { scriptMode: 0, isDirectorScript: false },
  });
  assert.equal(normal.script_mode, 0);
  assert.equal(normal.is_director_script, false);
});

test('旧布尔以字符串形式存在时也能正确识别（表单 POST / 历史 metadata）', () => {
  assert.equal(normalizeScriptAnalysisMode('true'), 1);
  assert.equal(normalizeScriptAnalysisMode('false'), 0);
  assert.equal(normalizeScriptAnalysisMode('TRUE'), 1);
  assert.equal(resolveScriptAnalysisMode({ scriptAnalyzerIsDirectorScript: 'true' }).value, 1);
  assert.equal(resolveScriptAnalysisMode({ scriptAnalyzerIsDirectorScript: 'false' }).value, 0);
  assert.equal(scriptAnalysisModeMetadataPatch('false').scriptAnalyzerIsDirectorScript, false);
  assert.equal(scriptAnalysisModeMetadataPatch('true').scriptAnalyzerScriptMode, 1);
  // 新字段是 0 时不能被当成「缺省」
  assert.equal(resolveScriptAnalysisMode({ scriptAnalyzerScriptMode: 0 }).source, 'scriptAnalyzerScriptMode');
  assert.equal(resolveScriptAnalysisMode({ scriptAnalyzerScriptMode: '0' }).value, 0);
  assert.equal(resolveScriptProcessingMode({ scriptAnalyzerScriptMode: 0, scriptProcessingMode: 'director_storyboard' }), 'script_standard');
});
