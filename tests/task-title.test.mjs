import test from 'node:test';
import assert from 'node:assert/strict';
import { PLUGIN_TASK_TITLE_PREFIX, pluginTaskTitle } from '../lib/story/task-title.js';
import { buildVariantGenerateBody } from '../lib/story/prompt.js';
import { buildShotVideoTaskConfig } from '../lib/story/payload.js';
import { buildAnalyzeRequest } from '../lib/story/client.js';

test('pluginTaskTitle adds prefix once and is idempotent', () => {
  assert.equal(PLUGIN_TASK_TITLE_PREFIX, '【MyReels Studio】');
  assert.equal(pluginTaskTitle('Story asset generation'), '【MyReels Studio】Story asset generation');
  assert.equal(pluginTaskTitle('【MyReels Studio】Story asset generation'), '【MyReels Studio】Story asset generation');
  assert.equal(pluginTaskTitle(''), '【MyReels Studio】');
  assert.equal(pluginTaskTitle(null), '【MyReels Studio】');
});

test('asset variant generation config carries prefixed title', () => {
  const body = buildVariantGenerateBody(
    { serviceId: 'svc-image', id: 'pr-image' },
    { aspect: '9:16', assetType: 'character', templateId: 123, styleWikiId: 456, referenceImage: 'https://image.myreels.tv/private/1/a.png?token=t' },
  );
  assert.equal(body.generationTaskConfig.title, '【MyReels Studio】Story asset_variant generation');
  assert.equal(body.title, undefined);
});

test('shot video generation config carries prefixed title', () => {
  const cfg = buildShotVideoTaskConfig(
    { serviceId: 'svc-video', id: 'pr-video', slug: 'video-model', userInputSchema: { prompt: { type: 'string' } } },
    { defaultAspect: '9:16', videoModel: 'test-video' },
  );
  assert.equal(cfg.title, '【MyReels Studio】Story shot_video generation');
});

test('script analysis request carries prefixed title', () => {
  const body = buildAnalyzeRequest({
    text: '测试剧本',
    stylePrompt: '',
    mode: 'normal',
    episodeNo: 1,
    analysis: {},
  });
  assert.equal(body.title, '【MyReels Studio】剧本分析服务');
  assert.equal(body.prompt_resource_slug, 'story-analyzer-analysis');
});
