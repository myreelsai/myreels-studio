import test from 'node:test';
import assert from 'node:assert/strict';
import { promptReadinessIssues } from '../lib/story/shot-reroll.js';

test('有参考图但提示词没有 <<<imageN>>> 占位 → 提示', () => {
  const issues = promptReadinessIssues({ prompt: '夜晚餐厅，母亲看着手机。', imageCount: 2 });
  assert.ok(issues.some((i) => i.includes('没有 <<<imageN>>> 占位')));
});

test('正常提示词（有占位、正向描述）不产生噪音', () => {
  const issues = promptReadinessIssues({
    prompt: 'Carol Alden：【<<<image1>>>】坐在餐桌后。',
    imageCount: 1,
    maxLength: 25000,
  });
  assert.deepEqual(issues, []);
});

test('否定句过多 → 建议改正向；无参考图 → 一致性风险', () => {
  const issues = promptReadinessIssues({ prompt: '不要出现成年女性，不能有火焰，禁止文字', imageCount: 0 });
  assert.ok(issues.some((i) => i.includes('否定表述')));
  assert.ok(issues.some((i) => i.includes('没有可用参考图')));
});

test('接近长度上限 → 提示精简', () => {
  const issues = promptReadinessIssues({ prompt: 'x'.repeat(95), imageCount: 1, maxLength: 100 });
  assert.ok(issues.some((i) => i.includes('接近上限')));
});
test('未知参考图数量（-1）时不产生噪音', () => {
  assert.deepEqual(promptReadinessIssues({ prompt: '夜晚餐厅，母亲看着手机。', imageCount: -1 }), []);
});
