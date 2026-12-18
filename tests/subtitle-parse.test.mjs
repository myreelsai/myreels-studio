import test from 'node:test';
import assert from 'node:assert/strict';
import { parseShotCues, parseShotCuesDetailed, auditCues } from '../lib/story/subtitle.js';

// 模拟平台产出的导演本片段（台词在花括号里）
const DIRECTOR = [
  '【整体设定】',
  '- 角色：(@林岚·日常造型 | 林岚) 为 林岚 作为角色参考图',
  '【分镜时序】',
  '镜头 1（0-4.8s｜中景·平视·固定·机位垂直于周沉与林岚的连线｜画内：周沉、林岚、周雪｜焦点：周沉落掌的手）',
  '周沉坐在主位一侧一端，右掌重重拍落桌面，茶杯在碗中晃荡、溅出两滴落在米白桌布上；林岚坐在对面，视线低垂。',
  '音效：夜晚餐厅持续低噪与吊灯轻微电流声',
  '状态：汤碗仍在桌面轻晃',
  '',
  '镜头 2（4.8-12s｜近景·低机位仰拍·缓推·过林岚肩朝周沉面部）',
  '周沉压着怒气、下颌绷紧，周沉：{これはテスト用の台詞で、実際のプロジェクトとは関係ありません}；林岚只给前景肩背，闭嘴无口型。',
  '音效：夜晚餐厅持续低噪',
  '【负面提示词】',
  '不换脸、不增减人物。',
].join('\n');

test('导演本：只取花括号台词，忽略动作与音效行', () => {
  const { format, cues } = parseShotCuesDetailed(DIRECTOR);
  assert.equal(format, 'director');
  assert.equal(cues.length, 1);
  assert.equal(cues[0].start, 0);
  assert.equal(cues[0].end, 7.2);
  assert.match(cues[0].text, /これはテスト用の台詞で/);
  assert.doesNotMatch(cues[0].text, /音效|茶杯|镜头/);
});

test('导演本：多镜头各自成 cue，相对时间从 0 开始', () => {
  const prompt = [
    '【分镜时序】',
    '镜头 1（0-3s｜近景）',
    '陈屿说道：{第一句台词}。',
    '镜头 2（3-8s｜中景）',
    '蒋川说道：{第二句台词}。',
  ].join('\n');
  const cues = parseShotCues(prompt);
  assert.equal(cues.length, 2);
  assert.deepEqual(cues.map((c) => c.text), ['第一句台词', '第二句台词']);
  assert.equal(cues[0].start, 0);
  assert.equal(cues[1].start, 3);
  assert.equal(cues[1].end, 8);
});

test('导演本：没有台词的分镜不产出 cue（不把动作当字幕）', () => {
  const prompt = [
    '【分镜时序】',
    '镜头 1（0-4s｜全景）',
    '周沉走到窗边，雨点打在玻璃上，他握紧拳头。',
  ].join('\n');
  const { format, cues } = parseShotCuesDetailed(prompt);
  assert.equal(format, 'director');
  assert.equal(cues.length, 0);
});

test('导演本：includeNarration 时才把动作描述当字幕', () => {
  const prompt = ['【分镜时序】', '镜头 1（0-4s｜全景）', '周沉走到窗边，雨点打在玻璃上。'].join('\n');
  const cues = parseShotCues(prompt, { includeNarration: true });
  assert.equal(cues.length, 1);
  assert.match(cues[0].text, /走到窗边/);
});

test('支持花括号、直角引号、弯引号、直引号四种包裹', () => {
  const cases = [
    ['他说：{花括号台词}', '花括号台词'],
    ['他说：「直角引号台词」', '直角引号台词'],
    ['他说：“弯引号台词”', '弯引号台词'],
    ['他说："直引号台词"', '直引号台词'],
  ];
  for (const [prompt, expected] of cases) {
    const cues = parseShotCues(prompt);
    assert.equal(cues.length, 1, prompt);
    assert.equal(cues[0].text, expected);
  }
});

test('多个镜头的时间段互不干扰，且被负面提示词截断', () => {
  const prompt = [
    '镜头 1（0-2s｜近景）',
    '甲：{甲台词}。',
    '镜头 2（2-6s｜中景）',
    '乙：{乙台词}。',
    '【负面提示词】',
    '镜头 9（99-100s｜禁止）：{不应被解析}',
  ].join('\n');
  const cues = parseShotCues(prompt);
  assert.deepEqual(cues.map((c) => c.text), ['甲台词', '乙台词']);
});

test('auditCues：动作泄漏、超时长、剧本一致性都能报出来', () => {
  const cues = [
    { start: 0, end: 5, text: '镜头推近，他举起杯子' },
    { start: 5, end: 9, text: '你走吧' },
  ];
  const report = auditCues(cues, { shotDurationSec: 6, scriptText: '（他举起杯子）你走吧' });
  const codes = report.issues.map((i) => i.code);
  assert.ok(codes.includes('action-leak'));
  assert.ok(codes.includes('timing-overflow'));
  assert.equal(report.matched, 1);
  assert.equal(report.unmatched, 1);
});

test('auditCues：没有台词时只给一条 info，不报错', () => {
  const report = auditCues([], { shotDurationSec: 5, scriptText: '任意剧本' });
  assert.equal(report.count, 0);
  assert.equal(report.issues.length, 1);
  assert.equal(report.issues[0].level, 'info');
});
test('兼容「0-10s：」写法（范围内嵌花括号台词）', () => {
  const prompt = [
    '【分镜时序】',
    '0-10s：中近景，过肩镜头。周舟（困惑）：{どういうこと？}周沉只给前景肩背。',
    '【负面提示词】',
    '不换脸。',
  ].join('\n');
  const { format, cues } = parseShotCuesDetailed(prompt);
  assert.equal(format, 'legacy');
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, 'どういうこと？');
  assert.equal(cues[0].end, 10);
});

test('嵌套引号不重复计入字幕', () => {
  const prompt = ['镜头 1（0-5s｜近景）', '甲：{他说的「明天的天气」是什么意思？}'].join('\n');
  const cues = parseShotCues(prompt);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, '他说的「明天的天气」是什么意思？');
});
test('剔除台词里的编剧注释（括注/方括注）', () => {
  const prompt = [
    '镜头 1（0-6s｜近景）',
    '甲：{今天怎么还没有消息？（冲突升级：需要加快节奏）}',
    '镜头 2（6-10s｜中景）',
    '乙：{不对？（拿起杯子查看）}',
    '镜头 3（10-14s｜近景）',
    '丙：{心情一下子变好了。【反转，爽点出现】}',
    '镜头 4（14-16s｜近景）',
    '丁：{你确定要这样做吗？你看看！（指着地图）你好好看看！}',
  ].join('\n');
  const { cues } = parseShotCuesDetailed(prompt);
  assert.deepEqual(
    cues.map((c) => c.text),
    ['今天怎么还没有消息？', '不对？', '心情一下子变好了', '你确定要这样做吗？你看看！你好好看看！'],
  );
  assert.equal(cues[0].annotations.length, 1);
  assert.match(cues[0].annotations[0], /冲突升级/);
});

test('花括号优先：内部的直角引号不再重复计入', () => {
  const prompt = ['镜头 1（0-8s｜近景）', '甲：{我在书架上面放本书，你拿本书去读「那本书」。}'].join('\n');
  const cues = parseShotCues(prompt);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, '我在书架上面放本书，你拿本书去读「那本书」');
});

test('auditCues 会报告被剔除的注释', () => {
  const cues = [{ start: 0, end: 3, text: '你走吧', annotations: ['（冷笑）'] }];
  const report = auditCues(cues, { shotDurationSec: 3, scriptText: '你走吧' });
  assert.ok(report.issues.some((i) => i.code === 'annotation'));
  assert.equal(report.matched, 1);
});