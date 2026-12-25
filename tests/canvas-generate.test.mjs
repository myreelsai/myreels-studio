import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pickToolKind, resolveToolFromList, isTemplateTool, isSubjectTemplateTool, resolveToolTaskType, resolveToolOutputType, selectedModelOption, missingTemplateFiles,
} from '../lib/canvas/core/tools.js';
import {
  buildSnapshot, pickResultFile, buildImageVersionPatch, buildGenericResultPatch,
  isSubtitleResultFile, subtitleFormatFromResultFile, subtitleFileNameFromResultFile, buildSubtitleResultPatch, buildSubtitleResultElement, buildAudioSubtitleConnector,
  normalizeGenerationModelInputs, buildGeneratorMediaState, inferMediaSourceElementIds,
} from '../lib/canvas/actions/generate.js';
import { createTaskApi } from '../lib/canvas/client/task-api.js';
import { createToolApi } from '../lib/canvas/client/tool-api.js';
import { CODES } from '../lib/canvas/core/errors.js';
import {
  isLightingTool, normalizeLightingSettings, buildImageLightingPrompt, validateLightingSettings,
  applyLightingStructuredInputs, lightingParamSpec, LIGHTING_TOOL_SLUG,
} from '../lib/canvas/core/lighting.js';
import {
  BUILTIN_LIGHTING_SPEC,
} from '../lib/canvas/core/lighting-spec.js';
import {
  resolveLightingSpec, parseLightingSpecFromWebui, webuiSpecAvailable,
} from '../lib/canvas/client/lighting-spec-loader.js';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import {
  isProcessingTool, structuredParamsOf, genericStructuredParamsOf, validateToolInputs, pickPrimaryMediaField, schemaFieldList,
} from '../lib/canvas/core/tool-schema.js';

const tool = (id, extra = {}) => ({ id, slug: `slug-${id}`, name: `Tool ${id}`, serviceId: 'svc', ...extra });

test('resolveToolFromList: toolId / slug / model 精确匹配', () => {
  const list = [tool('pr-1'), tool('pr-2', { name: 'Video Pro' })];
  assert.equal(resolveToolFromList(list, { toolId: 'pr-2' })?.id, 'pr-2');
  assert.equal(resolveToolFromList(list, { slug: 'slug-pr-1' })?.id, 'pr-1');
  assert.equal(resolveToolFromList(list, { model: 'Video Pro' })?.id, 'pr-2');
  assert.equal(resolveToolFromList(list, { model: 'nope' }), null);
  assert.equal(resolveToolFromList(list, {}), null);
});

test('pickToolKind: 需要 prompt 字段才判定为生成工具；非生成工具为 other', () => {
  const promptSchema = { prompt: { type: 'text', required: true } };
  assert.equal(pickToolKind(tool('x', { name: 'Text to Video', userInputSchema: promptSchema })), 'video');
  assert.equal(pickToolKind(tool('x', { name: 'TTS Voice', userInputSchema: promptSchema })), 'audio');
  assert.equal(pickToolKind(tool('x', { name: 'GPT Image 2', userInputSchema: promptSchema })), 'image');
  assert.equal(pickToolKind(tool('x')), 'other');
  assert.equal(pickToolKind(tool('x', { name: 'Story Analyzer' })), 'other');
  assert.equal(pickToolKind(tool('x', { name: 'Enhance Image' })), 'other');
});

test('R37 pickToolKind: image_tool prompt resource（无 prompt 字段）归为 image；混合输出模板保持 other', () => {
  const enhance = tool('pr-hd', {
    name: '火山图片高清化', displayConfig: { subCategory: 'image_tool' },
    userInputSchema: { image: { type: 'image', required: true }, multiple: { type: 'slider' }, tool_version: { type: 'select' } },
  });
  assert.equal(pickToolKind(enhance), 'image');
  const filter = tool('pr-filter', { displayConfig: { subCategory: 'image_tool' }, userInputSchema: { images: { type: 'images' }, filter: { type: 'selectImg' } } });
  assert.equal(pickToolKind(filter), 'image');
  const tpl = tool('pr-util', {
    userInputSchema: { model: { type: 'select', options: [
      { value: 'vision-seg-image', outputType: 'image', requiresFiles: ['image_file'] },
      { value: 'video-extract-audio', outputType: 'audio', requiresFiles: ['video_file'] },
    ] } },
  });
  assert.equal(pickToolKind(tpl), 'other');
  assert.equal(isTemplateTool(tpl), true);
  assert.equal(selectedModelOption(tpl, { model: 'video-extract-audio' })?.outputType, 'audio');
});

test('R37 实用工具模板：按 model/输入推断 taskType 与输出元素类型；显式 taskType 优先', () => {
  const tpl = tool('7f28d374-3ec4-4e94-ba70-ae80b5a6c9c8', {
    slug: 'pr-7f28d374', name: '实用工具',
    userInputSchema: { model: { type: 'select', default: 'video-extract-audio', options: [
      { value: 'vision-seg-image', outputType: 'image', requiresFiles: ['image_file'] },
      { value: 'remove-image-watermark', outputType: 'image', requiresFiles: ['image_file'] },
      { value: 'video-extract-audio', outputType: 'audio', requiresFiles: ['video_file'] },
      { value: 'audio-to-subtitle', outputType: 'subtitle', requiresFiles: ['audio_file'] },
      { value: 'video-aspect-ratio', outputType: 'video', requiresFiles: ['video_file'] },
      { value: 'video-audio-merge', outputType: 'video', requiresFiles: ['video_file', 'audio_file'] },
    ] } },
    displayConfig: { subCategory: 'image_tool' },
  });
  const seg = { model: 'vision-seg-image', image_file: 'https://x/dog.png' };
  assert.equal(resolveToolTaskType(tpl, seg), 'image');
  assert.equal(resolveToolOutputType(tpl, seg), 'image');
  const extract = { model: 'video-extract-audio', video_file: 'https://x/v.mp4' };
  assert.equal(resolveToolTaskType(tpl, extract), 'video');
  assert.equal(resolveToolOutputType(tpl, extract), 'audio');
  const subtitle = { model: 'audio-to-subtitle', audio_file: 'https://x/a.mp3' };
  assert.equal(resolveToolTaskType(tpl, subtitle), 'audio');
  assert.equal(resolveToolOutputType(tpl, subtitle), 'subtitle');
  const ratio = { model: 'video-aspect-ratio', video_file: 'https://x/v.mp4', aspect_ratio: '9:16' };
  assert.equal(resolveToolTaskType(tpl, ratio), 'video');
  assert.equal(resolveToolOutputType(tpl, ratio), 'video');
  const merge = { model: 'video-audio-merge', video_file: 'https://x/v.mp4', audio_file: 'https://x/a.mp3' };
  assert.equal(resolveToolTaskType(tpl, merge), 'video');
  assert.equal(resolveToolOutputType(tpl, merge), 'video');
  // explicit taskType override
  assert.equal(resolveToolTaskType(tpl, seg, 'video'), 'video');
  // json output (Kling subject templates) maps to element -> caller rejects with clear message
  const kling = tool('pr-kling', { userInputSchema: { model: { type: 'select', options: [{ value: 'kling-element-create', outputType: 'json' }] } } });
  assert.equal(resolveToolOutputType(kling, { model: 'kling-element-create', images: ['u'] }), 'element');
});

test('R38 主体模板识别：Kling/Vidu（element_name+images）不被误判为普通图片工具，统一拒绝为 element', () => {
  const vidu = tool('pr-a3aea79f', {
    name: 'Vidu 主体', displayConfig: { subCategory: 'Kling_tool' },
    userInputSchema: { images: { type: 'images', required: true }, element_name: { type: 'string', required: true } },
  });
  assert.equal(isSubjectTemplateTool(vidu), true);
  assert.equal(pickToolKind(vidu), 'other');
  assert.equal(resolveToolOutputType(vidu, { images: ['u'], element_name: 'n' }), 'element');
  // schema-only detection (no displayConfig) must also catch element_name+images without prompt
  const generic = tool('x', { userInputSchema: { images: { type: 'images' }, element_name: { type: 'string' } } });
  assert.equal(isSubjectTemplateTool(generic), true);
  assert.equal(resolveToolOutputType(generic, { images: ['u'], element_name: 'n' }), 'element');
  // utilities template (model options + no element_name) is NOT a subject template
  const util = tool('u', { userInputSchema: { model: { type: 'select', options: [{ value: 'vision-seg-image', outputType: 'image' }] } } });
  assert.equal(isSubjectTemplateTool(util), false);
});

test('R41 回归：普通生成模型的内部 model 选择器（无 outputType/requiresFiles）不得被当成模板工具', () => {
  const gpt = tool('db14e039-9d09-42d6-a070-e667847b797b', {
    slug: 'gpt-image-2-6-flare-economy', name: 'GPT Image 2.6 Flare Economy',
    displayConfig: { subCategory: 'image_model' },
    userInputSchema: {
      prompt: { type: 'string', required: true },
      model: { type: 'select', label: '生成模式', default: 'gpt-image-2-6-flare-economy', required: true, options: [
        { label: '文生图', value: 'gpt-image-2-6-flare-economy' },
        { label: '图生图', value: 'gpt-image-2-6-flare-economy-edit' },
      ] },
      size: { type: 'select', options: [{ label: '2K', value: '2K' }] },
    },
  });
  assert.equal(isTemplateTool(gpt), false);
  assert.equal(selectedModelOption(gpt, { model: 'gpt-image-2-6-flare-economy' }), null);
  assert.equal(pickToolKind(gpt), 'image');
  assert.equal(resolveToolTaskType(gpt, { prompt: '猫', model: 'gpt-image-2-6-flare-economy' }), 'image');
  assert.equal(resolveToolOutputType(gpt, { prompt: '猫', model: 'gpt-image-2-6-flare-economy' }), 'image');
  // h3 video style: model options only have label/value too -> still classified by subCategory/schema
  const videoModel = tool('v1', { name: 'Text to Video', displayConfig: { subCategory: 'video_model' }, userInputSchema: { prompt: { type: 'string' }, model: { type: 'select', options: [{ label: 'A', value: 'a' }] } } });
  assert.equal(isTemplateTool(videoModel), false);
  assert.equal(pickToolKind(videoModel), 'video');
  assert.equal(resolveToolTaskType(videoModel, { prompt: 'x', model: 'a' }), 'video');
  // image-to-video prompt models have an `image` field but must still classify as video by name/prompt hints
  const i2v = tool('i2v', { name: 'Image to Video', userInputSchema: { prompt: { type: 'string' }, image: { type: 'image' }, model: { type: 'select', options: [{ label: 'A', value: 'a' }] } } });
  assert.equal(isTemplateTool(i2v), false);
  assert.equal(pickToolKind(i2v), 'video');
});

test('R42 missingTemplateFiles: 模板缺必填素材可提前发现（用于自动绑定后校验）', () => {
  const tpl = tool('pr-util', { userInputSchema: { model: { type: 'select', options: [
    { value: 'vision-seg-image', outputType: 'image', requiresFiles: ['image_file'] },
    { value: 'video-audio-merge', outputType: 'video', requiresFiles: ['video_file', 'audio_file'] },
  ] } } });
  assert.deepEqual(missingTemplateFiles(tpl, { model: 'vision-seg-image' }), ['image_file']);
  assert.deepEqual(missingTemplateFiles(tpl, { model: 'vision-seg-image', image_file: 'https://x/a.png' }), []);
  assert.deepEqual(missingTemplateFiles(tpl, { model: 'video-audio-merge', video_file: 'https://x/v.mp4' }), ['audio_file']);
  assert.deepEqual(missingTemplateFiles(tpl, { model: 'video-audio-merge', video_file: 'https://x/v.mp4', audio_file: 'https://x/a.mp3' }), []);
});

test('R37 createToolApi.getTool: GET /tools/:id 支持 slug（模板工具不在目录列表中）', async () => {
  const req = async (url, opt) => ({ ok: true, status: 200, json: { success: true, data: { id: '7f28d374-3ec4-4e94-ba70-ae80b5a6c9c8', slug: 'pr-7f28d374', name: '实用工具', userInputSchema: {} } } });
  const api = createToolApi({ base: 'https://api.example', token: 'tok', request: req });
  const t = await api.getTool('pr-7f28d374');
  assert.equal(t.slug, 'pr-7f28d374');
  const notFound = async () => ({ ok: false, status: 404, json: { success: false, error: 'not found' } });
  const api2 = createToolApi({ base: 'https://api.example', token: 'tok', request: notFound });
  await assert.rejects(api2.getTool('pr-nope'), (e) => e.code === CODES.NOT_FOUND);
});

test('pickResultFile: 优先带 url，其次带 fileId', () => {
  assert.equal(pickResultFile([{ fileId: 5 }, { fileId: 6, url: 'https://x/1.png' }]).fileId, 6);
  const withUrlOnly = pickResultFile([{ fileId: 5 }, { url: 'https://x/1.png' }]);
  assert.equal(withUrlOnly.url, 'https://x/1.png');
  assert.equal(withUrlOnly.fileId, undefined);
  assert.equal(pickResultFile([]), null);
});

test('buildSnapshot: 只含恢复所需字段，generator 原样带上', () => {
  const s = buildSnapshot({
    id: 'e1', type: 'image', position: { x: 1, y: 2 }, size: { width: 10, height: 20 }, rotation: 0, zIndex: 3,
    generator: { kind: 'image', model: 'pr-1', inputs: { prompt: 'hi' } }, processingType: 'ai-image-generation', unknown: 'x', opacity: 0.5,
  });
  assert.equal(s.version, 1);
  assert.equal(s.id, 'e1');
  assert.equal(s.unknown, undefined);
  assert.equal(s.opacity, 0.5);
  assert.equal(s.generator.inputs.prompt, 'hi');
  assert.equal(s.processingType, 'ai-image-generation');
});

test('buildImageVersionPatch: 追加 imageVersions / activeImageVersionId 并同步顶层字段', () => {
  const el = {
    id: 'el-1', type: 'image', size: { width: 512, height: 512 }, generator: { kind: 'image' },
    imageVersions: [{ id: 'old', src: 'https://old' }], taskId: 't-1', isProcessing: true,
  };
  const { version, patch, deleteKeys } = buildImageVersionPatch(el, 't-1', { fileId: 42, url: 'https://new/1.png', fileName: '1.png' });
  assert.equal(patch.activeImageVersionId, version.id);
  assert.equal(patch.imageVersions.length, 2);
  assert.equal(patch.imageVersions[1].fileId, 42);
  assert.equal(patch.imageVersions[1].src, 'https://new/1.png');
  assert.equal(patch.src, 'https://new/1.png');
  assert.equal(patch.resultFilesReady, true);
  assert.equal(patch.isProcessing, false);
  assert.equal(patch.taskFailure, null);
  assert.ok(deleteKeys.includes('taskId'));
  assert.ok(deleteKeys.includes('tempPreviewUrl'));
  // no fileId -> keep taskId on element
  const r2 = buildImageVersionPatch({ id: 'e2', type: 'image', size: { width: 10, height: 10 } }, 't-2', { url: 'https://new/2.png' });
  assert.equal(r2.patch.taskId, 't-2');
  assert.equal(r2.deleteKeys.includes('taskId'), false);
  assert.equal(r2.patch.imageVersions.length, 1);
});

test('buildImageVersionPatch: 上传原图没有 imageVersions 时先补 original 版本，再追加处理结果', () => {
  const el = {
    id: 'up-1', type: 'image', size: { width: 460.8, height: 322.2 },
    src: 'https://old/upload_original.jpg', fileId: 69310, fileName: '证件照-白底.jpg', resultFilesReady: true,
  };
  const { version, patch } = buildImageVersionPatch(el, 't-up', { fileId: 69329, url: 'https://new/image_2k.png', fileName: 'out.png' });
  assert.equal(patch.imageVersions.length, 2);
  const original = patch.imageVersions[0];
  assert.equal(original.id, 'image-version:up-1:original');
  assert.equal(original.src, 'https://old/upload_original.jpg');
  assert.equal(original.fileId, 69310);
  assert.equal(original.fileName, '证件照-白底.jpg');
  assert.equal(original.generator, null);
  assert.deepEqual(original.size, { width: 460.8, height: 322.2 });
  assert.equal(original.resultFilesReady, true);
  assert.equal(patch.imageVersions[1].id, version.id);
  assert.equal(patch.imageVersions[1].fileId, 69329);
  assert.equal(patch.activeImageVersionId, version.id);
  // 同一结果重复 apply 时不会把当前新图当成 original 再插一条
  const again = buildImageVersionPatch({ ...el, src: 'https://new/image_2k.png', fileId: 69329 }, 't-up', { fileId: 69329, url: 'https://new/image_2k.png' });
  assert.equal(again.patch.imageVersions.length, 1);
});

test('buildGenericResultPatch: 视频/音频写顶层字段并清理/保留 taskId', () => {
  const a = buildGenericResultPatch({ id: 'v', type: 'video' }, 't-9', { fileId: 7, url: 'https://x/v.mp4' }, 'video');
  assert.equal(a.patch.fileId, 7);
  assert.equal(a.patch.resultFilesReady, true);
  assert.equal(a.patch.processingTaskPhase, 'completed');
  assert.deepEqual(a.deleteKeys, ['taskId']);
  const b = buildGenericResultPatch({ id: 'v', type: 'video' }, 't-9', { url: 'https://x/v.mp4' }, 'video');
  assert.equal(b.patch.taskId, 't-9');
});

test('buildSubtitleResultPatch: 字幕目标写入 subtitleContent / format / fileName（audio-to-subtitle 模板回写）', () => {
  const srt = '1\n00:00:01,280 --> 00:00:09,200\n清晨阳光落窗台\n';
  const r = buildSubtitleResultPatch({ id: 's1', type: 'subtitle', fileName: 'old.srt' }, 't-sub', { fileId: 69309, url: 'https://x/task_transcription_org.srt' }, srt);
  assert.equal(r.patch.fileId, 69309);
  assert.equal(r.patch.fileName, 'task_transcription_org.srt');
  assert.equal(r.patch.subtitleFormat, 'srt');
  assert.equal(r.patch.subtitleContent, srt);
  assert.deepEqual(r.patch.size, { width: 1200, height: 800 });
  assert.equal(r.patch.isProcessing, false);
  assert.equal(r.patch.resultFilesReady, true);
  assert.deepEqual(r.deleteKeys, ['taskId']);
  const fallback = buildSubtitleResultPatch({ id: 's2', type: 'subtitle', fileName: 'keep.srt', subtitleContent: 'old text' }, 't-sub2', { url: 'https://x/a.vtt' }, '');
  assert.equal(fallback.patch.subtitleFormat, 'vtt');
  assert.equal(fallback.patch.subtitleContent, 'old text');
  assert.equal(fallback.patch.fileName, 'a.vtt');
});

function fakeRequest(responses) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body });
    const next = responses.shift();
    if (typeof next === 'function') return next(url, opts);
    return next;
  };
  fn.calls = calls;
  return fn;
}

test('task-api createCanvasTask: 发 POST /tasks 且 task_type=3，返回 taskId；缺 taskId → UNKNOWN(20)', async () => {
  const req = fakeRequest([
    { ok: true, status: 200, json: { success: true, data: { taskId: 'task-abc', status: 'queued' } } },
    { ok: true, status: 200, json: { success: true, data: { status: 'queued' } } },
  ]);
  const api = createTaskApi({ base: 'https://api.example', token: 'tok', request: req });
  const r = await api.createCanvasTask({ serviceId: 'svc', promptResourceId: 'pr-1', slug: 's', taskType: 'image', title: 't', userInput: { prompt: 'hi' } });
  assert.equal(r.taskId, 'task-abc');
  assert.equal(req.calls[0].method, 'POST');
  assert.ok(req.calls[0].url.endsWith('/api/v1/tasks'));
  assert.equal(req.calls[0].body.task_type, 3);
  assert.equal(req.calls[0].body.promptResourceId, 'pr-1');
  await assert.rejects(api.createCanvasTask({ serviceId: 'svc' }), (e) => e.code === CODES.UNKNOWN);
});

test('task-api createCanvasTask: 网络异常 → UNKNOWN(20) 不重试；403/订阅 → BLOCKED(13)', async () => {
  const req = fakeRequest([
    { ok: false, status: 'ERR', json: null, text: 'ECONNRESET' },
    { ok: false, status: 403, json: { success: false, code: 'PERMISSION_DENIED', message: 'subscribe' } },
  ]);
  const api = createTaskApi({ base: 'https://api.example', token: 'tok', request: req });
  await assert.rejects(api.createCanvasTask({}), (e) => e.code === CODES.UNKNOWN);
  await assert.rejects(api.createCanvasTask({}), (e) => e.code === CODES.BLOCKED);
  assert.equal(req.calls.length, 2);
});

test('task-api getTask: 解析 isCompleted + messageData.resultUrls + /files 的 fileArtifacts', async () => {
  const req = fakeRequest([
    {
      ok: true, status: 200,
      json: {
        success: true, isCompleted: true,
        data: {
          messageId: 'm-1',
          messageData: { resultUrls: ['https://cdn/1.png'] },
          progress: 100,
        },
      },
    },
    { ok: true, status: 200, json: { success: true, fileArtifacts: [{ fileId: 88, url: 'https://cdn/1.png', fileName: '1.png' }] } },
  ]);
  const api = createTaskApi({ base: 'https://api.example', token: 'tok', request: req });
  const t = await api.getTask('task-abc');
  assert.equal(t.isCompleted, true);
  assert.equal(t.failed, false);
  assert.equal(t.status, 'completed');
  assert.equal(t.resultFiles.length, 1);
  assert.equal(t.resultFiles[0].fileId, 88);
  assert.equal(t.resultFiles[0].fileName, '1.png');
  assert.ok(req.calls[0].url.endsWith('/api/v1/tasks/external/task-abc'));
  assert.ok(req.calls[1].url.endsWith('/api/v1/tasks/task-abc/files'));
});

test('task-api getTask: failed 状态与 404 处理', async () => {
  const req = fakeRequest([
    { ok: true, status: 200, json: { success: true, isCompleted: false, webhookStatus: 'webhook_failed', data: { error_message: 'quota' } } },
    { ok: true, status: 200, json: { success: true, data: { status: 'failed', errorMessage: 'quota detail', errorCode: 'E1', estimatedCost: 0.5, actualCost: 0 } } },
    { ok: false, status: 404, json: { success: false } },
  ]);
  const api = createTaskApi({ base: 'https://api.example', token: 'tok', request: req });
  const t = await api.getTask('t1');
  assert.equal(t.failed, true);
  assert.equal(t.isCompleted, false);
  assert.equal(t.error, 'quota detail');
  assert.equal(t.errorCode, 'E1');
  await assert.rejects(api.getTask('nope'), (e) => e.code === CODES.NOT_FOUND);
});

test('task-api getTask: failed 时补查 /tasks/:id，返回 errorMessage / errorCode / 实际费用（Suno 空错误修复）', async () => {
  const req = fakeRequest([
    { ok: true, status: 200, json: { success: true, isCompleted: false, webhookStatus: 'pending', data: { status: 'failed', resultUrls: [] } } },
    { ok: true, status: 200, json: { success: true, data: { status: 'failed', errorMessage: 'Please enter prompt, lyrics, style or negativeTags.', errorCode: '1', estimatedCost: 0.5694, actualCost: 0 } } },
  ]);
  const api = createTaskApi({ base: 'https://api.example', token: 'tok', request: req });
  const t = await api.getTask('sunofail');
  assert.equal(t.failed, true);
  assert.equal(t.error, 'Please enter prompt, lyrics, style or negativeTags.');
  assert.equal(t.errorCode, '1');
  assert.equal(t.estimatedCost, 0.5694);
  assert.equal(t.actualCost, 0);
  assert.ok(req.calls[0].url.endsWith('/api/v1/tasks/external/sunofail'));
  assert.ok(req.calls[1].url.endsWith('/api/v1/tasks/sunofail'));
  assert.equal(req.calls.some((c) => c.url.includes('/files')), false);
});

test('task-api getTask: 详情接口失败时保留 external 里的错误与状态（best-effort）', async () => {
  const req = fakeRequest([
    { ok: true, status: 200, json: { success: true, data: { status: 'failed', error_message: 'quota' } } },
    { ok: false, status: 500, json: { success: false, message: 'detail down' }, text: '' },
  ]);
  const api = createTaskApi({ base: 'https://api.example', token: 'tok', request: req });
  const t = await api.getTask('t-fallback');
  assert.equal(t.failed, true);
  assert.equal(t.error, 'quota');
});

test('task-api getTask: external 仍 processing/webhook pending，但详情已完成 → 采用详情结果、进度与费用', async () => {
  const req = fakeRequest([
    { ok: true, status: 200, json: { success: true, isCompleted: false, webhookStatus: 'pending', data: { status: 'processing', progress: 0, resultUrls: [] } } },
    { ok: true, status: 200, json: { success: true, data: { id: 't-stale', status: 'completed', progress: 100, resultUrls: [{ url: 'https://vod.test/out.mp4' }], estimatedCost: 1.2913, actualCost: 1.2917 } } },
    { ok: true, status: 200, json: { success: true, data: { fileArtifacts: [] } } },
  ]);
  const api = createTaskApi({ base: 'https://api.example', token: 'tok', request: req });
  const t = await api.getTask('t-stale');
  assert.equal(t.isCompleted, true);
  assert.equal(t.failed, false);
  assert.equal(t.status, 'completed');
  assert.equal(t.progress, 100);
  assert.equal(t.resultFiles.length, 1);
  assert.equal(t.resultFiles[0].url, 'https://vod.test/out.mp4');
  assert.equal(t.estimatedCost, 1.2913);
  assert.equal(t.actualCost, 1.2917);
  assert.ok(req.calls[0].url.endsWith('/api/v1/tasks/external/t-stale'));
  assert.ok(req.calls[1].url.endsWith('/api/v1/tasks/t-stale'));
  assert.ok(req.calls[2].url.endsWith('/api/v1/tasks/t-stale/files'));
});

// ---------------------------------------------------------------------------
// R44 structured lighting (WebUI lighting panel parameters)
// ---------------------------------------------------------------------------
const LIGHTING_TOOL = {
  id: '477ed52c-26d2-418b-be63-3e04c55eb24f',
  slug: LIGHTING_TOOL_SLUG,
  name: '图片打光工具',
  kind: 'image',
  userInputSchema: {
    images: { type: 'images', maxFiles: 1, minFiles: 1, maxSize: 10485760, required: true },
    prompt1: { type: 'string', maxLength: 2500, required: true },
  },
};

test('R44 normalizeLightingSettings/buildImageLightingPrompt: 默认值与 WebUI 一致，底部+轮廓光+亮度写入提示词', () => {
  assert.equal(isLightingTool(LIGHTING_TOOL), true);
  assert.equal(isLightingTool(tool('pr-other', { slug: 'pr-other' })), false);
  const def = normalizeLightingSettings({}, BUILTIN_LIGHTING_SPEC);
  assert.deepEqual(def, BUILTIN_LIGHTING_SPEC.defaults);
  assert.equal(def.mainLight, 'front');
  assert.equal(def.brightness, 50);
  assert.equal(def.color, '#874848');
  const frontLeft = normalizeLightingSettings({ viewMode: 'front', mainLight: 'left' }, BUILTIN_LIGHTING_SPEC);
  assert.deepEqual(frontLeft.mainLightPosition, { x: 0.22, y: 0.54 });
  const bottom = buildImageLightingPrompt({ mainLight: 'bottom', brightness: 70, color: '#ffd8a8', rimLight: true }, BUILTIN_LIGHTING_SPEC);
  assert.match(bottom, /bottom lighting/);
  assert.match(bottom, /rim light/);
  assert.match(bottom, /70% brightness/);
  assert.match(bottom, /warm light/);
  assert.ok(bottom.length <= 2000, `prompt too long: ${bottom.length}`);
  const neutral = buildImageLightingPrompt({ mainLight: 'top', brightness: 30, color: '#ffffff', smartMode: false }, BUILTIN_LIGHTING_SPEC);
  assert.match(neutral, /top lighting/);
  assert.match(neutral, /low contrast/);
  assert.match(neutral, /Follow only the selected lighting settings/);
});

test('R44 applyLightingStructuredInputs: inputs.lighting 编译为 prompt1 并从载荷移除；不污染其它工具', () => {
  const raw = {
    images: ['https://x/a.png'],
    lighting: { mainLight: 'bottom', brightness: 70, color: '#ffd8a8', rimLight: true, smartMode: true, viewMode: 'perspective' },
  };
  const r = applyLightingStructuredInputs(LIGHTING_TOOL, raw, BUILTIN_LIGHTING_SPEC);
  assert.equal(r.ok, true);
  assert.equal(r.structured.kind, 'lighting');
  assert.equal(r.structured.promptSource, 'lighting');
  assert.equal(r.structured.settings.mainLight, 'bottom');
  assert.equal(r.structured.settings.brightness, 70);
  assert.equal(r.structured.settings.rimLight, true);
  assert.equal(r.inputs.lighting, undefined);
  assert.equal(r.inputs.mainLight, undefined);
  assert.deepEqual(r.inputs.images, ['https://x/a.png']);
  assert.match(r.inputs.prompt1, /bottom lighting/);
  assert.equal(r.structured.promptChars, r.inputs.prompt1.length);
  assert.ok(r.inputs.prompt1.length <= 2500);
  // raw input must not be mutated
  assert.deepEqual(raw.lighting, { mainLight: 'bottom', brightness: 70, color: '#ffd8a8', rimLight: true, smartMode: true, viewMode: 'perspective' });

  // top-level structured keys also accepted & stripped
  const top = applyLightingStructuredInputs(LIGHTING_TOOL, { images: ['u'], mainLight: 'left', brightness: 55 }, BUILTIN_LIGHTING_SPEC);
  assert.equal(top.ok, true);
  assert.equal(top.structured.settings.mainLight, 'left');
  assert.equal(top.inputs.mainLight, undefined);
  assert.match(top.inputs.prompt1, /angled side lighting/);

  // custom prompt1 only → untouched
  const custom = applyLightingStructuredInputs(LIGHTING_TOOL, { images: ['u'], prompt1: '我的打光提示词' }, BUILTIN_LIGHTING_SPEC);
  assert.equal(custom.ok, true);
  assert.equal(custom.structured, null);
  assert.equal(custom.inputs.prompt1, '我的打光提示词');

  // non-lighting tool: inputs.lighting stays as-is
  const otherTool = tool('pr-x', { slug: 'pr-x' });
  const other = applyLightingStructuredInputs(otherTool, { lighting: { mainLight: 'bottom' } }, BUILTIN_LIGHTING_SPEC);
  assert.equal(other.structured, null);
  assert.deepEqual(other.inputs, { lighting: { mainLight: 'bottom' } });
});

test('R44 validateLightingSettings/applyLightingStructuredInputs: 非法值给出可选值提示；lighting 与 prompt1 互斥', () => {
  const badMain = validateLightingSettings({ mainLight: 'diagonal' }, BUILTIN_LIGHTING_SPEC);
  assert.equal(badMain.ok, false);
  assert.match(badMain.error, /left.*top.*right.*front.*bottom.*back/);
  assert.equal(validateLightingSettings({ unknownKey: 1 }, BUILTIN_LIGHTING_SPEC).ok, false);
  assert.equal(validateLightingSettings({ brightness: 'bright' }, BUILTIN_LIGHTING_SPEC).ok, false);
  assert.equal(validateLightingSettings({ color: 'red' }, BUILTIN_LIGHTING_SPEC).ok, false);
  assert.equal(validateLightingSettings({ color: '#abc' }, BUILTIN_LIGHTING_SPEC).ok, true);
  assert.equal(validateLightingSettings({ viewMode: 'side' }, BUILTIN_LIGHTING_SPEC).ok, false);
  assert.equal(validateLightingSettings({ scope: 'local' }, BUILTIN_LIGHTING_SPEC).ok, false);
  assert.equal(validateLightingSettings({ rimLight: 'yes' }, BUILTIN_LIGHTING_SPEC).ok, false);
  assert.equal(validateLightingSettings({ brightness: 150 }, BUILTIN_LIGHTING_SPEC).settings.brightness, 100);
  assert.equal(validateLightingSettings({ brightness: -5 }, BUILTIN_LIGHTING_SPEC).settings.brightness, 0);
  const both = applyLightingStructuredInputs(LIGHTING_TOOL, { images: ['u'], prompt1: '文本', lighting: { mainLight: 'bottom' } }, BUILTIN_LIGHTING_SPEC);
  assert.equal(both.ok, false);
  assert.match(both.error, /二选一/);
});

test('R44 lightingParamSpec: 暴露全部选项、中文标签、默认值、示例、预设坐标与动态来源标记', () => {
  const spec = lightingParamSpec(BUILTIN_LIGHTING_SPEC);
  assert.equal(spec.key, 'inputs.lighting');
  assert.equal(spec.specSource, 'builtin');
  const byName = Object.fromEntries(spec.options.map((o) => [o.name, o]));
  assert.deepEqual(Object.keys(byName), ['mainLight', 'mainLightPosition', 'viewMode', 'brightness', 'color', 'rimLight', 'smartMode', 'scope']);
  assert.deepEqual(byName.mainLight.options.map((o) => o.value), ['left', 'top', 'right', 'front', 'bottom', 'back']);
  assert.equal(byName.mainLight.options.find((o) => o.value === 'bottom').label, '底部');
  assert.deepEqual(byName.viewMode.options.map((o) => o.value), ['perspective', 'front']);
  assert.equal(byName.brightness.min, 0);
  assert.equal(byName.brightness.max, 100);
  assert.equal(byName.brightness.default, 50);
  assert.equal(byName.color.default, '#874848');
  assert.equal(byName.rimLight.default, false);
  assert.equal(byName.smartMode.default, true);
  assert.deepEqual(spec.example, BUILTIN_LIGHTING_SPEC.defaults);
  assert.deepEqual(byName.mainLightPosition.presetsByViewMode.front.left, { x: 0.22, y: 0.54 });
});

test('R44 动态参数：从 WebUI 源码解析选项/默认值/标签/坐标/色板（无需重启即随文件更新）', () => {
  const root = mkdtempSync(joinPath(tmpdir(), 'myreels-lighting-spec-'));
  try {
    mkdirSync(joinPath(root, 'src', 'components', 'canvas', 'utils'), { recursive: true });
    mkdirSync(joinPath(root, 'src', 'components', 'canvas', 'KonvaCanvas', 'components'), { recursive: true });
    mkdirSync(joinPath(root, 'src', 'locales', 'zh'), { recursive: true });
    writeFileSync(joinPath(root, 'src', 'components', 'canvas', 'utils', 'imageLightingPrompt.ts'), [
      'export const DEFAULT_IMAGE_LIGHTING_SETTINGS: ImageLightingSettings = {',
      "  viewMode: 'perspective',",
      '  scope: \'global\',',
      '  smartMode: false,',
      '  brightness: 65,',
      "  color: '#112233',",
      "  mainLight: 'bottom',",
      '  mainLightPosition: { x: 0.5, y: 0.8 },',
      '  rimLight: true,',
      '}',
      'const clampBrightness = (value: unknown): number => Math.min(80, Math.max(10, Math.round(Number(value))))',
    ].join('\n'), 'utf8');
    writeFileSync(joinPath(root, 'src', 'components', 'canvas', 'KonvaCanvas', 'components', 'KonvaImageLightingPanel.tsx'), [
      'const LIGHT_SOURCE_OPTIONS: Array<{ value: ImageLightingSource; labelKey: string }> = [',
      "  { value: 'left', labelKey: 'actions.lightingSourceLeft' },",
      "  { value: 'bottom', labelKey: 'actions.lightingSourceBottom' },",
      ']',
      'const PERSPECTIVE_LIGHT_SOURCE_POSITIONS: Record<ImageLightingSource, LightSourcePosition> = {',
      '  left: { x: 0.21, y: 0.31, beamScaleX: 1 },',
      '  bottom: { x: 0.52, y: 0.83, beamScaleX: 1 },',
      '}',
      'const FRONT_LIGHT_SOURCE_POSITIONS: Record<ImageLightingSource, LightSourcePosition> = {',
      '  ...PERSPECTIVE_LIGHT_SOURCE_POSITIONS,',
      '  left: { x: 0.23, y: 0.55, beamScaleX: 1 },',
      '}',
      "const LIGHT_COLOR_SWATCHES = ['#111111', '#ff00ff']",
    ].join('\n'), 'utf8');
    writeFileSync(joinPath(root, 'src', 'locales', 'zh', 'translation.json'), JSON.stringify({
      canvas: { actions: {
        lightingGlobal: '全画面', lightingSmartMode: '智能开关', lightingMainLight: '主灯', lightingRimLight: '轮廓',
        lightingSourceLeft: '左灯', lightingSourceBottom: '底灯', lightingPerspective: '透视模式', lightingFront: '正面模式',
        brightness: '明暗', color: '光色',
      } },
    }), 'utf8');
    assert.equal(webuiSpecAvailable(root), true);
    const spec = resolveLightingSpec({ canvas: { webuiRoot: root } });
    assert.equal(spec.source, 'webui');
    assert.equal(spec.defaults.smartMode, false);
    assert.equal(spec.defaults.brightness, 65);
    assert.equal(spec.defaults.color, '#112233');
    assert.equal(spec.defaults.mainLight, 'bottom');
    assert.equal(spec.defaults.rimLight, true);
    assert.deepEqual(spec.sources.map((s) => s.label), ['左灯', '底灯']);
    assert.deepEqual(spec.presets.front.left, { x: 0.23, y: 0.55 });
    assert.equal(spec.presets.front.bottom.x, 0.52);
    assert.deepEqual(spec.colorSwatches, ['#111111', '#ff00ff']);
    assert.deepEqual(spec.labels, { mainLight: '主灯', mainLightPosition: '光源位置', viewMode: '视图模式', brightness: '明暗', color: '光色', rimLight: '轮廓', smartMode: '智能开关', scope: '作用范围', global: '全画面' });
    assert.deepEqual(spec.brightness, { min: 10, max: 80 });
    const info = lightingParamSpec(spec);
    assert.equal(info.specSource, 'webui');
    assert.equal(info.options.find((o) => o.name === 'brightness').max, 80);
    assert.equal(info.options.find((o) => o.name === 'mainLight').options[0].label, '左灯');
    // invalid values are checked against the dynamic option list
    assert.equal(validateLightingSettings({ mainLight: 'front' }, spec).ok, false);
    assert.equal(validateLightingSettings({ mainLight: 'bottom' }, spec).ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // missing WebUI root → builtin fallback (never throws)
  assert.equal(resolveLightingSpec({ canvas: { webuiRoot: joinPath(tmpdir(), 'definitely-not-a-webui-root-xyz') } }), BUILTIN_LIGHTING_SPEC);
});

test('R44 parseLightingSpecFromWebui: 真实本机 WebUI 源码（若存在）解析结果与内置快照一致', (t) => {
  const root = 'D:/GitLab-RGS/beautyai/beautyai-webui';
  if (!webuiSpecAvailable(root)) { t.skip('local WebUI source not available'); return; }
  const parsed = parseLightingSpecFromWebui(root);
  assert.equal(parsed.source, 'webui');
  assert.deepEqual(parsed.defaults, BUILTIN_LIGHTING_SPEC.defaults);
  assert.deepEqual(parsed.sources, BUILTIN_LIGHTING_SPEC.sources);
  assert.deepEqual(parsed.viewModes, BUILTIN_LIGHTING_SPEC.viewModes);
  assert.deepEqual(parsed.presets, BUILTIN_LIGHTING_SPEC.presets);
  assert.deepEqual(parsed.brightness, BUILTIN_LIGHTING_SPEC.brightness);
  assert.deepEqual(parsed.colorSwatches, BUILTIN_LIGHTING_SPEC.colorSwatches);
  assert.deepEqual(buildImageLightingPrompt({ mainLight: 'bottom', brightness: 70, color: '#ffd8a8', rimLight: true }, parsed), buildImageLightingPrompt({ mainLight: 'bottom', brightness: 70, color: '#ffd8a8', rimLight: true }, BUILTIN_LIGHTING_SPEC));
});

// ---------------------------------------------------------------------------
// R45 schema-driven structured params for all AI processing tools
// ---------------------------------------------------------------------------
const ENHANCE_TOOL = {
  id: '3762d25c-0658-4bd8-a647-90b4f1d1357f',
  slug: 'volcengine-aimediakit-enhance-image',
  name: '火山图片高清化',
  kind: 'image',
  displayConfig: { resourceType: 'tool', subCategory: 'image_processing' },
  userInputSchema: {
    image: { type: 'image', label: '待高清化图片', order: 1, accept: 'image/jpeg,image/png,image/webp,image/bmp', maxSize: 10485760, maxFiles: 1, minFiles: 1, required: true, description: '上传一张需要高清化的图片' },
    multiple: { type: 'slider', label: '放大倍率', order: 3, default: 2, min: 1, max: 8, step: 1, required: false, description: '按原图宽高比等比放大。1-8 倍适用于所有版本' },
    tool_version: { type: 'select', label: '增强版本', order: 2, default: 'max', required: false, description: '标准版更保守；专业版增强更强；大模型版可生成新细节', options: [
      { label: '标准版', value: 'standard' }, { label: '专业版', value: 'professional' }, { label: '大模型增强版', value: 'max' },
    ] },
  },
};

const GENERATION_MODEL = {
  id: 'gpt-model', slug: 'gpt-image-2-6-flare-economy', name: 'GPT Image 2.6',
  displayConfig: { resourceType: 'general', subCategory: 'image_tool' },
  userInputSchema: {
    prompt: { type: 'string', required: true },
    model: { type: 'select', default: 'a', options: [{ label: '文生图', value: 'a' }, { label: '图生图', value: 'b' }] },
    images: { type: 'images', maxFiles: 2 },
  },
};

test('R45 isProcessingTool: 高清化/打光等 AI 处理工具为 true；生成模型/模板/主体模板为 false', () => {
  assert.equal(isProcessingTool(ENHANCE_TOOL), true);
  assert.equal(isProcessingTool(LIGHTING_TOOL), true);
  assert.equal(isProcessingTool(GENERATION_MODEL), false);
  assert.equal(isProcessingTool({ id: 'tpl', userInputSchema: { model: { type: 'select', options: [{ value: 'x', outputType: 'image', requiresFiles: ['image_file'] }] } } }), false);
  assert.equal(isProcessingTool({ id: 'subj', userInputSchema: { element_name: { type: 'string' }, images: { type: 'images' } } }), false);
  assert.equal(isProcessingTool(tool('plain')), false);
  assert.equal(isProcessingTool(null), false);
});

test('R45 structuredParamsOf(高清化): 字段/标签/选项/默认值/范围/示例全部来自 schema；compact 仅字段名', () => {
  const sp = structuredParamsOf(ENHANCE_TOOL);
  assert.equal(sp.key, 'inputs');
  assert.equal(sp.specSource, 'platform-schema');
  assert.deepEqual(sp.fields.map((f) => f.name), ['image', 'multiple', 'tool_version']);
  const image = sp.fields.find((f) => f.name === 'image');
  assert.equal(image.required, true);
  assert.equal(image.maxSize, 10485760);
  assert.equal(image.maxFiles, 1);
  const multiple = sp.fields.find((f) => f.name === 'multiple');
  assert.equal(multiple.type, 'slider');
  assert.equal(multiple.min, 1);
  assert.equal(multiple.max, 8);
  assert.equal(multiple.step, 1);
  assert.equal(multiple.default, 2);
  const version = sp.fields.find((f) => f.name === 'tool_version');
  assert.equal(version.label, '增强版本');
  assert.equal(version.default, 'max');
  assert.deepEqual(version.options, [
    { value: 'standard', label: '标准版' }, { value: 'professional', label: '专业版' }, { value: 'max', label: '大模型增强版' },
  ]);
  assert.deepEqual(sp.example, { multiple: 2, tool_version: 'max' });
  assert.match(sp.description, /inputs\.<字段名>/);

  const compact = structuredParamsOf(ENHANCE_TOOL, { full: false });
  assert.deepEqual(compact.fieldNames, ['image', 'multiple', 'tool_version']);
  assert.deepEqual(compact.optionFields, ['multiple', 'tool_version']);
  assert.equal(compact.fields, undefined);
  assert.match(compact.hint, /tools\(toolId=/);

  // schemaFieldList adds every field; lighting descriptor includes platformFields separately in read.js
  assert.deepEqual(schemaFieldList(ENHANCE_TOOL).map((f) => f.name), ['image', 'multiple', 'tool_version']);
  assert.equal(structuredParamsOf(GENERATION_MODEL), undefined);
  assert.equal(structuredParamsOf(LIGHTING_TOOL).fields.map((f) => f.name).join(','), 'images,prompt1');
});

test('R45 validateToolInputs(高清化): 版本支持中文 label→value；倍数范围/类型校验；缺必填提示', () => {
  const ok = validateToolInputs(ENHANCE_TOOL, { image: 'https://x/a.png', tool_version: '专业版', multiple: '3' });
  assert.equal(ok.ok, true);
  assert.equal(ok.inputs.tool_version, 'professional');
  assert.equal(ok.inputs.multiple, 3);
  assert.deepEqual(ok.normalized, [
    { field: 'multiple', from: '3', to: 3 },
    { field: 'tool_version', from: '专业版', to: 'professional' },
  ]);
  // canonical values pass untouched
  const ok2 = validateToolInputs(ENHANCE_TOOL, { image: 'u', tool_version: 'standard', multiple: 8 });
  assert.equal(ok2.ok, true);
  assert.equal(ok2.inputs.tool_version, 'standard');
  assert.deepEqual(ok2.normalized, []);
  // defaults do not need to be passed; tool_version omitted is fine
  assert.equal(validateToolInputs(ENHANCE_TOOL, { image: 'u' }).ok, true);

  const badVersion = validateToolInputs(ENHANCE_TOOL, { image: 'u', tool_version: 'pro' });
  assert.equal(badVersion.ok, false);
  assert.match(badVersion.error, /增强版本/);
  assert.match(badVersion.error, /standard\(标准版\).*professional\(专业版\).*max\(大模型增强版\)/);
  const tooBig = validateToolInputs(ENHANCE_TOOL, { image: 'u', multiple: 9 });
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.error, /不能大于 8/);
  const tooSmall = validateToolInputs(ENHANCE_TOOL, { image: 'u', multiple: 0 });
  assert.equal(tooSmall.ok, false);
  assert.match(tooSmall.error, /不能小于 1/);
  const notNumber = validateToolInputs(ENHANCE_TOOL, { image: 'u', multiple: 'two' });
  assert.equal(notNumber.ok, false);
  assert.match(notNumber.error, /需为数字/);
  const missingImage = validateToolInputs(ENHANCE_TOOL, { tool_version: 'standard' });
  assert.equal(missingImage.ok, false);
  assert.match(missingImage.error, /缺少必填参数：image（待高清化图片）/);
  assert.deepEqual(missingImage.missing, ['image']);
});

test('R45 validateToolInputs 通用：select label→value、images 字符串自动包成数组、switch 布尔、maxLength、maxFiles', () => {
  const filterTool = tool('pr-filter', { userInputSchema: {
    images: { type: 'images', label: '参考图片', maxFiles: 1, required: true },
    filter: { type: 'selectImg', label: '滤镜效果', default: 'vintage', options: [{ label: '复古胶片', value: 'vintage' }, { label: '电影感', value: 'cinema' }] },
    strength: { type: 'slider', label: '强度', min: 0, max: 100, default: 50 },
    keep_subject: { type: 'switch', label: '保留主体', default: true },
    prompt1: { type: 'string', label: '补充说明', maxLength: 10 },
  } });
  const r = validateToolInputs(filterTool, { images: 'https://x/a.png', filter: '复古胶片', strength: 60, keep_subject: false, prompt1: '短文本' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.inputs.images, ['https://x/a.png']);
  assert.equal(r.inputs.filter, 'vintage');
  assert.equal(r.inputs.strength, 60);
  assert.equal(r.inputs.keep_subject, false);
  assert.match(validateToolInputs(filterTool, { images: ['u', 'v'] }).error, /最多 1 项/);
  assert.match(validateToolInputs(filterTool, { images: ['u'], keep_subject: 'yes' }).error, /布尔值/);
  assert.match(validateToolInputs(filterTool, { images: ['u'], prompt1: '这段文字明显超过十个字' }).error, /超长/);
  const bad = validateToolInputs(filterTool, { images: ['u'], filter: '不存在' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /复古胶片|vintage/);
  assert.match(bad.error, /电影感|cinema/);
});

test('R45 pickPrimaryMediaField: 单图工具自动选 image/images/source_image；多图工具只绑定主图不做 reference；跨类型返回 null', () => {
  assert.equal(pickPrimaryMediaField(ENHANCE_TOOL, 'image').name, 'image');
  assert.equal(pickPrimaryMediaField(ENHANCE_TOOL, 'image').maxSize, 10485760);
  assert.equal(pickPrimaryMediaField(LIGHTING_TOOL, 'image').name, 'images');
  const dress = tool('dress', { userInputSchema: {
    source_image: { type: 'image', label: '图1：人物', required: true },
    reference_image: { type: 'image', label: '图2：服装', required: true },
  } });
  assert.equal(pickPrimaryMediaField(dress, 'image').name, 'source_image');
  const refOnly = tool('ref', { userInputSchema: { reference_image: { type: 'image' } } });
  assert.equal(pickPrimaryMediaField(refOnly, 'image').name, 'reference_image');
  assert.equal(pickPrimaryMediaField(ENHANCE_TOOL, 'video'), null);
  assert.equal(pickPrimaryMediaField(ENHANCE_TOOL, ''), null);
  const videoTool = tool('vid', { userInputSchema: { video_file: { type: 'video_file' }, poster: { type: 'image' } } });
  assert.equal(pickPrimaryMediaField(videoTool, 'video').name, 'video_file');
});

test('R46 validateToolInputs: schema 未标 required 的媒体字段（放大器/滤镜等）也必须至少有一个媒体输入；单图数组自动解包', () => {
  const looseFilter = tool('pr-filter-loose', { userInputSchema: {
    images: { type: 'images', label: '参考图片', maxFiles: 1 },
    filter: { type: 'selectImg', label: '滤镜效果', default: '暖色调', options: [{ value: '暖色调', label: '暖色调' }, { value: '冷色调', label: '冷色调' }] },
  } });
  const noMedia = validateToolInputs(looseFilter, { filter: '暖色调' });
  assert.equal(noMedia.ok, false);
  assert.match(noMedia.error, /缺少素材/);
  assert.match(noMedia.error, /images（参考图片）/);
  const ok = validateToolInputs(looseFilter, { images: 'https://x/a.png' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.inputs.images, ['https://x/a.png']);
  assert.deepEqual(ok.normalized, [{ field: 'images', from: 'https://x/a.png', to: ['https://x/a.png'] }]);
  // single image field accepts a one-element array and unwraps it
  const unwrap = validateToolInputs(ENHANCE_TOOL, { image: ['https://x/a.png'] });
  assert.equal(unwrap.ok, true);
  assert.equal(unwrap.inputs.image, 'https://x/a.png');
  assert.deepEqual(unwrap.normalized, [{ field: 'image', from: ['https://x/a.png'], to: 'https://x/a.png' }]);
  // no media at all for an optional-media tool that only has a reference image still errors
  const looseUpscale = tool('pr-upscale-loose', { userInputSchema: {
    images: { type: 'images', label: '参考图片', maxFiles: 1 },
    size: { type: 'select', label: '图像尺寸', default: '1K', options: [{ value: '1K', label: '1K' }, { value: '2K', label: '2K' }] },
  } });
  assert.match(validateToolInputs(looseUpscale, { size: '2K' }).error, /缺少素材/);
});

test('R46 媒体字段按 type 判定：名为 video 的 selectImg（AI 舞蹈动作选项）不是媒体字段，标签→URL value 正常', () => {
  const dance = tool('pr-dance', { userInputSchema: {
    video: { type: 'selectImg', label: '舞蹈动作', options: [{ label: 'dance1', value: 'https://cdn/motion/dance1.mp4' }, { label: 'dance2', value: 'https://cdn/motion/dance2.mp4' }] },
    images: { type: 'image', label: '参考图片', required: true, maxSize: 10485760 },
    custom_video: { type: 'video', label: '上传动作视频' },
    resolution: { type: 'select', label: '分辨率', options: [{ label: '720P', value: 'std' }, { label: '1080P', value: 'pro' }], default: 'std' },
  } });
  assert.equal(isProcessingTool(dance), true);
  assert.equal(pickPrimaryMediaField(dance, 'image').name, 'images');
  assert.equal(pickPrimaryMediaField(dance, 'video').name, 'custom_video');
  const r = validateToolInputs(dance, { images: 'https://x/a.png', video: 'dance2', resolution: '1080P' });
  assert.equal(r.ok, true);
  assert.equal(r.inputs.video, 'https://cdn/motion/dance2.mp4');
  assert.equal(r.inputs.resolution, 'pro');
  assert.deepEqual(r.normalized, [
    { field: 'video', from: 'dance2', to: 'https://cdn/motion/dance2.mp4' },
    { field: 'resolution', from: '1080P', to: 'pro' },
  ]);
  const bad = validateToolInputs(dance, { images: 'https://x/a.png', video: 'not-a-dance' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /舞蹈动作/);
  assert.match(bad.error, /dance1/);
});

test('R47 genericStructuredParamsOf: 生成模型/模板也可返回 schema 参数，但不虚报自动绑定或 label 自动转换', () => {
  const sp = genericStructuredParamsOf(GENERATION_MODEL);
  assert.equal(sp.key, 'inputs');
  assert.deepEqual(sp.fields.map((f) => f.name), ['prompt', 'model', 'images']);
  assert.deepEqual(sp.fields.find((f) => f.name === 'model').options, [
    { value: 'a', label: '文生图' }, { value: 'b', label: '图生图' },
  ]);
  assert.deepEqual(sp.example, { model: 'a' });
  assert.equal(sp.mediaBinding, undefined);
  assert.doesNotMatch(sp.description, /label/);
  // structuredParamsOf is still the processing-only wrapper (does not claim auto-bind for generation)
  assert.equal(structuredParamsOf(GENERATION_MODEL), undefined);

  const withNote = genericStructuredParamsOf(GENERATION_MODEL, { full: false, note: 'x' });
  assert.deepEqual(withNote.fieldNames, ['prompt', 'model', 'images']);
  assert.deepEqual(withNote.optionFields, ['model']);
  assert.equal(withNote.fields, undefined);

  const tpl = tool('tpl', { userInputSchema: {
    model: { type: 'select', label: '选择工具', required: true, default: 'video-extract-audio', options: [{ value: 'video-extract-audio', label: '🎬 视频提取音频', requiresFiles: ['video_file'], outputType: 'audio' }] },
    video_file: { type: 'video', label: '视频文件' },
    subtitle_file: { type: 'file', label: '字幕文件' },
  } });
  const tsp = genericStructuredParamsOf(tpl, { full: true, mediaBinding: true, labelAutoNormalize: true, note: '模板说明' });
  assert.equal(tsp.fields.find((f) => f.name === 'model').required, true);
  assert.equal(tsp.example.model, 'video-extract-audio');
  assert.match(tsp.mediaBinding, /elementId/);
  assert.equal(tsp.note, '模板说明');
  assert.match(tsp.description, /label/);
});

test('R50 TTS 多结果：识别 SRT/VTT/ASS，构建字幕元素与音频→字幕连线', () => {
  assert.equal(isSubtitleResultFile({ fileName: 'audio.srt' }), true);
  assert.equal(isSubtitleResultFile({ url: 'https://x/a.vtt?token=1' }), true);
  assert.equal(isSubtitleResultFile({ url: 'https://x/a.ass' }), true);
  assert.equal(isSubtitleResultFile({ fileName: 'audio.mp3', url: 'https://x/a.mp3' }), false);
  assert.equal(isSubtitleResultFile(null), false);
  assert.equal(subtitleFormatFromResultFile({ fileName: 'a.srt' }), 'srt');
  assert.equal(subtitleFormatFromResultFile({ url: 'https://x/a.vtt?t=1' }), 'vtt');
  assert.equal(subtitleFormatFromResultFile({ fileName: 'a.ass' }), 'ass');
  assert.equal(subtitleFormatFromResultFile({ fileName: 'a.txt' }), 'srt');
  assert.equal(subtitleFileNameFromResultFile({ fileName: 'captions.srt' }, 'fallback.srt'), 'captions.srt');
  assert.equal(subtitleFileNameFromResultFile({ url: 'https://x/task_audio.srt?token=1' }, 'fallback.srt'), 'task_audio.srt');
  assert.equal(subtitleFileNameFromResultFile({ url: 'https://x/a.txt' }, 'fallback.srt'), 'fallback.srt');

  const audio = tool('audio-target', { type: 'audio', position: { x: 100, y: 200 }, size: { width: 320, height: 80 }, zIndex: 5 });
  const srt = '1\n00:00:00,000 --> 00:00:01,000\n你好\n';
  const sub = buildSubtitleResultElement({ id: 'subtitle_x', audioElement: audio, file: { fileName: 'test.srt', fileId: 69302, url: 'https://x/test.srt' }, text: srt, zIndex: 7 });
  assert.deepEqual(sub, {
    id: 'subtitle_x', type: 'subtitle', position: { x: 720, y: 200 }, size: { width: 1200, height: 800 }, rotation: 0, zIndex: 7,
    subtitleContent: srt, subtitleFormat: 'srt', fileName: 'test.srt', fileId: 69302, src: 'https://x/test.srt',
  });
  const conn = buildAudioSubtitleConnector({ id: 'connector_x', audioElementId: 'audio-target', subtitleElementId: 'subtitle_x' });
  assert.equal(conn.type, 'connector');
  assert.equal(conn.connectorType, 'curved-arrow');
  assert.equal(conn.startElementId, 'audio-target');
  assert.equal(conn.endElementId, 'subtitle_x');
  assert.deepEqual(conn.position, { x: 0, y: 0 });
  assert.deepEqual(conn.size, { width: 0, height: 0 });
});

test('normalizeGenerationModelInputs: select 默认值为 boolean 时把 "true"/"false" 字符串转成布尔（Suno customMode/instrumental 修复）', () => {
  const sunoTool = {
    userInputSchema: {
      customMode: { type: 'select', default: false, options: [{ value: 'false' }, { value: 'true' }] },
      instrumental: { type: 'select', default: false, options: [{ value: 'false' }, { value: 'true' }] },
      vocalGender: { type: 'select', default: 'f', options: [{ value: 'f' }, { value: 'm' }] },
      prompt: { type: 'string' },
    },
  };
  const inputs = { customMode: 'false', instrumental: 'true', vocalGender: 'f', prompt: 'hi' };
  normalizeGenerationModelInputs(sunoTool, inputs);
  assert.strictEqual(inputs.customMode, false);
  assert.strictEqual(inputs.instrumental, true);
  assert.strictEqual(inputs.vocalGender, 'f');
  assert.strictEqual(inputs.prompt, 'hi');
  const numeric = { customMode: 1, instrumental: 0 };
  normalizeGenerationModelInputs(sunoTool, numeric);
  assert.strictEqual(numeric.customMode, true);
  assert.strictEqual(numeric.instrumental, false);
  // 非布尔默认值的 select 不受影响
  const other = { userInputSchema: { model: { type: 'select', default: 'music-2.5+', options: [{ value: 'music-2.5+' }] } } };
  const otherInputs = { model: 'music-2.5+' };
  normalizeGenerationModelInputs(other, otherInputs);
  assert.strictEqual(otherInputs.model, 'music-2.5+');
});

test('buildGeneratorMediaState: 按 WebUI generator 结构持久化 imageInputs/selectedAudios', () => {
  const tool = {
    userInputSchema: {
      images: { type: 'images' }, audios: { type: 'audios' }, prompt: { type: 'string' }, duration: { type: 'select' },
    },
  };
  const elements = [
    { id: 'img1', type: 'image', fileId: 69324, fileName: 'poster.png', src: 'https://x/poster.png', size: { width: 512, height: 512 } },
    { id: 'aud1', type: 'audio', fileId: 69307, fileName: 'music.mp3', src: 'https://x/music.mp3', size: { width: 320, height: 80 } },
  ];
  const state = buildGeneratorMediaState(tool, { prompt: 'p', duration: '5', images: ['https://x/poster.png'], audios: ['https://x/music.mp3'] }, elements);
  assert.equal(state.imageInputs.images.length, 1);
  assert.equal(state.imageInputs.audio, undefined);
  assert.equal(state.imageInputs.audios.length, 1);
  assert.equal(state.imageInputs.audios[0].mediaType, 'audio');
  assert.equal(state.imageInputs.audios[0].sourceElementId, 'aud1');
  assert.equal(state.imageInputs.audios[0].fileId, 69307);
  assert.equal(state.selectedAudios.length, 1);
  assert.equal(state.selectedAudios[0].url, 'https://x/music.mp3');
  assert.equal(state.selectedImages.length, 1);
  assert.equal(state.selectedImages[0].mediaType, 'image');
  assert.equal(state.imageInputs.prompt, undefined);
});

test('720 全景：inputs.images 的签名 URL 匹配画布海报并优先最新副本，自动来源包含该海报', () => {
  const tool = { userInputSchema: { images: { type: 'images' }, prompt: { type: 'string' } } };
  const mediaPath = '/private/100081/image_20261223143716267_0.png';
  const elements = [
    { id: 'poster_old', type: 'image', zIndex: 6, fileId: 69039, fileName: '商品海报 16_9 · 内容锚定测试.png', src: `https://image.myreels.tv${mediaPath}`, size: { width: 640, height: 360 } },
    { id: 'poster_new', type: 'image', zIndex: 12, fileId: 69039, fileName: '商品海报 16_9 · 内容锚定测试.png', src: `https://image.myreels.ai${mediaPath}`, size: { width: 640, height: 360 } },
  ];
  // 带签名 query 且跨 .tv/.ai 域名，仍视为同一媒体路径；同文件多副本取 zIndex 最高（最新）
  const state = buildGeneratorMediaState(
    tool,
    { prompt: 'product scene panorama', images: [`https://image.myreels.tv${mediaPath}?token=eyJ.signed.token`] },
    elements,
  );
  assert.equal(state.selectedImages.length, 1);
  assert.equal(state.selectedImages[0].sourceElementId, 'poster_new');
  assert.equal(state.selectedImages[0].fileId, 69039);
  assert.deepEqual(inferMediaSourceElementIds(state), ['poster_new']);

  // 外部 URL 匹配不到画布元素时不臆造连线来源
  const externalState = buildGeneratorMediaState(tool, { prompt: 'x', images: ['https://cdn.example.com/other.png'] }, elements);
  assert.equal(externalState.selectedImages[0].sourceElementId, undefined);
  assert.deepEqual(inferMediaSourceElementIds(externalState), []);

  // 非 MyReels 域名不剥离 query：同路径不同版本参数不能被误认成同一素材；完全一致仍可匹配
  const extElements = [
    { id: 'ext_v1', type: 'image', zIndex: 1, src: 'https://cdn.example.com/poster.png?variant=1', size: { width: 512, height: 512 } },
  ];
  const extExact = buildGeneratorMediaState(tool, { prompt: 'x', images: ['https://cdn.example.com/poster.png?variant=1'] }, extElements);
  assert.equal(extExact.selectedImages[0].sourceElementId, 'ext_v1');
  const extOtherVariant = buildGeneratorMediaState(tool, { prompt: 'x', images: ['https://cdn.example.com/poster.png?variant=2'] }, extElements);
  assert.equal(extOtherVariant.selectedImages[0].sourceElementId, undefined);

  // 仅媒体 CDN 域名剥离签名 query；api.* 这类接口地址的 query 仍有语义，不能被当成同一素材
  const apiElements = [
    { id: 'api_img_1', type: 'image', zIndex: 1, src: 'https://api.myreels.tv/download?id=1', size: { width: 512, height: 512 } },
  ];
  assert.equal(buildGeneratorMediaState(tool, { prompt: 'x', images: ['https://api.myreels.tv/download?id=1'] }, apiElements).selectedImages[0].sourceElementId, 'api_img_1');
  assert.equal(buildGeneratorMediaState(tool, { prompt: 'x', images: ['https://api.myreels.tv/download?id=2'] }, apiElements).selectedImages[0].sourceElementId, undefined);
});
