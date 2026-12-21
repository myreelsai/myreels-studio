import test from 'node:test';
import assert from 'node:assert/strict';
import { absoluteMediaUrl, signMediaUrl } from '../lib/story/media.js';

const TV = 'https://api.myreels.tv';
const AI = 'https://api.myreels.ai';

test('absoluteMediaUrl：相对路径补当前站点媒体域名', () => {
  assert.equal(absoluteMediaUrl('private/100081/a.png', TV), 'https://image.myreels.tv/private/100081/a.png');
  assert.equal(absoluteMediaUrl('/private/100081/a.png', TV), 'https://image.myreels.tv/private/100081/a.png');
  assert.equal(absoluteMediaUrl('', TV), '');
});

test('absoluteMediaUrl：已经是 http(s) 的原样返回', () => {
  assert.equal(absoluteMediaUrl('https://cdn.example.com/a.png', TV), 'https://cdn.example.com/a.png');
});

test('signMediaUrl：补 token，并把跨站图钉回当前站点媒体域名', () => {
  const parsed = new URL(signMediaUrl('private/100081/a.png', 'tok123', TV));
  assert.equal(parsed.hostname, 'image.myreels.tv');
  assert.equal(parsed.searchParams.get('token'), 'tok123');

  const cross = new URL(signMediaUrl('https://image.myreels.ai/private/x.png', 'tok123', TV));
  assert.equal(cross.hostname, 'image.myreels.tv');

  const crossAi = new URL(signMediaUrl('https://image.myreels.tv/private/x.png', '', AI));
  assert.equal(crossAi.hostname, 'image.myreels.ai');
});

test('signMediaUrl：无 token 时也给出可直接访问的绝对地址', () => {
  assert.match(signMediaUrl('private/1/a.png', '', TV), /^https:\/\/image\.myreels\.tv\/private\/1\/a\.png$/);
});