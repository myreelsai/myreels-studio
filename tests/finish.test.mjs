import test from 'node:test';
import assert from 'node:assert/strict';
import { wrapSrt, parseSrt, buildTimecodeIndex, formatClock } from '../lib/episode/finish.js';

test('wrapSrt：默认最多三行、优先在标点断行、超行自动缩字号', () => {
  const srt = '1\n00:00:00,000 --> 00:00:03,000\n一二三四五六七八九十甲乙丙丁\n';
  const out = wrapSrt(srt, 6, 3);
  assert.match(out, /^1\n00:00:00,000 --> 00:00:03,000\n/m);
  assert.equal(out.split('\n').slice(2).join('').replace(/\{\\fs\d+\}/g, ''), '一二三四五六七八九十甲乙丙丁');
  assert.ok(out.split('\n').length - 2 <= 3);

  const punct = wrapSrt('1\n00:00:00,000 --> 00:00:03,000\n请你把书本放下，别再说这些话。\n', 13, 3);
  assert.deepEqual(punct.split('\n').slice(2), ['请你把书本放下，', '别再说这些话。']);

  // 超过 3 行 → 自动缩小字号（{\fsNN} 覆盖标签）
  const long = '1\n00:00:00,000 --> 00:00:05,000\n这是一段用来测试的字幕文本，内容故意写得比较长，目的就是看它会不会自动把字号缩小，直到能放进三行里面去。\n';
  const shrunk = wrapSrt(long, 13, 3, 'zh', 10);
  assert.match(shrunk, /\{\\fs([6-9])\}/);
  assert.ok(shrunk.split('\n').length - 2 <= 3);
});

test('parseSrt：时间与文本都能还原', () => {
  const cues = parseSrt('1\n00:00:01,500 --> 00:00:03,000\n第一句\n\n2\n00:00:03,000 --> 00:00:04,250\n第二句\n');
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1.5);
  assert.equal(cues[1].end, 4.25);
  assert.equal(cues[1].text, '第二句');
});

test('buildTimecodeIndex：镜头时长累加成成片时间码并挂字幕', () => {
  const shots = [
    { shotNo: 1, durationSec: 2 },
    { shotNo: 2, durationSec: 3 },
  ];
  const cues = [
    { start: 0.2, end: 1.8, text: 'A' },
    { start: 2.5, end: 4.5, text: 'B' },
  ];
  const { rows, totalSec } = buildTimecodeIndex(shots, cues);
  assert.equal(totalSec, 5);
  assert.equal(rows[1].startSec, 2);
  assert.equal(rows[1].cues.length, 1);
  assert.equal(rows[1].cues[0].text, 'B');
});

test('formatClock：分秒格式', () => {
  assert.equal(formatClock(0), '00:00');
  assert.equal(formatClock(75), '01:15');
});
