import test from 'node:test';
import assert from 'node:assert/strict';
import { findImageTool } from '../lib/story/image-model.js';

const tools = [
  { id: '11111111-2222-4333-8444-555555555555', slug: 'pr-11111111', modelName: '{{model}}', name: 'Model A' },
  { id: '66666666-7777-4888-9999-aaaaaaaaaaaa', slug: 'pr-66666666', modelName: 'model-b', name: 'Model B' },
];

test('WebUI defaultImageModel 优先于插件旧 imageModelSlug', () => {
  const tool = findImageTool(tools, {
    defaultImageModel: '11111111-2222-4333-8444-555555555555',
    imageModelSlug: 'pr-66666666',
  });
  assert.equal(tool?.slug, 'pr-11111111');
});

test('支持按工具 ID、slug、modelName 解析图片模型', () => {
  assert.equal(findImageTool(tools, { defaultImageModel: '11111111-2222-4333-8444-555555555555' })?.slug, 'pr-11111111');
  assert.equal(findImageTool(tools, { defaultImageModel: 'pr-66666666' })?.slug, 'pr-66666666');
  assert.equal(findImageTool(tools, { defaultImageModel: 'model-b' })?.slug, 'pr-66666666');
});

test('显式 imageModelSlug 优先', () => {
  assert.equal(findImageTool(tools, { defaultImageModel: '11111111-2222-4333-8444-555555555555' }, 'pr-66666666')?.slug, 'pr-66666666');
});

test('显式模型名也优先于项目默认值，未知模型返回 null', () => {
  assert.equal(findImageTool(tools, { defaultImageModel: '11111111-2222-4333-8444-555555555555' }, 'Model B')?.slug, 'pr-66666666');
  assert.equal(findImageTool(tools, {}, '不存在的模型'), null);
});
