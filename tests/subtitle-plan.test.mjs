import test from 'node:test';
import assert from 'node:assert/strict';
import { screenFit, analyzeSubtitleFit, applySubtitlePlan } from '../lib/episode/finish.js';

const shots = [
  { shotNo: 1, durationSec: 10, prompt: '镜头 1（0-10s｜近景）\n甲：{这是前天，有个落难的千金给我的五两银子，让我帮她寻个带苦籍的夫君。我便将她送去了牧哥儿那}' },
  { shotNo: 2, durationSec: 4, prompt: '镜头 1（0-4s｜中景）\n乙：{牧哥儿！杀婆！}' },
];

test('screenFit：容量由字号行宽推出', () => {
  assert.deepEqual(screenFit({ wrap: 13, maxLines: 3 }), { fontSize: 10, wrap: 13, maxLines: 3, maxChars: 39 });
});

test('analyzeSubtitleFit：长句标记超限，短句不标记', () => {
  const r = analyzeSubtitleFit(shots, { wrap: 13, maxLines: 2 });
  assert.equal(r.items.length, 2);
  assert.equal(r.overLimit.length, 1);
  assert.equal(r.overLimit[0].shotNo, 1);
  assert.ok(r.overLimit[0].lines > 2);
  assert.ok(r.overLimit[0].charsPerSec > 0);
});

test('applySubtitlePlan：按 Agent 给的 parts 断句并分配时间', () => {
  const plan = { splits: [{ shotNo: 1, index: 0, parts: ['这是前天，有个落难的千金给我的五两银子，', '让我帮她寻个带苦籍的夫君。我便将她送去了牧哥儿那'] }] };
  const out = applySubtitlePlan(shots, plan, { wrap: 13, maxLines: 2 });
  assert.equal(out.cues.length, 3); // 2 段 + 短句 1 条
  assert.equal(out.cues[0].text, '这是前天，有个落难的千金给我的五两银子，');
  assert.equal(out.cues[1].start, out.cues[0].end);
  assert.equal(out.cues[0].start, 0);
});

test('applySubtitlePlan：段落仍超行数会报问题（不静默）', () => {
  const plan = { splits: [{ shotNo: 1, index: 0, parts: ['一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十', '尾巴'] }] };
  const out = applySubtitlePlan(shots, plan, { wrap: 13, maxLines: 2 });
  assert.ok(out.problems.some((p) => p.includes('超过')));
});

test('applySubtitlePlan：无效项会被报告', () => {
  const out = applySubtitlePlan(shots, { splits: [{ shotNo: 9, index: 0, parts: ['a', 'b'] }] }, { wrap: 13, maxLines: 2 });
  assert.ok(out.problems.some((p) => p.includes('找不到')));
});
