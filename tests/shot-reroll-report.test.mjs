import test from 'node:test';
import assert from 'node:assert/strict';
import { rerollReportLines, qualityNoteList, recordShotReroll } from '../lib/story/shot-reroll.js';

test('报告小节：按镜号排序列出重抽次数与累计点数，并带复核提示', () => {
  let map = recordShotReroll(undefined, 3, { points: 116 });
  map = recordShotReroll(map, 1, { points: 100 });
  const lines = rerollReportLines(map, []);
  assert.equal(lines[0], '- 镜 1：已重抽 1 次，累计 100 点');
  assert.equal(lines[1], '- 镜 3：已重抽 1 次，累计 116 点');
  assert.match(lines[lines.length - 1], /建议在剪映里重点复核/);
});

test('报告小节：附带人工瑕疵备注；无重抽时也能只输出备注且不带复核提示', () => {
  const lines = rerollReportLines({}, ['镜 3 照片被生成成成年女性，保留并在剪映替换']);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /备注：镜 3 照片/);
  assert.equal(lines.some((l) => l.includes('重点复核')), false);
});

test('qualityNoteList：字符串/数组/空值统一', () => {
  assert.deepEqual(qualityNoteList('a'), ['a']);
  assert.deepEqual(qualityNoteList(['a', ' ', null, 'b']), ['a', 'b']);
  assert.deepEqual(qualityNoteList(undefined), []);
});