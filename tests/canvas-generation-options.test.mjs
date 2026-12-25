import test from 'node:test';
import assert from 'node:assert/strict';
import { applyReferenceBindings, normalizeRefRequests, isSchemaFieldVisible } from '../lib/canvas/core/generation-refs.js';
import { resolveBatchCount, withBatchMetadata } from '../lib/canvas/core/generation-batch.js';

test('resolveBatchCount：读取模型数量选项/默认值，校验 options 与范围', () => {
  const tool = { name: '测试图片模型', userInputSchema: { prompt: { type: 'string' }, n: { type: 'select', label: '数量', default: 1, options: [{ label: '1 张', value: 1 }, { label: '2 张', value: 2 }, { label: '4 张', value: 4 }] } } };
  const r4 = resolveBatchCount(tool, { prompt: 'cat' }, 4);
  assert.equal(r4.ok, true);
  assert.equal(r4.count, 4);
  assert.equal(r4.inputs.n, 4);
  assert.deepEqual(r4.supportedCounts, [1, 2, 4]);
  const rDefault = resolveBatchCount(tool, { prompt: 'cat' }, undefined);
  assert.equal(rDefault.ok, true);
  assert.equal(rDefault.count, 1);
  assert.equal(rDefault.changed, false);
  const bad = resolveBatchCount(tool, { prompt: 'cat' }, 3);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /不支持生成数量 3/);
  assert.match(bad.error, /1 张 \/ 2 张 \/ 4 张/);
  const noField = resolveBatchCount({ name: '单张模型', userInputSchema: { prompt: { type: 'string' } } }, { prompt: 'x' }, 2);
  assert.equal(noField.ok, false);
  assert.match(noField.error, /不支持一次生成多张候选/);
  const numTool = { name: '范围模型', userInputSchema: { count: { type: 'number', min: 1, max: 3, default: 1 } } };
  assert.equal(resolveBatchCount(numTool, {}, 2).inputs.count, 2);
  assert.match(resolveBatchCount(numTool, {}, 4).error, /不能大于 3/);
  assert.match(resolveBatchCount(numTool, {}, 1.5).error, /正整数/);
});

test('resolveBatchCount：模型默认多张（固定4）时自动带出 4，并要求 count=1 不可选时报错', () => {
  const mj = { name: 'MJ', userInputSchema: { prompt: { type: 'string' }, n: { type: 'select', default: 4, options: [{ label: '4 张', value: 4 }] } } };
  const auto = resolveBatchCount(mj, { prompt: 'x' }, undefined);
  assert.equal(auto.ok, true);
  assert.equal(auto.count, 4);
  assert.equal(auto.inputs.n, 4);
  const one = resolveBatchCount(mj, { prompt: 'x' }, 1);
  assert.equal(one.ok, false);
  assert.match(one.error, /不支持生成数量 1/);
  const flexible = { name: '可选1到4', userInputSchema: { prompt: { type: 'string' }, n: { type: 'select', default: 4, options: [{ label: '1 张', value: 1 }, { label: '2 张', value: 2 }, { label: '4 张', value: 4 }] } } };
  const explicitOne = resolveBatchCount(flexible, { prompt: 'x' }, 1);
  assert.equal(explicitOne.ok, true);
  assert.equal(explicitOne.count, 1);
  assert.equal(explicitOne.changed, true);
  assert.equal(explicitOne.inputs.n, 1);
});

test('withBatchMetadata：写入/清理批次字段', () => {
  const a = withBatchMetadata({ src: 'u' }, { batchId: 'b1', batchIndex: 0, batchCount: 2, taskId: 't1' });
  assert.deepEqual(a.patch, { src: 'u', batchId: 'b1', batchIndex: 0, batchCount: 2, sourceTaskId: 't1' });
  const b = withBatchMetadata(a.patch, { clear: true });
  assert.equal(b.patch.src, 'u');
  assert.equal('batchId' in b.patch, false);
  assert.ok(b.deleteKeys.includes('sourceTaskId'));
});

test('applyReferenceBindings：按角色/类型/顺序绑定首尾帧、参考图、视频、音频并保留已有输入', () => {
  const tool = {
    userInputSchema: {
      prompt: { type: 'string' },
      image: { type: 'image', label: '首帧' },
      image2: { type: 'image', label: '尾帧' },
      images: { type: 'images', label: '参考图', maxFiles: 3 },
      videos: { type: 'videos', label: '参考视频', maxFiles: 1 },
      audios: { type: 'audios', label: '参考音频', maxFiles: 2 },
    },
  };
  const refs = [
    { elementId: 'img-a', kind: 'image', url: 'https://x/a.png', role: 'first_frame' },
    { elementId: 'img-b', kind: 'image', url: 'https://x/b.png', role: 'last_frame' },
    { elementId: 'img-c', kind: 'image', url: 'https://x/c.png', role: 'reference' },
    { elementId: 'img-d', kind: 'image', url: 'https://x/d.png', role: 'reference' },
    { elementId: 'vid-a', kind: 'video', url: 'https://x/v.mp4', role: 'reference' },
    { elementId: 'aud-a', kind: 'audio', url: 'https://x/a.mp3', role: 'reference' },
  ];
  const result = applyReferenceBindings({ tool, inputs: { prompt: 'p', image2: 'https://existing/frame2.png' }, resolvedRefs: refs });
  assert.equal(result.ok, true);
  assert.equal(result.inputs.image, 'https://x/a.png');
  assert.equal(result.inputs.image2, 'https://existing/frame2.png'); // existing preserved, last_frame fills remaining scalar? none? see below
  assert.deepEqual(result.inputs.images, ['https://x/b.png', 'https://x/c.png', 'https://x/d.png']);
  assert.deepEqual(result.inputs.videos, ['https://x/v.mp4']);
  assert.deepEqual(result.inputs.audios, ['https://x/a.mp3']);
  assert.equal(result.bindings.length, 6);
});

test('applyReferenceBindings：遵守 showWhen 可见性、显式 field、容量上限和类型校验', () => {
  const tool = { userInputSchema: {
    model: { type: 'select', options: ['a', 'b'] },
    images: { type: 'images', label: '参考图', maxFiles: 1 },
    extra_image: { type: 'images', label: '额外参考', maxFiles: 1, showWhen: { field: 'model', value: 'b' } },
    reference_image: { type: 'images', label: '其它参考', maxFiles: 1, showWhen: { field: 'model', value: 'a' } },
  } };
  const hidden = applyReferenceBindings({ tool, inputs: { model: 'a' }, resolvedRefs: [
    { elementId: 'i1', kind: 'image', url: 'https://x/1.png' }, { elementId: 'i2', kind: 'image', url: 'https://x/2.png' },
  ] });
  assert.equal(hidden.ok, true);
  assert.deepEqual(hidden.inputs.images, ['https://x/1.png']);
  assert.deepEqual(hidden.inputs.reference_image, ['https://x/2.png']);
  assert.equal('extra_image' in hidden.inputs, false);
  const explicit = applyReferenceBindings({ tool, inputs: { model: 'b' }, resolvedRefs: [{ elementId: 'i1', kind: 'image', url: 'https://x/1.png', field: 'extra_image' }] });
  assert.equal(explicit.ok, true);
  assert.deepEqual(explicit.inputs.extra_image, ['https://x/1.png']);
  const badType = applyReferenceBindings({ tool, inputs: {}, resolvedRefs: [{ elementId: 'v', kind: 'video', url: 'https://x/v.mp4', field: 'images' }] });
  assert.equal(badType.ok, false);
  assert.match(badType.error, /不能绑定到字段 images/);
  const full = applyReferenceBindings({ tool, inputs: { model: 'b', images: ['https://x/pre.png'], extra_image: ['https://x/e.png'] }, resolvedRefs: [{ elementId: 'i1', kind: 'image', url: 'https://x/1.png' }] });
  assert.equal(full.ok, false);
  assert.match(full.error, /没有可用的图片参考槽位/);
  assert.equal(isSchemaFieldVisible({ showWhen: { all: [{ field: 'model', value: 'b' }, { field: 'x', operator: 'notEquals', value: 'y' }] } }, { model: 'b', x: 'z' }), true);
  assert.deepEqual(normalizeRefRequests(['e1', { elementId: 'e2', role: 'start' }, { id: 'e3', field: 'images' }]), [
    { elementId: 'e1', role: '', field: '' }, { elementId: 'e2', role: 'first_frame', field: '' }, { elementId: 'e3', role: '', field: 'images' },
  ]);
});

test('applyReferenceBindings：可见性条件按 schema 默认值评估（inputs 未显式传 model/mode 时仍能绑定默认模式的参考字段）', () => {
  const tool = { userInputSchema: {
    model: { type: 'select', default: 'img2vid', options: [{ value: 'txt2vid', label: '文生视频' }, { value: 'img2vid', label: '图生视频' }] },
    prompt: { type: 'string' },
    first_frame: { type: 'image', label: '首帧', showWhen: { field: 'model', value: 'img2vid' } },
    images: { type: 'images', label: '参考图', maxFiles: 2, showWhen: { all: [{ field: 'model', value: 'img2vid' }, { field: 'prompt', operator: 'exists' }] } },
    videos: { type: 'videos', label: '参考视频', showWhen: { field: 'model', value: 'video_ref' } },
  } };
  const result = applyReferenceBindings({ tool, inputs: { prompt: '镜头推进' }, resolvedRefs: [
    { elementId: 'first', kind: 'image', url: 'https://x/first.png', role: 'first_frame' },
    { elementId: 'ref1', kind: 'image', url: 'https://x/ref1.png', role: 'reference' },
    { elementId: 'ref2', kind: 'image', url: 'https://x/ref2.png', role: 'reference' },
  ] });
  assert.equal(result.ok, true);
  assert.equal(result.inputs.first_frame, 'https://x/first.png');
  assert.deepEqual(result.inputs.images, ['https://x/ref1.png', 'https://x/ref2.png']);
  assert.equal('videos' in result.inputs, false);
});
