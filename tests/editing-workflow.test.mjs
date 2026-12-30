import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EDITING_WORKFLOW_PROMPT, EDITING_WORKFLOW_SECTION_NAME } from '../lib/editing-workflow.js';

const INDEX_SOURCE = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
const FINISH_SOURCE = readFileSync(new URL('../lib/tools/finish.js', import.meta.url), 'utf8');

test('剪剧默认流程提示包含六条核心要求和风格基准', () => {
  const required = [
    'MyReels Studio 用于查询项目、分镜、素材和历史候选；剪辑本身走剪映专业版',
    '先核对项目、集号、剪映版本、活动时间线、素材路径和磁盘空间',
    '以用户指定的最新精修草稿为底，不凭文件夹名判断，不覆盖用户原稿',
    '保持镜头、对白字幕、首登场名牌、拟音、BGM 分轨可编辑',
    '保留草稿和引用素材，另存版本以便回退',
    '不强退剪映、不删除用户文件',
    '旧脚本含项目专用路径，不直接套跑',
    '保持剧情和台词，核对前后镜的站位、动作、服装、道具与场景',
    '优先直切，必要时少量叠化或慢推',
    '不擅加片头、闪白、震动、金粉、暗角或黑场淡入',
    '不删除用户亲自加的效果',
    '变速保持音调，同步重排字幕、运镜、转场和音乐进出点，不把音乐跟着加速',
    '字幕逐句核对，按语义断句，最多两行',
    '竖屏 9:16 放底部偏上安全区，字幕块底边距底约 25%–32%（1080×1920 约 480–610px，默认约 30%–31%），不贴底',
    '横屏 16:9 放底部安全区，底边距底约 8%–12%（1920×1080 约 85–130px，默认约 10%）',
    '用户当次指定位置或特殊构图要求优先',
    '剪映草稿中也要按实际画布换算，不要直接使用贴底默认位置',
    '人物第一次明确露脸或新身份揭示时给简洁名牌',
    '不提前剧透',
    '先研究该剧的配乐和节奏，再按剧情分段选曲，允许留白',
    '音乐在对白前让位，拟音贴动作，不靠全片统一增益',
    '不得擅自重新生成或扣点',
    '正式成片必须由剪映原生导出，默认 1080P、30fps、MP4，保留项目画幅',
    'FFmpeg 可用于技术检测，不替代剪映出片',
    '剪辑完成后最终回复必须明确写出成片文件保存位置（完整绝对路径和文件名，如 E:\\...\\成片\\epNN.mp4）',
    '不能只说“已完成/已导出/已保存”',
    '同时附草稿名和草稿路径、批量逐集清单及未解决时间码',
    '新剧不照搬其他剧的人名、曲目、增益、速度或时间码',
  ];
  for (const phrase of required) assert.ok(EDITING_WORKFLOW_PROMPT.includes(phrase), `missing: ${phrase}`);
});

test('剪剧默认流程明确触发条件、用户特殊要求优先和通用出片规则边界', () => {
  assert.match(EDITING_WORKFLOW_PROMPT, /仅当用户明确要求“剪辑\/精剪\/剪剧\/接入剪映”等后期剪辑时启用/);
  assert.match(EDITING_WORKFLOW_PROMPT, /用户当次明确要求始终优先于本流程/);
  assert.match(EDITING_WORKFLOW_PROMPT, /仅查询项目、分析剧本、生成资产或生成分镜时，也按对应的 MyReels 生成流程处理/);
  assert.match(EDITING_WORKFLOW_PROMPT, /用户只说“生成\/继续推进\/出成片\/正式成片\/收尾\/完成这一集”而未明确要求剪辑或剪映后期时，默认操作不变，仍按 MyReels 原流程，用 myreels_finish\(final=true\)（或既有 FFmpeg 流程）直接出正式成片，不启用本流程/);
  assert.match(EDITING_WORKFLOW_PROMPT, /myreels_finish\(final=true\)、myreels_render 或其他 FFmpeg 直出结果不得冒充剪映原生导出成片/);
  assert.match(EDITING_WORKFLOW_PROMPT, /用户明确要求的其他工作流不得因本默认流程被拒绝或改动/);
  assert.match(EDITING_WORKFLOW_PROMPT, /默认的“生成→成片”流程不变，myreels_finish\(final=true\) \/ auto_render 仍按原规则由 FFmpeg 直接出正式成片/);
});

test('插件 systemPrompt 注册剪剧默认流程并排在主提示之前', () => {
  assert.ok(INDEX_SOURCE.includes('EDITING_WORKFLOW_PROMPT'));
  assert.ok(INDEX_SOURCE.includes('EDITING_WORKFLOW_SECTION_NAME'));
  assert.match(INDEX_SOURCE, /name: EDITING_WORKFLOW_SECTION_NAME,\s*order: 490,\s*text: EDITING_WORKFLOW_PROMPT/);
  const editingSection = INDEX_SOURCE.indexOf('const disposeEditingWorkflow');
  const baseSection = INDEX_SOURCE.indexOf('const disposeSection = sctx.systemPrompt.section');
  assert.ok(editingSection > 0 && baseSection > 0 && editingSection < baseSection);
  assert.ok(INDEX_SOURCE.includes('disposeEditingWorkflow();'));
  assert.equal(EDITING_WORKFLOW_SECTION_NAME, 'myreels-editing-workflow');
  assert.match(INDEX_SOURCE, /成片交付优先级：默认的“生成→成片”流程不变，myreels_finish\(final=true\) 仍用于默认生成正式成片（FFmpeg 直出）/);
  assert.match(INDEX_SOURCE, /成片生成\/剪辑完成后最终回复必须明确写出成片文件保存位置/);
});

test('myreels_finish 说明标注剪剧流程下 final=true 的适用边界', () => {
  assert.match(FINISH_SOURCE, /默认的“生成→成片”流程不变：用户只说生成\/推进\/出成片\/收尾时，仍用本工具 final=true 直接出正式成片（FFmpeg）/);
  assert.match(FINISH_SOURCE, /只有用户明确说出剪剧、剪辑、精剪、接入剪映或要求在剪映里做后期时，才默认改走剪剧默认流程由剪映原生导出/);
  assert.match(FINISH_SOURCE, /此时本工具的 final=true 仅在用户明确要求插件直接出片或接受非剪映成片时用于交付/);
});
