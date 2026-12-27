import test from 'node:test';
import assert from 'node:assert/strict';
import { withLocalSlot, resetLocalSlotsForTest } from '../lib/core/local-slots.js';
import { buildEpisodeCues, buildEpisodeCuesAsync, applySubtitlePlan, applySubtitlePlanAsync } from '../lib/episode/finish.js';
import { alignCuesByAsr } from '../lib/episode/asr.js';

test('本地并发槽位：异步限流、释放后按 FIFO 转交，不重复占用', async () => {
  resetLocalSlotsForTest();
  process.env.MYREELS_LOCAL_FFMPEG_CONCURRENCY = '2';
  let active = 0;
  let peak = 0;
  const started = [];
  await Promise.all([1, 2, 3, 4, 5].map((id) => withLocalSlot('ffmpeg', async () => {
    active += 1;
    peak = Math.max(peak, active);
    started.push(id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
  })));
  assert.equal(peak, 2);
  assert.equal(started.length, 5);
  delete process.env.MYREELS_LOCAL_FFMPEG_CONCURRENCY;
  resetLocalSlotsForTest();
});

test('异步字幕对时与同步版结果一致（buildEpisodeCues）', async () => {
  const shots = [
    { shotNo: 1, durationSec: 4, prompt: '角色甲：第一句。' },
    { shotNo: 2, durationSec: 3, prompt: '角色乙：第二句。' },
  ];
  const sync = buildEpisodeCues(shots, { alignMode: 'proportional' });
  const asyncResult = await buildEpisodeCuesAsync(shots, { alignMode: 'proportional' });
  assert.deepEqual(asyncResult.cues, sync.cues);
  assert.deepEqual(asyncResult.warnings, sync.warnings);
  assert.equal(asyncResult.totalSec, sync.totalSec);
});

test('异步字幕断句方案与同步版结果一致（applySubtitlePlan）', async () => {
  const shots = [{ shotNo: 1, durationSec: 4, prompt: '角色甲：第一句。' }];
  const plan = { splits: [{ shotNo: 1, index: 0, parts: ['第一', '句。'] }] };
  const sync = applySubtitlePlan(shots, plan, { wrap: 13, maxLines: 2 });
  const asyncResult = await applySubtitlePlanAsync(shots, plan, { wrap: 13, maxLines: 2 });
  assert.deepEqual(asyncResult.cues, sync.cues);
  assert.deepEqual(asyncResult.problems, sync.problems);
  assert.deepEqual(asyncResult.applied, sync.applied);
});

test('无台词但时长>0的镜头会推进时间轴（同步/异步一致）', async () => {
  const shots = [
    { shotNo: 1, durationSec: 4, prompt: '纯动作镜头，无台词' },
    { shotNo: 2, durationSec: 3, prompt: '镜头 2（0-3s）\n角色：{第二句。}' },
  ];
  for (const result of [
    buildEpisodeCues(shots, { alignMode: 'proportional' }),
    await buildEpisodeCuesAsync(shots, { alignMode: 'proportional' }),
  ]) {
    assert.equal(result.totalSec, 7);
    assert.equal(result.cues.length, 1);
    assert.ok(result.cues[0].start >= 4 && result.cues[0].end <= 7, JSON.stringify(result.cues));
  }
});

test('ASR 对时不把 cue 结束时间推出镜头时长', () => {
  const cues = [1, 2, 3, 4].map((i) => ({ start: (i - 1) * 1.2, end: i * 1.2, text: '字' }));
  const words = Array.from({ length: 8 }, (_, i) => ({ word: '字', start: 1 + i * 0.45, end: 1 + i * 0.45 + 0.45 }));
  const out = alignCuesByAsr(cues, words, 4);
  assert.ok(out.every((c) => c.start >= 0 && c.end <= 4 && c.end > c.start), JSON.stringify(out));
});
