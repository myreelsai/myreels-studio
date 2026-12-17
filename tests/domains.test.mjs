import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig, mediaBaseFor, siteSuffixOf, configOf, normalizeSite, siteLabelFor } from '../lib/config.js';

test('站点后缀与媒体域名跟随 API 域名', () => {
  assert.equal(siteSuffixOf('https://api.myreels.tv'), 'tv');
  assert.equal(siteSuffixOf('https://api.myreels.ai'), 'ai');
  assert.equal(siteSuffixOf('http://127.0.0.1:5000'), '');

  assert.equal(mediaBaseFor('https://api.myreels.tv'), 'https://image.myreels.tv');
  assert.equal(mediaBaseFor('https://api.myreels.ai'), 'https://image.myreels.ai');
  // 无法识别时按主站（.tv）处理
  assert.equal(mediaBaseFor('http://127.0.0.1:5000'), 'https://image.myreels.tv');
});

test('resolveConfig 默认值与 API 域名保持一致', () => {
  const tv = resolveConfig({ apiBaseUrl: 'https://api.myreels.tv' });
  assert.equal(tv.webBaseUrl, 'https://myreels.tv');
  assert.equal(tv.mediaHost, 'https://image.myreels.tv');

  const ai = resolveConfig({ apiBaseUrl: 'https://api.myreels.ai' });
  assert.equal(ai.webBaseUrl, 'https://myreels.ai');
  assert.equal(ai.mediaHost, 'https://image.myreels.ai');
  assert.equal(ai.apiBaseUrl, 'https://api.myreels.ai');

  // 显式配置优先
  const custom = resolveConfig({ apiBaseUrl: 'https://api.myreels.ai', webBaseUrl: 'https://staging.myreels.ai/', mediaHost: 'https://cdn.example.com' });
  assert.equal(custom.webBaseUrl, 'https://staging.myreels.ai');
  assert.equal(custom.mediaHost, 'https://cdn.example.com');
});

test('baseUrl 统一覆盖 api/auth/gen 但仍按站点推断 web 与媒体', () => {
  const cfg = configOf({ baseUrl: 'https://api.myreels.ai' });
  assert.equal(cfg.apiBaseUrl, 'https://api.myreels.ai');
  assert.equal(cfg.authBaseUrl, 'https://api.myreels.ai');
  assert.equal(cfg.genBaseUrl, 'https://api.myreels.ai');
  assert.equal(cfg.webBaseUrl, 'https://myreels.ai');
  assert.equal(cfg.mediaHost, 'https://image.myreels.ai');
});

test('site 配置可整体切换域名', () => {
  const tv = configOf({ site: 'tv' });
  assert.equal(tv.site, 'tv');
  assert.equal(tv.apiBaseUrl, 'https://api.myreels.tv');
  assert.equal(tv.webBaseUrl, 'https://myreels.tv');
  assert.equal(tv.mediaHost, 'https://image.myreels.tv');

  const ai = configOf({ site: 'ai' });
  assert.equal(ai.site, 'ai');
  assert.equal(ai.apiBaseUrl, 'https://api.myreels.ai');
  assert.equal(ai.webBaseUrl, 'https://myreels.ai');
  assert.equal(ai.mediaHost, 'https://image.myreels.ai');
});

test('site 归一化接受常见写法', () => {
  assert.equal(normalizeSite('ai'), 'ai');
  assert.equal(normalizeSite('AI'), 'ai');
  assert.equal(normalizeSite('myreels.ai'), 'ai');
  assert.equal(normalizeSite('https://myreels.ai'), 'ai');
  assert.equal(normalizeSite('tv'), 'tv');
  assert.equal(normalizeSite('中国站'), '');
  assert.equal(normalizeSite('myreels.tv'), 'tv');
});

test('显式 baseUrl 优先于 site', () => {
  const cfg = configOf({ site: 'ai', baseUrl: 'http://127.0.0.1:5000' });
  assert.equal(cfg.apiBaseUrl, 'http://127.0.0.1:5000');
  assert.equal(cfg.site, 'ai');
  // 认不出来的地址，媒体域跟随 site
  assert.equal(cfg.mediaHost, 'https://image.myreels.ai');
});

test('site 改动不会串到 webBaseUrl 的默认值', () => {
  assert.equal(configOf({ site: 'ai' }).webBaseUrl, 'https://myreels.ai');
  assert.equal(configOf({ site: 'ai', webBaseUrl: 'https://staging.myreels.ai' }).webBaseUrl, 'https://staging.myreels.ai');
});

test('默认环境仍是 .tv', () => {
  const cfg = configOf({});
  assert.equal(cfg.apiBaseUrl, 'https://api.myreels.tv');
  assert.equal(cfg.webBaseUrl, 'https://myreels.tv');
  assert.equal(cfg.mediaHost, 'https://image.myreels.tv');
});
test('patch 里留空的 baseUrl 不影响 site 生效', () => {
  const cfg = configOf({ site: 'ai', baseUrl: '', apiBaseUrl: '', publicApiKey: '' });
  assert.equal(cfg.apiBaseUrl, 'https://api.myreels.ai');
  assert.equal(cfg.webBaseUrl, 'https://myreels.ai');
  assert.equal(cfg.mediaHost, 'https://image.myreels.ai');
  // 工具里普遍写成 (cfg.apiBaseUrl || DEFAULT_API)，这里确认 cfg.apiBaseUrl 永远非空
  assert.ok(cfg.apiBaseUrl.length > 0);
});
test('页面文案的站点名跟随配置', () => {
  assert.equal(siteLabelFor(configOf({ site: 'tv' }).webBaseUrl), 'myreels.tv');
  assert.equal(siteLabelFor(configOf({ site: 'ai' }).webBaseUrl), 'myreels.ai');
  assert.equal(siteLabelFor(''), 'myreels.tv');
  assert.equal(siteLabelFor('not a url'), 'myreels.tv');
});