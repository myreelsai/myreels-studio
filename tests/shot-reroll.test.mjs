import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateShotReroll,
  recordShotReroll,
  shotRerollRecord,
  rerollSummaryText,
  MAX_AUTO_REROLLS_PER_SHOT,
} from '../lib/story/shot-reroll.js';

test('显式重做闸门：每镜默认最多重做 1 次，超过需人工确认', () => {
  assert.equal(MAX_AUTO_REROLLS_PER_SHOT, 1);
  assert.equal(evaluateShotReroll({ used: 0 }).allow, true);
  assert.equal(evaluateShotReroll({ used: 1 }).allow, false);
  assert.equal(evaluateShotReroll({ used: 1 }).needsConfirm, true);
});

test('超过上限后必须人工确认才放行', () => {
  assert.equal(evaluateShotReroll({ used: 1, confirmed: true }).allow, true);
  assert.equal(evaluateShotReroll({ used: 3, confirmed: false }).allow, false);
  assert.match(evaluateShotReroll({ used: 2 }).reason, /上限 1 次/);
});

test('计数与累计花费留痕', () => {
  let map = recordShotReroll(undefined, 3, { points: 116 });
  map = recordShotReroll(map, 3, { points: 116 });
  map = recordShotReroll(map, 5, { points: 100 });
  assert.deepEqual(shotRerollRecord(map, 3).count, 2);
  assert.equal(shotRerollRecord(map, 3).points, 232);
  assert.equal(shotRerollRecord(map, 5).count, 1);
  assert.equal(shotRerollRecord(map, 9).count, 0);
  assert.match(rerollSummaryText(map, [3, 5, 9]), /分镜 3 已重抽 2 次\/累计 232 点/);
  assert.equal(rerollSummaryText(map, [9]), '');
});
