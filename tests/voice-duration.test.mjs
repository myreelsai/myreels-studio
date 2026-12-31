import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVoiceSampleText,
  ensureVoiceSampleText,
  generateAssetVoice,
  VOICE_SAMPLE_MIN_SEC,
  VOICE_SAMPLE_MAX_SEC,
} from '../lib/story/voice.js';

const speechChars = (s) => String(s || '').replace(/\[[^\]]*\]/g, '').replace(/[\s\p{P}\p{S}]/gu, '').length;
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TOOLS = [{ id: 'tool-audio', serviceId: 'svc-audio', tags: ['t2a'], modelName: 'seed-audio-1.0', slug: 'seed-audio-1.0' }];

test('voice sample text is long enough for a 5~10s sample; short custom text gets padded', () => {
  assert.equal(VOICE_SAMPLE_MIN_SEC, 5);
  assert.equal(VOICE_SAMPLE_MAX_SEC, 10);
  for (const name of ['阿福', '苏明漪', '杀婆手下棍夫']) {
    const text = buildVoiceSampleText(name);
    assert.ok(text.includes(name));
    assert.ok(speechChars(text) >= 28 && speechChars(text) <= 40, `unexpected sample length ${speechChars(text)}: ${text}`);
  }
  assert.equal(ensureVoiceSampleText('', '阿福'), buildVoiceSampleText('阿福'));
  const padded = ensureVoiceSampleText('你好，我是阿福。');
  assert.ok(speechChars(padded) >= 28, `padded sample should be long enough: ${padded}`);
  assert.ok(padded.startsWith('你好，我是阿福。'));
  assert.ok(ensureVoiceSampleText('你好，我是阿福').startsWith('你好，我是阿福。'), 'missing end punctuation should be normalized');
  const long = '这是一段已经足够长的自定义样本朗读文本内容用来测试不需要补尾句的情况呢';
  assert.equal(ensureVoiceSampleText(long), long);
});

test('generateAssetVoice trims a long audio sample to 10s, binds the trimmed file and drops the original', async () => {
  const calls = [];
  const trimCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    calls.push({ method, target, body: options.body ? String(options.body) : '' });
    if (target.endsWith('/api/v1/story-projects/proj-1/assets/generate-batch')) return jsonResponse({ success: true, data: { items: [{ taskId: 'task-audio-long' }] } });
    if (target.endsWith('/api/v1/tasks/task-audio-long')) return jsonResponse({ success: true, data: { status: 'completed', resultUrls: [{ url: 'https://cdn.test/private/1/audio_long.mp3', s3Info: { r2_object_key: 'private/1/audio_long.mp3', file_type: 'audio/mpeg' }, mediaInfo: { duration: 19.3 } }] } });
    if (target.includes('/api/v1/user-files?limit=100&file_type=audio')) return jsonResponse({ success: true, data: [] });
    if (target.includes('/api/v1/user-files?limit=50')) return jsonResponse({ success: true, data: [] });
    if (target === 'https://cdn.test/private/1/audio_long.mp3') return new Response(Buffer.from('fake-mp3-bytes'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    if (target.endsWith('/api/v1/user-files/upload')) return jsonResponse({ success: true, data: { uploadUrl: 'https://upload.test/put', objectKey: 'private/1/uploaded.mp3' }, objectKey: 'private/1/uploaded.mp3' });
    if (target === 'https://upload.test/put') return new Response('', { status: 200, headers: { etag: 'etag-1' } });
    if (target.endsWith('/api/v1/user-files/upload/confirm')) return jsonResponse({ success: true, data: { id: 777 } });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'GET') return jsonResponse({ success: true, data: { id: 'asset-1', name: '苏明漪', referenceImageUrl: 'private/100081/image_old.png', referenceUserFileId: 69003 } });
    if (target.endsWith('/api/v1/story-assets/asset-1/voice-binding')) return jsonResponse({ success: true });
    if (target.endsWith('/api/v1/user-files/777') && method === 'DELETE') return jsonResponse({ success: true });
    return jsonResponse({ success: false, message: `unexpected ${method} ${target}` }, 500);
  };
  try {
    const result = await generateAssetVoice({
      base: 'https://api.test', token: 't',
      asset: { id: 'asset-1', name: '苏明漪', gender: '女', age: '25', referenceImageUrl: 'private/100081/image_old.png', referenceUserFileId: 69003 },
      projectId: 'proj-1', metadata: { defaultVoiceModel: 'seed-audio-1.0' }, tools: TOOLS,
      sampleText: '你好，我是苏明漪。', intervalMs: 1, maxRounds: 1,
      trimSample: async (b, t, id, seconds) => { trimCalls.push({ id, seconds }); return { fileId: 900, durationSec: 10 }; },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.fileId, 900, '应绑定裁剪后的文件');
    assert.equal(result.durationSec, 10);
    assert.equal(result.warning, undefined);
    assert.deepEqual(trimCalls, [{ id: 777, seconds: 10 }], '超过 10 秒的样本必须按 10 秒裁剪');
    const bind = calls.find((c) => c.target.endsWith('/api/v1/story-assets/asset-1/voice-binding'));
    assert.equal(JSON.parse(bind.body).voice, 'story-user-file:900');
    assert.equal(JSON.parse(bind.body).voiceFileId, 900);
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.target.endsWith('/api/v1/user-files/777')), '绑定裁剪样本后原始长音频应删除');
    const submit = JSON.parse(calls.find((c) => c.target.endsWith('/assets/generate-batch')).body);
    const prompt = submit.generationTaskConfig.userInput.prompt;
    assert.ok(prompt.includes('你好，我是苏明漪。'));
    assert.ok(speechChars(prompt) >= 28, `朗读文本应足够长以避免过短样本: ${prompt}`);
    assert.match(prompt, /总时长约 7 秒（不少于 5 秒，不超过 10 秒）/, 'seed-audio 这类由提示词控制时长的模型要写明时长要求');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generateAssetVoice keeps a 6s sample untrimmed', async () => {
  const trimCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    if (target.endsWith('/api/v1/story-projects/proj-1/assets/generate-batch')) return jsonResponse({ success: true, data: { items: [{ taskId: 'task-audio-6s' }] } });
    if (target.endsWith('/api/v1/tasks/task-audio-6s')) return jsonResponse({ success: true, data: { status: 'completed', resultUrls: [{ url: 'https://cdn.test/private/1/audio_6s.mp3', s3Info: { r2_object_key: 'private/1/audio_6s.mp3', file_type: 'audio/mpeg' }, mediaInfo: { duration: 6.4 } }] } });
    if (target.includes('/api/v1/user-files?limit=100&file_type=audio')) return jsonResponse({ success: true, data: [{ id: 555, r2_object_key: 'private/1/audio_6s.mp3' }] });
    if (target.includes('/api/v1/user-files?limit=50')) return jsonResponse({ success: true, data: [] });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'GET') return jsonResponse({ success: true, data: { id: 'asset-1', name: '阿福' } });
    if (target.endsWith('/api/v1/story-assets/asset-1/voice-binding')) return jsonResponse({ success: true });
    return jsonResponse({ success: false, message: `unexpected ${method} ${target}` }, 500);
  };
  try {
    const result = await generateAssetVoice({
      base: 'https://api.test', token: 't', asset: { id: 'asset-1', name: '阿福', gender: '男', age: '25' },
      projectId: 'proj-1', metadata: { defaultVoiceModel: 'seed-audio-1.0' }, tools: TOOLS,
      sampleText: '你好，我是阿福。', intervalMs: 1, maxRounds: 1,
      trimSample: async () => { trimCalls.push(1); return { fileId: 999, durationSec: 10 }; },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.fileId, 555);
    assert.equal(result.durationSec, 6.4);
    assert.equal(trimCalls.length, 0, '6.4 秒在 5~10 秒范围内，不应裁剪');
    assert.equal(result.warning, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generateAssetVoice warns when the model still produced a too-short sample (<5s)', async () => {
  const trimCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    if (target.endsWith('/api/v1/story-projects/proj-1/assets/generate-batch')) return jsonResponse({ success: true, data: { items: [{ taskId: 'task-audio-short' }] } });
    if (target.endsWith('/api/v1/tasks/task-audio-short')) return jsonResponse({ success: true, data: { status: 'completed', resultUrls: [{ url: 'https://cdn.test/private/1/audio_short.mp3', s3Info: { r2_object_key: 'private/1/audio_short.mp3', file_type: 'audio/mpeg' }, mediaInfo: { duration: 3.2 } }] } });
    if (target.includes('/api/v1/user-files?limit=100&file_type=audio')) return jsonResponse({ success: true, data: [{ id: 556, r2_object_key: 'private/1/audio_short.mp3' }] });
    if (target.includes('/api/v1/user-files?limit=50')) return jsonResponse({ success: true, data: [] });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'GET') return jsonResponse({ success: true, data: { id: 'asset-1', name: '阿福' } });
    if (target.endsWith('/api/v1/story-assets/asset-1/voice-binding')) return jsonResponse({ success: true });
    return jsonResponse({ success: false, message: `unexpected ${method} ${target}` }, 500);
  };
  try {
    const result = await generateAssetVoice({
      base: 'https://api.test', token: 't', asset: { id: 'asset-1', name: '阿福', gender: '男', age: '25' },
      projectId: 'proj-1', metadata: { defaultVoiceModel: 'seed-audio-1.0' }, tools: TOOLS,
      sampleText: '你好，我是阿福。', intervalMs: 1, maxRounds: 1,
      trimSample: async () => { trimCalls.push(1); return { fileId: 999, durationSec: 10 }; },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.fileId, 556);
    assert.equal(result.durationSec, 3.2);
    assert.equal(trimCalls.length, 0, '偏短样本不会被裁剪（裁剪只会更短）');
    assert.match(String(result.warning || ''), /偏短/);
    assert.match(String(result.warning || ''), /3\.2/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generateAssetVoice warns when auto-trim failed and the original long audio was kept', async () => {
  const trimCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    if (target.endsWith('/api/v1/story-projects/proj-1/assets/generate-batch')) return jsonResponse({ success: true, data: { items: [{ taskId: 'task-audio-long-fail' }] } });
    if (target.endsWith('/api/v1/tasks/task-audio-long-fail')) return jsonResponse({ success: true, data: { status: 'completed', resultUrls: [{ url: 'https://cdn.test/private/1/audio_long_fail.mp3', s3Info: { r2_object_key: 'private/1/audio_long_fail.mp3', file_type: 'audio/mpeg' }, mediaInfo: { duration: 19.3 } }] } });
    if (target.includes('/api/v1/user-files?limit=100&file_type=audio')) return jsonResponse({ success: true, data: [{ id: 557, r2_object_key: 'private/1/audio_long_fail.mp3' }] });
    if (target.includes('/api/v1/user-files?limit=50')) return jsonResponse({ success: true, data: [] });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'GET') return jsonResponse({ success: true, data: { id: 'asset-1', name: '阿福' } });
    if (target.endsWith('/api/v1/story-assets/asset-1/voice-binding')) return jsonResponse({ success: true });
    return jsonResponse({ success: false, message: `unexpected ${method} ${target}` }, 500);
  };
  try {
    const result = await generateAssetVoice({
      base: 'https://api.test', token: 't', asset: { id: 'asset-1', name: '阿福', gender: '男', age: '25' },
      projectId: 'proj-1', metadata: { defaultVoiceModel: 'seed-audio-1.0' }, tools: TOOLS,
      sampleText: '你好，我是阿福。', intervalMs: 1, maxRounds: 1,
      trimSample: async () => { trimCalls.push(1); return null; }, // 模拟裁剪失败（ffmpeg/上传失败）
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(trimCalls.length, 1, '超过 10 秒应至少尝试裁剪一次');
    assert.equal(result.fileId, 557, '裁剪失败时保留原音频并绑定');
    assert.equal(result.durationSec, 19.3);
    assert.match(String(result.warning || ''), /超过 10 秒上限/);
    assert.match(String(result.warning || ''), /19\.3/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generateAssetVoice resolves project voice folder for generated sample upload', async () => {
  const trimFolders = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    if (target.endsWith('/api/v1/story-projects/proj-1/assets/generate-batch')) return jsonResponse({ success: true, data: { items: [{ taskId: 'task-audio-folder' }] } });
    if (target.endsWith('/api/v1/tasks/task-audio-folder')) return jsonResponse({ success: true, data: { status: 'completed', resultUrls: [{ url: 'https://cdn.test/private/1/audio_folder.mp3', s3Info: { r2_object_key: 'private/1/audio_folder.mp3', file_type: 'audio/mpeg' }, mediaInfo: { duration: 12 } }] } });
    if (target.includes('/api/v1/user-files?limit=100&file_type=audio')) return jsonResponse({ success: true, data: [{ id: 558, r2_object_key: 'private/1/audio_folder.mp3' }] });
    if (target.includes('/api/v1/user-files?limit=50')) return jsonResponse({ success: true, data: [] });
    if (target.includes('/api/v1/user-files/folders?parent_id=all&canvasProjectId=3301')) {
      return jsonResponse({ success: true, data: [{ id: 444, folder_scope: 'canvas', canvas_project_id: 3301, folder_key: 'voice', is_deleted: 0 }] });
    }
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'GET') return jsonResponse({ success: true, data: { id: 'asset-1', name: '阿福', referenceImageUrl: 'private/100081/image_old.png', referenceUserFileId: 69003 } });
    if (target.endsWith('/api/v1/story-assets/asset-1/voice-binding')) return jsonResponse({ success: true });
    return jsonResponse({ success: false, message: `unexpected ${method} ${target}` }, 500);
  };
  try {
    const result = await generateAssetVoice({
      base: 'https://api.test', token: 't',
      asset: { id: 'asset-1', name: '阿福', gender: '男', age: '25', referenceImageUrl: 'private/100081/image_old.png', referenceUserFileId: 69003 },
      projectId: 'proj-1', metadata: { defaultVoiceModel: 'seed-audio-1.0', canvasProjectId: 3301 }, tools: TOOLS,
      sampleText: '你好，我是阿福。', intervalMs: 1, maxRounds: 1,
      trimSample: async (b, t, id, seconds, folder) => { trimFolders.push(folder); return { fileId: 900, durationSec: 10 }; },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(trimFolders, [{ canvasProjectId: 3301, folderId: 444 }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generateAssetVoice imports unregistered audio into the project voice folder', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    calls.push({ method, target, body: options.body ? String(options.body) : '' });
    if (target.endsWith('/api/v1/story-projects/proj-1/assets/generate-batch')) return jsonResponse({ success: true, data: { items: [{ taskId: 'task-audio-import-folder' }] } });
    if (target.endsWith('/api/v1/tasks/task-audio-import-folder')) return jsonResponse({ success: true, data: { status: 'completed', resultUrls: [{ url: 'https://cdn.test/private/1/audio_import.mp3', s3Info: { r2_object_key: 'private/1/audio_import.mp3', file_type: 'audio/mpeg' }, mediaInfo: { duration: 8 } }] } });
    if (target.includes('/api/v1/user-files?limit=100&file_type=audio')) return jsonResponse({ success: true, data: [] });
    if (target.includes('/api/v1/user-files?limit=50')) return jsonResponse({ success: true, data: [] });
    if (target === 'https://cdn.test/private/1/audio_import.mp3') return new Response(Buffer.from('fake-mp3-bytes'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    if (target.includes('/api/v1/user-files/folders?parent_id=all&canvasProjectId=3301')) {
      return jsonResponse({ success: true, data: [{ id: 444, folder_scope: 'canvas', canvas_project_id: 3301, folder_key: 'voice', is_deleted: 0 }] });
    }
    if (target.endsWith('/api/v1/user-files/upload')) return jsonResponse({ success: true, data: { uploadUrl: 'https://upload.test/put', objectKey: 'private/1/uploaded.mp3' }, objectKey: 'private/1/uploaded.mp3' });
    if (target === 'https://upload.test/put') return new Response('', { status: 200, headers: { etag: 'etag-1' } });
    if (target.endsWith('/api/v1/user-files/upload/confirm')) return jsonResponse({ success: true, data: { id: 778 } });
    if (target.endsWith('/api/v1/story-assets/asset-1') && method === 'GET') return jsonResponse({ success: true, data: { id: 'asset-1', name: '阿福', referenceImageUrl: 'private/100081/image_old.png', referenceUserFileId: 69003 } });
    if (target.endsWith('/api/v1/story-assets/asset-1/voice-binding')) return jsonResponse({ success: true });
    return jsonResponse({ success: false, message: `unexpected ${method} ${target}` }, 500);
  };
  try {
    const result = await generateAssetVoice({
      base: 'https://api.test', token: 't',
      asset: { id: 'asset-1', name: '阿福', gender: '男', age: '25', referenceImageUrl: 'private/100081/image_old.png', referenceUserFileId: 69003 },
      projectId: 'proj-1', metadata: { defaultVoiceModel: 'seed-audio-1.0', canvasProjectId: 3301 }, tools: TOOLS,
      sampleText: '你好，我是阿福。', intervalMs: 1, maxRounds: 1,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const confirm = calls.find((c) => c.target.endsWith('/api/v1/user-files/upload/confirm'));
    assert.ok(confirm, '缺少音频登记请求');
    const confirmBody = JSON.parse(confirm.body);
    assert.equal(confirmBody.canvasProjectId, 3301);
    assert.equal(confirmBody.folderId, 444);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
