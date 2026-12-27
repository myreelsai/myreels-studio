import test from 'node:test';
import assert from 'node:assert/strict';
import { PLUGIN_TASK_TITLE_PREFIX, pluginTaskTitle, withPluginTaskTitle } from '../lib/story/task-title.js';
import { buildVariantGenerateBody } from '../lib/story/prompt.js';
import { buildShotVideoTaskConfig } from '../lib/story/payload.js';
import { buildAnalyzeRequest, submitVariantGenerate, createAssetCandidatesBatch, submitAssetGenerateBatch, submitShotVideoBatch, submitAnalyze } from '../lib/story/client.js';
import { createTaskApi } from '../lib/canvas/client/task-api.js';
import { buildClients } from '../lib/canvas/runtime/context.js';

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

test('withPluginTaskTitle: 顶层 title 与嵌套 generationTaskConfig.title 都加前缀，幂等且不改入参', () => {
  const raw = {
    title: '自定义画布标题',
    generationTaskConfig: { title: '' },
    groups: [{ generate: { generationTaskConfig: { title: 'Story asset generation', userInput: { title: '业务字段不动' } } } }],
  };
  const out = withPluginTaskTitle(raw, { fallbackTitle: 'Story asset generation' });
  assert.equal(out.title, '【MyReels Studio】自定义画布标题');
  assert.equal(out.generationTaskConfig.title, '【MyReels Studio】Story asset generation');
  assert.equal(out.groups[0].generate.generationTaskConfig.title, '【MyReels Studio】Story asset generation');
  assert.equal(out.groups[0].generate.generationTaskConfig.userInput.title, '业务字段不动');
  assert.equal(raw.title, '自定义画布标题', '不能修改调用方入参');
  assert.equal(raw.groups[0].generate.generationTaskConfig.title, 'Story asset generation');
  const again = withPluginTaskTitle(out, { fallbackTitle: 'Story asset generation' });
  assert.equal(again.title, out.title);
  assert.equal(again.generationTaskConfig.title, out.generationTaskConfig.title);
  assert.equal(again.groups[0].generate.generationTaskConfig.title, out.groups[0].generate.generationTaskConfig.title);
});

test('withPluginTaskTitle: 没有任何标题/任务配置时补顶层带前缀标题，避免平台回退默认标题', () => {
  const out = withPluginTaskTitle({ generationItems: [{ shotId: 's1' }] }, { fallbackTitle: 'Story shot_video generation' });
  assert.equal(out.title, '【MyReels Studio】Story shot_video generation');
  assert.equal(out.generationTaskConfig, undefined);
  // 已有 generationTaskConfig 时不额外加顶层 title，只处理配置标题
  const configured = withPluginTaskTitle({ generationTaskConfig: { serviceId: 'svc' } }, { fallbackTitle: 'Story shot_video generation' });
  assert.equal(configured.title, undefined);
  assert.equal(configured.generationTaskConfig.title, '【MyReels Studio】Story shot_video generation');
});

test('story client 提交边界兜底：变体/候选/分析请求即使传入未加前缀或缺失标题也带固定前缀', async () => {
  const prev = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body || '{}')) });
    return new Response(JSON.stringify({ success: true, data: { taskId: 't1', task: { id: 't1' }, items: [{ taskId: 't1' }] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    await submitVariantGenerate('https://api.test', 'tok', 'v1', { generationTaskConfig: { title: 'Story asset_variant generation' } });
    await submitVariantGenerate('https://api.test', 'tok', 'v1', { generationTaskConfig: { title: '' } });
    await createAssetCandidatesBatch('https://api.test', 'tok', 'p1', {
      groups: [{ generate: { generationTaskConfig: { title: 'Story asset generation' } } }],
    });
    await submitAssetGenerateBatch('https://api.test', 'tok', 'p1', { generationTaskConfig: { title: '' } });
    await submitShotVideoBatch('https://api.test', 'tok', 'ep1', {
      generationTaskConfig: { title: 'Story shot_video generation' },
      generationItems: [{ generationTaskConfig: { title: 'Story shot_video generation' } }],
    });
    await submitAnalyze('https://api.test', 'tok', 's1', { text: 'x', stylePrompt: '', mode: 'normal', episodeNo: 1, analysis: {} });
  } finally {
    globalThis.fetch = prev;
  }
  assert.ok(calls.every((call) => call.url.startsWith('https://api.test/api/v1/')));
  assert.equal(calls[0].body.generationTaskConfig.title, '【MyReels Studio】Story asset_variant generation');
  assert.equal(calls[1].body.generationTaskConfig.title, '【MyReels Studio】Story asset_variant generation');
  assert.equal(calls[2].body.groups[0].generate.generationTaskConfig.title, '【MyReels Studio】Story asset generation');
  assert.equal(calls[3].body.generationTaskConfig.title, '【MyReels Studio】Story asset generation');
  assert.equal(calls[4].body.generationTaskConfig.title, '【MyReels Studio】Story shot_video generation');
  assert.equal(calls[4].body.generationItems[0].generationTaskConfig.title, '【MyReels Studio】Story shot_video generation');
  assert.equal(calls[5].body.title, '【MyReels Studio】剧本分析服务');
});

test('canvas createCanvasTask 提交边界兜底：自定义/缺省标题由宿主 formatter 统一加前缀，已带前缀不重复', async () => {
  const bodies = [];
  const request = async (_url, options) => {
    bodies.push(options.body);
    return { ok: true, status: 200, json: { success: true, data: { taskId: 'task-1', status: 'queued' } } };
  };
  const api = createTaskApi({ base: 'https://api.test', token: 'tok', request, formatTaskTitle: pluginTaskTitle });
  await api.createCanvasTask({ serviceId: 'svc', title: 'Story asset generation' });
  await api.createCanvasTask({ serviceId: 'svc', title: '【MyReels Studio】Story asset generation' });
  await api.createCanvasTask({ serviceId: 'svc' });
  assert.equal(bodies[0].title, '【MyReels Studio】Story asset generation');
  assert.equal(bodies[1].title, '【MyReels Studio】Story asset generation');
  assert.equal(bodies[2].title, '【MyReels Studio】画布任务');
  assert.equal(bodies.every((body) => body.task_type === 3), true);
});

test('canvas buildClients 向任务接口注入宿主 formatTaskTitle，生产路径不会丢前缀', async () => {
  const prev = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (_url, init = {}) => {
    captured = JSON.parse(String(init.body || '{}'));
    return new Response(JSON.stringify({ success: true, data: { taskId: 'task-canvas' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const ctx = {
      deps: {
        getAuthToken: async () => 'tok',
        getApiBase: () => 'https://api.test',
        getConfig: () => ({}),
        getPublicApiKey: () => '',
        formatTaskTitle: pluginTaskTitle,
      },
    };
    const clients = await buildClients(ctx);
    await clients.task.createCanvasTask({ serviceId: 'svc', promptResourceId: 'pr', title: '画布生成 · image' });
  } finally {
    globalThis.fetch = prev;
  }
  assert.equal(captured.title, '【MyReels Studio】画布生成 · image');
});

test('submitShotVideoBatch: 无 generationTaskConfig 的请求也补顶层带前缀标题', async () => {
  const prev = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (_url, init = {}) => {
    captured = JSON.parse(String(init.body || '{}'));
    return new Response(JSON.stringify({ success: true, data: { items: [{ taskId: 't1' }] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    await submitShotVideoBatch('https://api.test', 'tok', 'ep1', { shotIds: ['s1'], generationItems: [{ shotId: 's1' }] });
  } finally {
    globalThis.fetch = prev;
  }
  assert.equal(captured.title, '【MyReels Studio】Story shot_video generation');
});
