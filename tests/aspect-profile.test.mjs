import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveRenderProfile } from '../lib/episode/finish.js';

test('resolveRenderProfile：竖屏 9:16 用默认档', () => {
  const p = resolveRenderProfile({ aspect: '9:16', cfg: {} });
  assert.equal(p.width, 1080);
  assert.equal(p.height, 1920);
  assert.equal(p.wrap, 13);
  assert.equal(p.marginV, 90);
});

test('resolveRenderProfile：横屏 16:9 用横屏档（更宽、更靠下）', () => {
  const p = resolveRenderProfile({ aspect: '16:9', cfg: {} });
  assert.equal(p.width, 1920);
  assert.equal(p.height, 1080);
  assert.ok(p.wrap > 13);
  assert.ok(p.marginV < 90);
  assert.ok(p.maxChars > 26);
});

test('resolveRenderProfile：方屏 1:1', () => {
  const p = resolveRenderProfile({ aspect: '1:1', cfg: {} });
  assert.equal(p.width, p.height);
  assert.equal(p.wrap, 16);
});

test('resolveRenderProfile：缺省按竖屏', () => {
  assert.equal(resolveRenderProfile({}).aspect, '9:16');
  assert.equal(resolveRenderProfile({ aspect: '16 : 9' }).width, 1920);
});
