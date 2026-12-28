import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildShotVideoItemFromParts,
  buildShotVideoTaskConfig,
  resolveShotVideoResolution,
  resolveShotVideoModelForResolution,
  resolveShotVideoResolutionFromModel,
} from '../lib/story/payload.js';

const tool = {
  id: 'tool-v',
  serviceId: 'svc-v',
  slug: 'myreels-vega',
  modelName: 'wand-vega-video-1.0-pro',
  userInputSchema: {
    aspect_ratio: { default: 'adaptive' },
    duration: { default: 5 },
    resolution: { default: '720P' },
    seed: { default: 0 },
    sound: { default: 'on' },
    auto_compliance: { default: true },
  },
};

test('shot video payload: 画幅、时长、模型默认值全部显式传递', () => {
  const item = buildShotVideoItemFromParts(
    { id: 'shot-1' },
    'prompt',
    ['https://img/a.png'],
    { defaultAspect: '9:16', videoSchema: tool.userInputSchema },
    15,
  );
  assert.equal(item.userInput.prompt, 'prompt');
  assert.equal(item.userInput.aspect_ratio, '9:16');
  assert.equal(item.userInput.aspectRatio, undefined);
  assert.equal(item.userInput.duration, 15);
  assert.equal(item.userInput.images[0], 'https://img/a.png');
  assert.equal(item.userInput.resolution, '720P');
  assert.equal(item.userInput.seed, 0);
  assert.equal(item.userInput.sound, 'on');
  assert.equal(item.userInput.auto_compliance, true);
  assert.equal(item.finalParameters.aspect_ratio, '9:16');
  assert.equal(item.finalParameters.duration, 15);
});

test('shot video task config: ratio 与 schema 默认值一致', () => {
  const cfg = {
    defaultAspect: '9:16',
    videoModel: 'MyReels Pro (sd 2.0 4-8折)',
    videoSchema: tool.userInputSchema,
  };
  const body = buildShotVideoTaskConfig(tool, cfg);
  assert.equal(body.taskType, 'video');
  assert.equal(body.userInput.aspect_ratio, '9:16');
  assert.equal(body.userInput.resolution, '720P');
  assert.equal(body.userInput.auto_compliance, true);
  assert.equal(body.finalParameters.aspect_ratio, '9:16');
  assert.equal(body.finalParameters.model, cfg.videoModel);
});

test('shot video payload: 换模型字段名仍能正确映射', () => {
  const otherSchema = {
    ratio: { default: '16:9' },
    duration_seconds: { default: 5 },
    image1: { type: 'image' },
    image2: { type: 'image' },
    seed: { default: 7 },
  };
  const item = buildShotVideoItemFromParts(
    { id: 'shot-2' },
    'prompt-2',
    ['https://img/1.png', 'https://img/2.png'],
    { defaultAspect: '9:16', videoSchema: otherSchema },
    10,
  );
  assert.equal(item.userInput.ratio, '9:16');
  assert.equal(item.userInput.aspect_ratio, undefined);
  assert.equal(item.userInput.duration_seconds, 10);
  assert.equal(item.userInput.image1, 'https://img/1.png');
  assert.equal(item.userInput.image2, 'https://img/2.png');
  assert.equal(item.userInput.seed, 7);
  assert.equal(item.finalParameters.aspect_ratio, '9:16');
});

test('shot video resolution: 显式分辨率覆盖默认值并同步到 task config', () => {
  const schema = {
    aspect_ratio: { default: 'adaptive' },
    duration: { default: 5 },
    resolution: {
      type: 'select',
      default: '480P',
      options: [
        { label: '480P', value: '480P' },
        { label: '720P', value: '720P' },
        { label: '1080P', value: '1080P' },
      ],
    },
  };
  assert.equal(resolveShotVideoResolution(schema, '720p').value, '720P');
  assert.equal(resolveShotVideoResolution(schema, '1080P').value, '1080P');
  assert.equal(resolveShotVideoResolution(schema, '4K').value, '');
  const noResolutionSchema = { aspect_ratio: { default: 'adaptive' }, duration: { default: 5 } };
  assert.equal(resolveShotVideoResolution(noResolutionSchema, '720P').supported, false);

  const cfg = { defaultAspect: '9:16', videoSchema: schema, resolution: '720P' };
  const item = buildShotVideoItemFromParts({ id: 'shot-1' }, 'prompt', [], cfg, 15);
  assert.equal(item.userInput.resolution, '720P');
  const body = buildShotVideoTaskConfig({ id: 'tool-1', serviceId: 'svc-1', userInputSchema: schema }, cfg);
  assert.equal(body.userInput.resolution, '720P');

  const defaultItem = buildShotVideoItemFromParts({ id: 'shot-2' }, 'prompt', [], { defaultAspect: '9:16', videoSchema: schema }, 15);
  assert.equal(defaultItem.userInput.resolution, '480P');
});

test('shot video payload: videoParams 覆盖可见生成参数，固定槽位模板按必需槽位分配图片', () => {
  const schema = {
    aspect_ratio: { default: 'adaptive' },
    duration: { default: 5 },
    resolution: { type: 'select', default: '480P', options: [{ value: '480P' }, { value: '720P' }] },
    sound: { type: 'select', default: true, options: [{ label: 'off', value: false }, { label: 'on', value: true }] },
    seed: { type: 'number', default: 0 },
    negative_prompt: { type: 'string', default: '' },
  };
  const cfg = {
    defaultAspect: '9:16',
    videoSchema: schema,
    extraInputs: { sound: false, seed: 42, negative_prompt: 'blur' },
  };
  const item = buildShotVideoItemFromParts({ id: 'shot-1' }, 'prompt', ['https://img/a.png'], cfg, 15);
  assert.equal(item.userInput.sound, false);
  assert.equal(item.userInput.seed, 42);
  assert.equal(item.userInput.negative_prompt, 'blur');
  const taskConfig = buildShotVideoTaskConfig({ id: 'tool-1', serviceId: 'svc-1', userInputSchema: schema }, cfg);
  assert.equal(taskConfig.userInput.seed, 42);

  const templateSchema = {
    aspect_ratio: { default: 'adaptive' },
    duration: { default: 5 },
    image1: { type: 'image', required: true },
    image2: { type: 'image', required: true },
    image3: { type: 'image', required: true },
    images: { type: 'images', required: false },
  };
  const urls = ['https://img/1.png', 'https://img/2.png', 'https://img/3.png', 'https://img/4.png'];
  const templateItem = buildShotVideoItemFromParts({ id: 'shot-2' }, 'prompt', urls, { defaultAspect: '9:16', videoSchema: templateSchema }, 15);
  assert.equal(templateItem.userInput.image1, urls[0]);
  assert.equal(templateItem.userInput.image2, urls[1]);
  assert.equal(templateItem.userInput.image3, urls[2]);
  assert.deepEqual(templateItem.userInput.images, [urls[3]]);
});

test('shot video resolution: 可见子模型字段随分辨率联动', () => {
  const schema = {
    model: {
      type: 'select',
      hidden: false,
      default: 'happywan-turbo-hy-480p',
      options: [
        { value: 'happywan-turbo-hy-480p' },
        { value: 'happywan-turbo-hy-720p' },
        { value: 'happywan-turbo-hy-1080p' },
      ],
    },
  };
  assert.equal(resolveShotVideoModelForResolution(schema, '720P'), 'happywan-turbo-hy-720p');
  assert.equal(resolveShotVideoModelForResolution(schema, '1080p'), 'happywan-turbo-hy-1080p');
  assert.equal(resolveShotVideoModelForResolution({ ...schema, model: { ...schema.model, hidden: true } }, '720P'), '');
  const resolutionSchema = {
    resolution: { type: 'select', default: '480P', options: [{ value: '480P' }, { value: '720P' }, { value: '1080P' }] },
  };
  assert.equal(resolveShotVideoResolutionFromModel(resolutionSchema, 'happywan-turbo-hy-720p'), '720P');
  assert.equal(resolveShotVideoResolutionFromModel(resolutionSchema, 'myreels-vega-mini'), '');
  const stringOptionsSchema = { resolution: { type: 'select', options: ['480P', '720P', '1080P'] } };
  assert.equal(resolveShotVideoResolution(stringOptionsSchema, '720p').value, '720P');
});
