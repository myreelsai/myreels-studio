import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditDialogueFit,
  buildDialogueFitQuestion,
  detectLanguage,
  extractDialogueLines,
  estimateSpeechSeconds,
} from '../lib/story/dialogue-fit.js';

test('提取台词：花括号/引号/「」并去重', () => {
  const prompt = '平景：{你好，我是平景} 旁白“今天天气不错” 字幕「欢迎光临」 重复 {你好，我是平景}';
  assert.deepEqual(extractDialogueLines(prompt), ['你好，我是平景', '今天天气不错', '欢迎光临']);
});

test('语言判断：日文假名/中文/英文', () => {
  assert.equal(detectLanguage('入札会のあと、外では'), 'ja');
  assert.equal(detectLanguage('我们走吧'), 'zh');
  assert.equal(detectLanguage('hello world'), 'en');
});

test('语速估算：日文按 7 字/秒，中文按 4.5 字/秒', () => {
  assert.equal(estimateSpeechSeconds('あいうえおかき', { lang: 'ja' }).seconds, 1);
  const zh = estimateSpeechSeconds('一二三四五六七八九', { lang: 'zh' });
  assert.equal(zh.units, 9);
  assert.equal(zh.seconds, 2);
});

test('台词超出分镜时长时 fits=false 并给出超出秒数', () => {
  const shot = { shotNo: 2, durationSeconds: 5, prompt: `他说：{${'字'.repeat(40)}}` };
  const fit = auditDialogueFit(shot);
  assert.equal(fit.units, 40);
  assert.equal(fit.fits, false);
  assert.ok(fit.overflowSec > 3 && fit.overflowSec < 5);
});

test('台词能容纳时不报警', () => {
  const shot = { shotNo: 1, durationSeconds: 10, prompt: '他低声说：{好的}' };
  const fit = auditDialogueFit(shot);
  assert.equal(fit.fits, true);
  assert.equal(fit.overflowSec, 0);
});

test('超长确认先询问是否同意修改台词', () => {
  const fit = auditDialogueFit({ shotNo: 2, durationSeconds: 5, prompt: `{${'字'.repeat(40)}}` });
  const question = buildDialogueFitQuestion(fit);
  assert.match(question.question, /是否同意修改台词/);
  assert.equal(question.options[0].label, '同意修改台词');
  assert.ok(question.options.filter((o) => o.label.startsWith('不同意')).length >= 2);
});

test('无台词的分镜不误报', () => {
  const shot = { shotNo: 3, durationSeconds: 3, prompt: '镜头缓慢推近窗外的雨。' };
  const fit = auditDialogueFit(shot);
  assert.equal(fit.lines.length, 0);
  assert.equal(fit.fits, true);
});
