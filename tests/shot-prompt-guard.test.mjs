import test from 'node:test';
import assert from 'node:assert/strict';
import { dialogueLines, dialogueDiff } from '../lib/story/shot-prompt-guard.js';

test('dialogueLines：抽出 {}、“”、「」 里的台词', () => {
  const text = '镜头推移。徐牧：「你是谁？」{旁白：夜色渐深}他低声说“别怕”。';
  assert.deepEqual(dialogueLines(text), ['你是谁？', '旁白：夜色渐深', '别怕']);
});

test('dialogueLines：英文直引号也算台词（与 voice.js 同口径）', () => {
  assert.deepEqual(dialogueLines('徐牧："走。"'), ['走。']);
});

test('dialogueDiff：没改台词不算改动', () => {
  const before = '徐牧：「走。」';
  const after = '【运镜】镜头缓慢推近。\n徐牧：「走。」';
  const diff = dialogueDiff(before, after);
  assert.equal(diff.changed, false);
  assert.equal(diff.afterCount, 1);
});

test('dialogueDiff：改台词/加台词会被识别', () => {
  const removed = dialogueDiff('徐牧：「走。」', '徐牧：「快走。」');
  assert.equal(removed.changed, true);
  assert.deepEqual(removed.removed, ['走。']);
  assert.deepEqual(removed.added, ['快走。']);
  const addedLine = dialogueDiff('徐牧：「走。」', '徐牧：「走。」\n姜采薇：「等等。」');
  assert.equal(addedLine.changed, true);
  assert.deepEqual(addedLine.added, ['等等。']);
});

test('dialogueDiff：重复出现的同一句按次数比较', () => {
  const diff = dialogueDiff('「走。」「走。」', '「走。」');
  assert.deepEqual(diff.removed, ['走。']);
  assert.deepEqual(diff.added, []);
});
