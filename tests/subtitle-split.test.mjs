import test from 'node:test';
import assert from 'node:assert/strict';
import { splitTextChunks, splitLongCues } from '../lib/episode/finish.js';

test('splitTextChunks：按标点切成长度受限的块', () => {
  const text = '这是测试字幕用的第一句话，用来验证分段与折行逻辑，第二句话稍微长一点，确保能够超过单行限制。';
  const chunks = splitTextChunks(text, 26);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) assert.ok(Array.from(c).length <= 30, c);
  assert.equal(chunks.join(''), text);
});

test('splitTextChunks：短句不切', () => {
  assert.deepEqual(splitTextChunks('来了！来了！快走！', 26), ['来了！来了！快走！']);
});

test('splitTextChunks：无标点超长句硬切', () => {
  const text = '一二三四五六七八九十'.repeat(4);
  const chunks = splitTextChunks(text, 10);
  assert.ok(chunks.length >= 4);
  assert.equal(chunks.join(''), text);
});

test('splitLongCues：时间按字数比例分配且首尾对齐', () => {
  const cues = [{ start: 10, end: 20, text: '这是测试字幕用的第一句话，用来验证分段与折行逻辑，第二句话稍微长一点，确保能够超过单行限制。' }];
  const out = splitLongCues(cues, { maxChars: 26 });
  assert.ok(out.length >= 2);
  assert.equal(out[0].start, 10);
  assert.equal(out[out.length - 1].end, 20);
  for (let i = 1; i < out.length; i += 1) assert.equal(out[i].start, out[i - 1].end);
  assert.equal(out.map((c) => c.text).join(''), cues[0].text);
});
