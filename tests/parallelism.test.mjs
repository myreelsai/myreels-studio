import test from 'node:test';
import assert from 'node:assert/strict';
import { PARALLELISM_DEFAULTS, PARALLELISM_MAX, clampParallelism, clampAnalysisEpisodesPerBatch, ANALYSIS_EPISODES_PER_BATCH_DEFAULT } from '../lib/config.js';

test('默认并行数：资产图片 50、分镜视频 20、分析保持 5', () => {
  assert.equal(PARALLELISM_DEFAULTS.image, 50);
  assert.equal(PARALLELISM_DEFAULTS.video, 20);
  assert.equal(PARALLELISM_DEFAULTS.analysis, 5);
  assert.equal(PARALLELISM_MAX.image, 100);
  assert.equal(PARALLELISM_MAX.video, 100);
  assert.equal(PARALLELISM_MAX.analysis, 50);
});

test('项目未设置或为 0 时用新默认值：图片 50、视频 20', () => {
  for (const value of [undefined, null, '', 0, 'abc', NaN]) {
    assert.equal(clampParallelism('image', value), 50);
    assert.equal(clampParallelism('video', value), 20);
    assert.equal(clampParallelism('analysis', value), 5);
  }
});

test('项目显式保存的并行数继续生效（不把旧的 5/10 强行迁移成默认值）', () => {
  assert.equal(clampParallelism('image', 5), 5);
  assert.equal(clampParallelism('image', 10), 10);
  assert.equal(clampParallelism('image', 37), 37);
  assert.equal(clampParallelism('video', 5), 5);
  assert.equal(clampParallelism('video', 10), 10);
  assert.equal(clampParallelism('video', 15), 15);
});

test('并行数夹在 1..上限之间，非法负数退回 1，超过上限按上限', () => {
  assert.equal(clampParallelism('image', 51), 51);
  assert.equal(clampParallelism('image', 101), 100);
  assert.equal(clampParallelism('image', 999), 100);
  assert.equal(clampParallelism('image', -3), 1);
  assert.equal(clampParallelism('video', 21), 21);
  assert.equal(clampParallelism('video', 101), 100);
  assert.equal(clampParallelism('video', 999), 100);
  assert.equal(clampParallelism('video', -1), 1);
  assert.equal(clampParallelism('analysis', 51), 50);
  assert.equal(clampParallelism('analysis', 999), 50);
  assert.equal(clampParallelism('unknown-kind', 999), 1);
});

test('一次分析集数默认仍为 5，最大可输入 100', () => {
  assert.equal(ANALYSIS_EPISODES_PER_BATCH_DEFAULT, 5);
  assert.equal(clampAnalysisEpisodesPerBatch(undefined), 5);
  assert.equal(clampAnalysisEpisodesPerBatch(6), 6);
  assert.equal(clampAnalysisEpisodesPerBatch(100), 100);
  assert.equal(clampAnalysisEpisodesPerBatch(101), 100);
  assert.equal(clampAnalysisEpisodesPerBatch(9999), 100);
});
