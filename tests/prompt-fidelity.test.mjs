import test from 'node:test';
import assert from 'node:assert/strict';
import { promptFidelityIssues } from '../lib/story/shot-reroll.js';

test('数量事实与剧本一致时不报噪音', () => {
  const issues = promptFidelityIssues({
    prompt: '手机里是六岁女孩的生日照，蛋糕上插着七根蜡烛。',
    scriptExcerpt: '她盯着手机里那张旧照：六岁生日，蛋糕上七根蜡烛。',
  });
  assert.deepEqual(issues, []);
});

test('提示词新增剧本没有的数量事实 → 提示保真', () => {
  const issues = promptFidelityIssues({
    prompt: '手机里是六岁女孩的生日照，蛋糕上插着九根蜡烛。',
    scriptExcerpt: '她盯着手机里那张旧照：六岁生日，蛋糕上七根蜡烛。',
  });
  assert.ok(issues.some((i) => i.code === 'fidelity-quantity'));
});

test('台词对不上剧本节选 → 提示核对台词来源', () => {
  const issues = promptFidelityIssues({
    prompt: 'Carol 低声说“她是我的女儿，我绝不放手”，手指收紧。',
    scriptExcerpt: 'Carol 看着照片，没有说话。',
  });
  assert.ok(issues.some((i) => i.code === 'fidelity-dialogue'));
});

test('台词能在剧本节选里对上 → 不提示', () => {
  const issues = promptFidelityIssues({
    prompt: 'Carol 低声说“她是我的女儿”，手指收紧。',
    scriptExcerpt: 'Carol：她是我的女儿。（手指收紧）',
  });
  assert.deepEqual(issues, []);
});

test('剧本节选为空时不产生噪音（无法比对）', () => {
  assert.deepEqual(promptFidelityIssues({ prompt: '七根蜡烛', scriptExcerpt: '' }), []);
});
test('时长/时间码（秒）不算剧情数量，不产生噪音', () => {
  assert.deepEqual(
    promptFidelityIssues({ prompt: '28秒长镜头，蛋糕上七根蜡烛。', scriptExcerpt: '蛋糕上七根蜡烛。' }),
    []
  );
});

test('阿拉伯数字与中文数字互换视为一致（2根 vs 两根）', () => {
  assert.deepEqual(
    promptFidelityIssues({ prompt: '蛋糕上插着2根蜡烛。', scriptExcerpt: '蛋糕上插着两根蜡烛。' }),
    []
  );
});
