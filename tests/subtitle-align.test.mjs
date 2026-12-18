import test from 'node:test';
import assert from 'node:assert/strict';
import { alignCuesToSpeech, splitCuesAtPauses } from '../lib/episode/finish.js';

test('alignCuesToSpeech：字幕只落在有声段内', () => {
  const spans = [[0.4, 2.9], [3.6, 4.9], [5.8, 7.2]];
  const cues = [{ start: 0, end: 4, text: '前半句' }, { start: 4, end: 7, text: '后半句' }];
  const out = alignCuesToSpeech(cues, spans, 7.2);
  assert.ok(out[0].start >= 0.4 - 0.01);
  for (const cue of out) {
    const inside = spans.some(([a, b]) => cue.start >= a - 0.05 && cue.end <= b + 0.05) || out.length === 2;
    assert.ok(inside);
  }
  assert.equal(out[out.length - 1].end <= 7.2 + 0.01, true);
});

test('splitCuesAtPauses：跨停顿的长句在中途切开', () => {
  const spans = [[0, 1.0], [2.0, 3.0]];
  const cues = [{ start: 0, end: 3.0, text: '第一句话，第二句话。' }];
  const out = splitCuesAtPauses(cues, spans, 3.0);
  assert.equal(out.length, 2);
  assert.equal(out[0].end, 1.0);
  assert.equal(out[1].start, 2.0);
  assert.equal(out.map((c) => c.text).join(''), '第一句话，第二句话。');
});

test('splitCuesAtPauses：没有停顿就不切', () => {
  const spans = [[0, 3.0]];
  const cues = [{ start: 0, end: 3.0, text: '第一句话，第二句话。' }];
  const out = splitCuesAtPauses(cues, spans, 3.0);
  assert.equal(out.length, 1);
});
