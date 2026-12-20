import test from 'node:test';
import assert from 'node:assert/strict';
import { bumpShotReroll, shotRerollRecord, recordShotReroll, rerollReportLines } from '../lib/story/shot-reroll.js';

test('bumpShotReroll：就地累加，多次调用不丢计数', () => {
  const map = {};
  bumpShotReroll(map, 3, { points: 116 });
  bumpShotReroll(map, 3, { points: 116 });
  bumpShotReroll(map, 5, { points: 100 });
  assert.equal(shotRerollRecord(map, 3).count, 2);
  assert.equal(shotRerollRecord(map, 3).points, 232);
  assert.equal(shotRerollRecord(map, 5).count, 1);
});

test('bumpShotReroll：传入 undefined 也能工作（新 run 没有该字段）', () => {
  const map = bumpShotReroll(undefined, '1', { points: 10 });
  assert.equal(map['1'].count, 1);
});

test('报告小节：数字镜号在前，非数字镜号排最后', () => {
  const map = { a: { count: 1, points: 1 }, '2': { count: 1, points: 1 } };
  const lines = rerollReportLines(map, []);
  assert.equal(lines.length, 3);
  assert.ok(lines[0].startsWith('- 镜 2'));
  assert.ok(lines[1].startsWith('- 镜 a'));
});